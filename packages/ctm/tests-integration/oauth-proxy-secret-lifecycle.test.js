'use strict';

// The per-spawn client secret's LIFECYCLE, end to end across both halves.
//
// The per-spawn client secret. CTM writes a 32-byte
// hex client secret next to the admin secret, BEFORE the proxy child exists, and hands it to that child
// on stdin; the legacy OAuth relay refuses every caller that cannot present it; Memda's clients read it
// back off disk per request.
//
// No proxy is started and no primary port is touched: the supervisor's ONE spawn is injected
// (`_internals._setSpawnForTest`), the child is a pair of recording stdin pipes, and the relay is the real
// exported handler with its credential resolvers and its upstream dial stubbed. The client half is the
// real Memda reader (packages/agent/llm/oauth-proxy-client-secret.js), so the two halves are proved against
// each other rather than against a re-implementation.
//
//   trace 1  a fresh spawn provisions the pair 0600 BEFORE the child exists, and the child is handed it
//            on stdin (line 1 admin, line 2 client secret);
//   trace 2  CTM exits and the NEXT supervisor adopts: the pair is untouched (no rotation) and a client
//            already holding the secret keeps working;
//   trace 3  a fresh spawn rotates: an in-flight client gets exactly one 401, re-reads, and succeeds;
//   trace 5  the FIRST UPGRADE end to end: an old-build Memda (its client sends the earlier literal
//            placeholder) is refused 401 by the gated successor, CTM's Memda boot decision sees the
//            build changed and restarts it, and the respawned, real-reader client authenticates with
//            the on-disk secret -- while a request made before that file exists fails by name and
//            dials nothing;
//   every trace: a REJECTED request causes zero credential reads and zero upstream calls.

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const supervisor = require('../lib/oauth-proxy-supervisor');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');
const legacyRelay = require('../lib/model-proxy/legacy-relay');
const proxyCli = require('../lib/model-proxy/proxy-cli');
// The Memda boot-adoption verdict trace 5 chains into -- static require, so no
// tests/dynamic-requires.json declaration is needed for it.
const { decideBootAdoption, resolveBootAdoption } = require('../lib/memda-build-identity');
// The CLIENT half lives in the sibling project; requiring it here is what makes this an end-to-end
// trace instead of two mocks agreeing with each other. Both halves of its path come from the tree's
// own manifests (`packages/shared/repo-root.js`) -- the root from its runtime-marker walk, never a `..` count,
// and the agent workspace from its own probe -- so the export's re-homing of that workspace is
// followed without this file reaching the layout table for a directory it only needs to name.
const { resolveRepoRoot, resolveAgentDir } = require('@memda/shared/repo-root');
const { waitFor } = require('../../../tools/wait-for');
const REPO_ROOT = resolveRepoRoot(__dirname);
const AGENT_DIR = path.relative(REPO_ROOT, resolveAgentDir(REPO_ROOT));
const memdaClient = require(path.join(REPO_ROOT, AGENT_DIR, 'llm', 'oauth-proxy-client-secret.js'));

const PORT = 45991;
const OTHER_PORT = 45992;
const OAUTH_TOKEN = 'sk-ant-oat-test-lifecycle';
const HEX_64 = /^[0-9a-f]{64}$/;
// The literal placeholder an OLD-build Memda's oauth_proxy client was constructed with
// (`createClient('anthropic', { apiKey: 'oauth-proxy-placeholder', ... })`). A later change removed
// it from packages/agent/llm/provider-runtime-config.js; a daemon still running that build keeps sending it.
const OLD_BUILD_PLACEHOLDER_KEY = 'oauth-proxy-placeholder';
// Two stand-in build hashes for the boot-adoption verdict: the daemon's (old) and the tree on disk (new).
const OLD_BUILD_HASH = 'a'.repeat(64);
const NEW_BUILD_HASH = 'b'.repeat(64);

let dataDir;
let spawned;
let spawnCalls;

/** The injected spawn: a recording child process. Nothing is executed and nothing is bound. */
function fakeSpawn(command, args, options) {
  const child = {
    pid: 900000 + spawnCalls.length,
    command,
    args,
    options,
    stdinChunks: [],
    stdinEnded: false,
    unrefed: false,
    killed: false,
    // `isRunning()` reads these two off the handle: a fake without them reads as "already dead", and a
    // stop() would then take its alreadyStopped path instead of its real one.
    exitCode: null,
    listeners: {},
    // Snapshot of the two secret files at the moment the FIRST stdin write happens: this is the only
    // honest place to prove "the file is on disk before the child is told about it".
    filesAtFirstWrite: null,
    stdin: {
      write(chunk) {
        if (child.stdinChunks.length === 0) child.filesAtFirstWrite = readPairSnapshot();
        child.stdinChunks.push(String(chunk));
        return true;
      },
      end() { child.stdinEnded = true; },
    },
    unref() { child.unrefed = true; },
    on(name, fn) { (child.listeners[name] = child.listeners[name] || []).push(fn); return child; },
    kill(signal) { child.killed = signal || true; return true; },
    emit(name, ...rest) { (child.listeners[name] || []).forEach((fn) => fn(...rest)); },
  };
  spawnCalls.push(child);
  spawned = child;
  return child;
}

function readPairSnapshot() {
  const read = (file) => {
    try {
      return { exists: true, mode: fs.statSync(file).mode & 0o777, value: fs.readFileSync(file, 'utf8').trim() };
    } catch {
      return { exists: false, mode: null, value: null };
    }
  };
  return {
    adminSecret: read(instanceRecord.adminSecretPath(dataDir)),
    clientSecret: read(instanceRecord.clientSecretPath(dataDir)),
  };
}

/** Wait until the supervisor's fresh spawn has happened (it is decided asynchronously). */
async function waitForSpawn(count) {
  await waitFor(() => spawnCalls.length >= count, { label: `the injected spawn was called (${count})` });
}

/** The REAL relay, with its credential resolvers and its upstream dial stubbed and counted. */
function buildRelay({ clientSecret }) {
  const counters = { oauthReads: 0, oauthGets: 0, upstream: 0 };
  const handler = legacyRelay.createLegacyRelay({
    readOauthToken: async () => { counters.oauthReads += 1; return { token: OAUTH_TOKEN, source: 'test' }; },
    getOauthToken: async () => { counters.oauthGets += 1; return { token: OAUTH_TOKEN, source: 'test' }; },
    readRequestBody: async () => Buffer.from(JSON.stringify({ model: 'claude-test', messages: [] })),
    routeCount: () => 0,
    abortedStreams: () => 0,
    fetchImpl: async () => { counters.upstream += 1; return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: null }; },
  });
  const ctx = { clientSecret, boundPort: PORT, streamAccounting: { count: () => 0 } };
  const call = (secret) => {
    const res = { statusCode: null, body: '', writeHead(status) { this.statusCode = status; return this; }, end(chunk) { if (chunk !== undefined) this.body += String(chunk); return this; }, write() { return true; } };
    const req = {
      url: '/v1/messages',
      method: 'POST',
      headers: { host: `127.0.0.1:${PORT}`, ...(secret === null ? {} : { 'x-api-key': secret }) },
      socket: { localPort: PORT },
      [Symbol.asyncIterator]: async function* () {},
    };
    return handler(req, res, ctx).then(() => res);
  };
  return { handler, ctx, counters, call };
}

function postRequestOptions(secret) {
  return { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': secret } };
}

/** Every one of these must be refused 401 with ZERO credential reads and ZERO upstream calls. A fresh
 *  relay per call keeps the counters attributable to the refusal alone. */
async function expectRefused(secretOnTheProxy, wrongSecrets) {
  for (const wrong of wrongSecrets) {
    const relay = buildRelay({ clientSecret: secretOnTheProxy });
    const res = await relay.call(wrong);
    assert.equal(res.statusCode, 401, `${String(wrong).slice(0, 12)} is refused`);
    assert.equal(relay.counters.oauthGets + relay.counters.oauthReads, 0, 'a refused caller reads no credential');
    assert.equal(relay.counters.upstream, 0, 'a refused caller dials nothing');
  }
}

describe('the per-spawn client secret lifecycle', () => {
  before(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-secret-lifecycle-'));
    spawnCalls = [];
    supervisor._internals._setSpawnForTest(fakeSpawn);
    // No liveness tick may fire inside the test: nothing is listening on the fake port and a tick would
    // read as "the proxy died".
    supervisor._internals._setLivenessProbeMsForTest(30 * 60 * 1000);
  });

  after(() => {
    supervisor._internals._setSpawnForTest(null);
    supervisor._internals._resetForTest();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    spawnCalls = [];
    spawned = null;
    supervisor._internals._resetForTest();
    // _resetForTest restores the production cadence; a tick inside this file would read as "the proxy
    // died" (nothing is listening on either fake port).
    supervisor._internals._setLivenessProbeMsForTest(30 * 60 * 1000);
    memdaClient._resetClientSecretCache();
    fs.rmSync(path.join(dataDir, 'oauth-proxy'), { recursive: true, force: true });
  });

  afterEach(() => {
    supervisor._internals._resetForTest();
  });

  it('trace 1: a fresh spawn writes the pair 0600 BEFORE the child exists, and hands it over on stdin', async () => {
    const started = supervisor.start({ port: PORT, dataDir });
    assert.equal(started.mode, 'adopting');
    await waitForSpawn(1);

    const child = spawned;
    // (a) both files exist, 0600, 32 random bytes hex
    for (const file of [instanceRecord.adminSecretPath(dataDir), instanceRecord.clientSecretPath(dataDir)]) {
      const stat = fs.statSync(file);
      assert.equal(stat.mode & 0o777, 0o600, `${path.basename(file)} is 0600`);
      assert.match(fs.readFileSync(file, 'utf8').trim(), HEX_64, `${path.basename(file)} is 32 random bytes hex`);
    }
    // (b) they existed BEFORE the child was handed anything: the snapshot the first stdin write took
    assert.ok(child.filesAtFirstWrite, 'the child was handed its secrets on stdin');
    assert.equal(child.filesAtFirstWrite.adminSecret.exists, true);
    assert.equal(child.filesAtFirstWrite.adminSecret.mode, 0o600);
    assert.equal(child.filesAtFirstWrite.clientSecret.exists, true);
    assert.equal(child.filesAtFirstWrite.clientSecret.mode, 0o600);
    // (c) the stdin framing: line 1 admin secret, line 2 client secret -- exactly the files' values
    assert.equal(child.stdinChunks.length, 1);
    const [line1, line2, ...rest] = child.stdinChunks[0].split('\n');
    assert.equal(rest.length, 1, 'two lines terminated by one newline, nothing else');
    assert.equal(line1, fs.readFileSync(instanceRecord.adminSecretPath(dataDir), 'utf8').trim());
    assert.equal(line2, fs.readFileSync(instanceRecord.clientSecretPath(dataDir), 'utf8').trim());
    assert.equal(line2, child.filesAtFirstWrite.clientSecret.value);
    assert.equal(child.stdinEnded, true);
    assert.equal(child.unrefed, true, 'CTM is never held open by the proxy it spawned');

    // The child that was just handed line 2 is the process that serves it: the relay accepts exactly it.
    const relay = buildRelay({ clientSecret: line2 });
    const ok = await relay.call(line2);
    assert.equal(ok.statusCode, 200);
    assert.equal(relay.counters.upstream, 1);
    assert.equal(relay.counters.oauthGets, 1);
    // ...and refuses everything else, reading no credential and dialling nothing.
    await expectRefused(line2, [null, 'not-the-secret', 'f'.repeat(64), line2.slice(0, -1)]);
  });

  it('trace 2: CTM exits, the next supervisor adopts, and the pair is NOT rotated', async () => {
    supervisor.start({ port: PORT, dataDir });
    await waitForSpawn(1);
    const spawnedSecret = fs.readFileSync(instanceRecord.clientSecretPath(dataDir), 'utf8').trim();
    const before = fs.statSync(instanceRecord.clientSecretPath(dataDir));

    // The CTM exits without stopping the proxy: nothing unlinks the pair (that is the adoption premise).
    supervisor._internals._resetForTest();
    assert.equal(supervisor.isRunning(), false);

    // The adopting CTM reads the SAME value off disk -- this is the "no rotation on adoption" rule.
    const adopted = instanceRecord.readClientSecret({ dataDir });
    assert.equal(adopted, spawnedSecret);
    const after = fs.statSync(instanceRecord.clientSecretPath(dataDir));
    assert.equal(after.ino, before.ino, 'adoption does not rewrite the secret file');
    assert.equal(after.mtimeMs, before.mtimeMs);

    // A client that was already running keeps working: the shared reader resolves the same value and the
    // relay accepts it.
    memdaClient._resetClientSecretCache();
    assert.equal(memdaClient.readClientSecret({ dataDir }), spawnedSecret);
    const relay = buildRelay({ clientSecret: adopted });
    assert.equal((await relay.call(spawnedSecret)).statusCode, 200);
    assert.equal(relay.counters.upstream, 1);

    // A rejected caller still costs nothing.
    await expectRefused(adopted, ['deadbeef'.repeat(8), null]);
  });

  it('trace 3: a fresh spawn rotates; an in-flight client gets one 401, re-reads and succeeds', async () => {
    supervisor.start({ port: PORT, dataDir });
    await waitForSpawn(1);
    const oldSecret = fs.readFileSync(instanceRecord.clientSecretPath(dataDir), 'utf8').trim();

    // The client is built while the OLD proxy is live, and its cache holds that value.
    memdaClient._resetClientSecretCache();
    assert.equal(memdaClient.readClientSecret({ dataDir }), oldSecret);

    // The relay the OLD proxy serves with; the FIRST request below is answered by the fresh proxy that
    // its own in-flight window races.
    const relay = buildRelay({ clientSecret: oldSecret });
    const sent = [];
    let first = true;
    const transport = async (url, init) => {
      const carried = init.headers.get('x-api-key');
      sent.push(carried);
      if (first) {
        first = false;
        // The fresh spawn lands while this request is in flight: the old CTM is gone, the new one spawns
        // a NEW pair before its child exists, and that child serves with the new value -- so the value
        // this request already carries is stale by the time it is answered.
        supervisor._internals._resetForTest();
        supervisor._internals._setLivenessProbeMsForTest(30 * 60 * 1000);
        supervisor.start({ port: OTHER_PORT, dataDir });
        await waitForSpawn(2);
        relay.ctx.clientSecret = fs.readFileSync(instanceRecord.clientSecretPath(dataDir), 'utf8').trim();
      }
      const res = await relay.call(carried);
      return { status: res.statusCode, headers: new Headers({ 'content-type': 'application/json' }), body: null };
    };
    const fetchFn = memdaClient.createOauthProxyFetch({ fetchImpl: transport, readOptions: { dataDir } });
    const response = await fetchFn(`http://127.0.0.1:${OTHER_PORT}/v1/messages`, postRequestOptions(oldSecret));

    const newSecret = fs.readFileSync(instanceRecord.clientSecretPath(dataDir), 'utf8').trim();
    assert.match(newSecret, HEX_64);
    assert.notEqual(newSecret, oldSecret, 'a fresh spawn rotates the client secret');
    assert.equal(response.status, 200, 'the retry succeeds against the rotated secret');
    assert.deepEqual(sent, [oldSecret, newSecret], 'exactly one stale attempt, then one re-read attempt');
    // Exactly one dial and exactly one credential read in the whole exchange: both belong to the retry.
    assert.equal(relay.counters.upstream, 1, 'the refused attempt never reached upstream');
    assert.equal(relay.counters.oauthGets + relay.counters.oauthReads, 1, 'the refused attempt read no credential');
    await expectRefused(newSecret, [oldSecret, null]);

    // A client with no readable secret refuses by NAME and dials nothing.
    fs.rmSync(instanceRecord.clientSecretPath(dataDir));
    memdaClient._resetClientSecretCache();
    await assert.rejects(
      () => fetchFn(`http://127.0.0.1:${OTHER_PORT}/v1/messages`, postRequestOptions('anything')),
      (err) => err && err.code === 'OAUTH_PROXY_SECRET_UNAVAILABLE',
    );
  });

  it('an explicit stop removes the whole pair, exactly as it removes the record', async () => {
    supervisor.start({ port: PORT, dataDir });
    await waitForSpawn(1);
    assert.equal(fs.existsSync(instanceRecord.adminSecretPath(dataDir)), true);
    assert.equal(fs.existsSync(instanceRecord.clientSecretPath(dataDir)), true);

    supervisor.stop();
    assert.equal(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)), false);
    assert.equal(fs.existsSync(instanceRecord.adminSecretPath(dataDir)), false);
    assert.equal(fs.existsSync(instanceRecord.clientSecretPath(dataDir)), false, 'the client secret is not left behind');
  });

  it('the CLI reads the same two-line framing the supervisor writes', async () => {
    const admin = 'a'.repeat(64);
    const client = 'b'.repeat(64);
    // The reader is exercised through the same stdin framing: line 1 admin secret, line 2 client secret.
    const read = await readFramedStdin(`${admin}\n${client}\n`);
    assert.deepEqual(read, { adminSecret: admin, clientSecret: client });
    // A one-line writer (an older CTM build) still yields the admin secret and no client secret.
    const legacy = await readFramedStdin(`${admin}\n`);
    assert.deepEqual(legacy, { adminSecret: admin, clientSecret: null });
    // An empty stdin leaves both locked rather than inventing a value.
    const empty = await readFramedStdin('');
    assert.deepEqual(empty, { adminSecret: null, clientSecret: null });
  });

  it('trace 4: upgrade from a pre-secret build -- the file is created before the handoff, kept if present, and a successor that inherited none serves it', async () => {
    // A proxy spawned by a build without the client secret left no file behind.
    assert.equal(instanceRecord.readClientSecret({ dataDir }), null);
    const created = instanceRecord.ensureClientSecret({ dataDir });
    assert.match(created, HEX_64);
    assert.equal(fs.statSync(instanceRecord.clientSecretPath(dataDir)).mode & 0o777, 0o600);
    // An existing file is never rotated by adoption: same value, same inode, same mtime.
    const before = fs.statSync(instanceRecord.clientSecretPath(dataDir));
    assert.equal(instanceRecord.ensureClientSecret({ dataDir }), created);
    const after = fs.statSync(instanceRecord.clientSecretPath(dataDir));
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);

    // The successor path of proxy-cli.run(): the predecessor's handoff message carries no client secret,
    // so the successor must serve the one on disk -- never null (which would refuse every legacy client).
    const startArgs = [];
    const priorSend = process.send;
    const priorSigterm = process.listeners('SIGTERM');
    if (typeof process.send !== 'function') process.send = () => true;
    try {
      proxyCli.run({
        start: async (args) => { startArgs.push(args); },
        streamAccountingMod: {},
        instanceRecord,
        handoff: {
          receiveInheritance: async () => ({ inherited: { adminSecret: 'c'.repeat(64), dataDir }, state: null }),
          isDraining: () => false,
        },
      });
      await waitFor(() => startArgs.length === 1, { label: 'successor start()' });
    } finally {
      if (priorSend === undefined) delete process.send; else process.send = priorSend;
      for (const fn of process.listeners('SIGTERM')) if (!priorSigterm.includes(fn)) process.removeListener('SIGTERM', fn);
    }
    assert.equal(startArgs[0].clientSecret, created, 'the successor serves the on-disk client secret');
    assert.equal(startArgs[0].adminSecret, 'c'.repeat(64));
    const relay = buildRelay({ clientSecret: startArgs[0].clientSecret });
    assert.equal((await relay.call(created)).statusCode, 200);
  });

  it('trace 5: first upgrade end to end -- an old Memda 401s on the gated successor, the build-changed boot restart replaces it, and the new reader authenticates', async () => {
    // ── Step 1: an OLD-build Memda daemon is running. No secret file exists, because the build it
    // loaded predates the reader; its oauth_proxy client carries the literal placeholder instead.
    assert.equal(instanceRecord.readClientSecret({ dataDir }), null, 'the old build wrote no secret file');

    // The NEW-build reader is built NOW, while the file is still missing, and the same object is reused
    // for every request below -- the read is per request, so nothing here may cache the failure.
    const sent = [];
    let gatedRelay = null;
    const transport = async (url, init) => {
      const carried = init.headers.get('x-api-key');
      sent.push(carried);
      const res = await gatedRelay.call(carried);
      return { status: res.statusCode, headers: new Headers({ 'content-type': 'application/json' }), body: null };
    };
    const fetchFn = memdaClient.createOauthProxyFetch({ fetchImpl: transport, readOptions: { dataDir } });
    const proxyUrl = `http://127.0.0.1:${PORT}/v1/messages`;

    // ── Step 6a (timing): a request BEFORE the file exists fails by NAME and dials nothing.
    await assert.rejects(
      () => fetchFn(proxyUrl, postRequestOptions('caller-supplied-key')),
      (err) => err && err.code === 'OAUTH_PROXY_SECRET_UNAVAILABLE',
      'a new-build reader with no file to read refuses by name',
    );
    assert.deepEqual(sent, [], 'a client that could not read a secret made no request at all');

    // ── Step 2: CTM boots on the NEW build. Before any upgrade handoff, the boot path puts the secret
    // ON DISK (0600), and the successor serves that value (trace 4 proves the handoff half).
    const created = instanceRecord.ensureClientSecret({ dataDir });
    assert.match(created, HEX_64, 'the boot path created a 32-byte hex secret');
    assert.equal(fs.statSync(instanceRecord.clientSecretPath(dataDir)).mode & 0o777, 0o600);
    gatedRelay = buildRelay({ clientSecret: created });

    // ── Step 3: the OLD daemon's request is refused 401 by the gated successor, and costs it nothing.
    const refused = await gatedRelay.call(OLD_BUILD_PLACEHOLDER_KEY);
    assert.equal(refused.statusCode, 401, 'the old-build placeholder is not the secret');
    assert.equal(gatedRelay.counters.upstream, 0, 'a refused caller dials nothing');
    assert.equal(gatedRelay.counters.oauthGets + gatedRelay.counters.oauthReads, 0, 'a refused caller reads no credential');

    // ── Step 4: CTM's Memda supervisor sees the daemon is not the code on disk and RESTARTS it.
    const probe = () => Promise.resolve({ ok: true, code: { buildHash: OLD_BUILD_HASH } });
    const restart = await decideBootAdoption({ probeHealth: probe, computeLocalHash: async () => NEW_BUILD_HASH });
    assert.deepEqual(restart, { action: 'restart', reason: 'build-changed', build: NEW_BUILD_HASH, daemonBuild: OLD_BUILD_HASH });
    // The same hash on both sides is an adoption, so the restart above is about the CHANGE, not "always".
    const adopt = await decideBootAdoption({ probeHealth: () => Promise.resolve({ ok: true, code: { buildHash: NEW_BUILD_HASH } }), computeLocalHash: async () => NEW_BUILD_HASH });
    assert.equal(adopt.action, 'adopt');

    let slept = 0;
    const sleep = async (ms) => { slept += 1; assert.equal(ms, 2000, 'the pre-field retry waits BUILD_HASH_RETRY_MS'); };
    const supervisorVerdict = await resolveBootAdoption({
      status: { running: true, pid: 4242, pidSource: 'adopted' },
      probeHealth: probe,
      computeLocalHash: async () => NEW_BUILD_HASH,
      now: () => 'T0',
      sleep,
    });
    assert.equal(supervisorVerdict.action, 'restart');
    assert.equal(supervisorVerdict.reason, 'build-changed');
    assert.equal(supervisorVerdict.pid, 4242);
    assert.equal(slept, 0, 'a daemon that reports its build is judged at once');
    assert.deepEqual(supervisorVerdict.record, {
      decision: 'restarted', reason: 'build-changed', pid: 4242, build: NEW_BUILD_HASH, daemon_build: OLD_BUILD_HASH, at: 'T0',
    });

    // A daemon that PREDATES the field reports no build at all: it is re-probed once (no-op sleep), then
    // replaced -- it cannot prove it is the code on disk.
    let probes = 0;
    const unreported = await decideBootAdoption({
      probeHealth: async () => { probes += 1; return { ok: true }; },
      computeLocalHash: async () => NEW_BUILD_HASH,
      sleep,
    });
    assert.equal(probes, 2, 'the unreported daemon is re-probed exactly once');
    assert.equal(slept, 1, 'the re-probe is preceded by the BUILD_HASH_RETRY_MS wait');
    assert.equal(unreported.action, 'restart');
    assert.equal(unreported.reason, 'build-changed');
    assert.equal(unreported.daemonBuild, null, 'a build-less daemon reports no hash');

    // ── Step 5: the respawned (new-build) Memda authenticates -- and the credential it presents is the
    // on-disk secret, NOT the placeholder the caller passed in and not the file it could not read before.
    const ok = await fetchFn(proxyUrl, postRequestOptions(OLD_BUILD_PLACEHOLDER_KEY));
    assert.equal(ok.status, 200, 'the new reader authenticates against the gated successor');
    assert.deepEqual(sent, [created], 'the caller-supplied key was replaced by the current on-disk secret');
    assert.equal(gatedRelay.counters.upstream, 1, 'exactly one dial for exactly one authenticated request');
    assert.equal(gatedRelay.counters.oauthGets + gatedRelay.counters.oauthReads, 1, 'exactly one credential read');

    // ── Step 6b: the refusal is unchanged once the secret exists -- the placeholder, no secret at all,
    // and a one-character-short copy all cost zero reads and zero dials.
    await expectRefused(created, [OLD_BUILD_PLACEHOLDER_KEY, null, created.slice(0, -1)]);
  });
});

/** Run proxy-cli's stdin reader against a fixed frame without touching this process's own stdin. */
function readFramedStdin(text) {
  const { Readable } = require('node:stream');
  const input = Readable.from(text === '' ? [] : [text]);
  input.isTTY = false;
  return proxyCli._readSecretsFromStdin(input);
}
