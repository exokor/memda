'use strict';
// acceptance: the RECEIVER of the hub-bridge op `landing.forward` — the
// integrator's half of a mirror's forward. It writes a git bundle and a proofs packet into a DERIVED
// inbox and runs exactly ONE fixed argv, `land import`, through execFile with no shell.
// probe: an integrator repo answers {ok, op_version, role, boxId, integrator}; a mirror repo
// refuses `not_integrator`; a relative / missing / `.ctm.json`-less path refuses `repo_invalid`.
// chunk/commit write ONLY under <dataDir>/landing-inbox/<from>/<jobId>/ traversal names
// (`../x`, `a/b`, `..`) and an over-cap bundle are refused before a write.
// import spawns exactly the argv (an injected launcher spy asserts it) with no shell,
// returns {status, stdout, stderr}, and `--by-machine` is the VERIFIED callCtx id even when
// the args carry a different one.
// the role check is ONE ASYNC child (`land integrator status --json`) whose verdict is cached
// per realpath for a minute — never synchronous git on CTM's main thread, and never one child
// per 160 KiB chunk. Both halves of that are asserted below.
// Meta a forged byMachine, traversal segments and oversize payloads are refused or overridden, and
// nothing is ever written outside the inbox.
// Hermetic: one temp world (the shared scratch registry owns the dirs, the git identity and the
// GIT-*-scrubbed env), an injected data dir, an injected role cache and an injected LAUNCHER — so this
// file spawns nothing at all. The real child (both the status read and the import) is covered by
// tests-integration/landing-forward.test.js.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { createWorldRegistry } = require('./helpers/landing-world');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const forward = require('../lib/landing/forward');
const forwardOp = require('../lib/landing/forward-op');
const submit = require('../lib/landing/submit');
const queue = require('../lib/landing/queue');
const state = require('../lib/landing/state');
const { PUT_CHUNK_BYTES, PUT_MAX_BYTES } = require('../lib/hub-bridge-put-op');

const world = createWorldRegistry();

// The forwarding MACHINE every case in this file believes in: a pool instance id, exactly what the
// relay route hands the op as `callCtx.machineInstanceId`.
const MACHINE = 'ctm-mirror-box-9000';
const CTX = { machineInstanceId: MACHINE };
const FROM = 'box-b';
const JOB = 'jr-4f2a91';

// What `land integrator status --json` prints (lib/landing/integrator-cli.js#status payload), for the
// integrator checkout and for the mirror.
const STATUS_OK = { contract: 2, ok: true, role: 'integrator', integrator: 'box-a', integratorConfigured: true, boxId: 'box-a', repair: null, ahead: 0, behind: 0, target: 'main' };
const STATUS_MIRROR = { ...STATUS_OK, role: 'mirror', boxId: 'box-b' };

let root = '';
let dataDir = '';
let integrator = '';
let mirror = '';
let bare = '';
// One cache for the whole file, exactly like the one `registerForwardOps` holds: a verdict read by an
// earlier case serves the later ones (which is the behaviour under test).
const roleCache = new Map();

before(() => {
  root = world.mkTmp('ctm-landing-forward-op-');
  dataDir = world.mkTmp('ctm-landing-forward-op-data-');
  integrator = mkRepo('integrator', 'box-a', 'box-a');
  mirror = mkRepo('mirror', 'box-b', 'box-a');
  // A directory with no `.ctm.json` at all (and no repository behind it): the `repo_invalid` fixture.
  bare = path.join(root, 'bare');
  fs.mkdirSync(bare, { recursive: true });
});

after(async () => {
  await world.cleanup();
});

/** One scratch repository: a committed `.ctm.json` (the policy an integrator is configured by) + a
 * local `landing.boxId`, which is where a clone learns its own id.
 *
 * the checkout carries its OWN `land` CLI at exactly the path the transport derives
 * (`<repo>/packages/ctm/bin/land.js`) — a symlink-to-file in production, a plain file here — so
 * `landCliFor` resolves `<repo>/packages/ctm/bin/land.js`, today's argv, byte for byte. */
function mkRepo(name, boxId, integratorId) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  world.initRepo(dir);
  fs.writeFileSync(path.join(dir, '.ctm.json'), `${JSON.stringify({
    landing: { target: 'main', gates: [{ name: 'stub', run: 'true', timeoutSeconds: 60 }], ...(integratorId === undefined ? {} : { integrator: integratorId }) },
  }, null, 2)}\n`);
  const cli = path.join(dir, 'packages', 'ctm', 'bin', 'land.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '#!/usr/bin/env node\n\'use strict\';\n// fixture: the in-repo CLI path the transport derives (never executed here)\n');
  world.runOk(dir, ['add', '-A']);
  world.runOk(dir, ['commit', '-qm', 'base']);
  if (boxId !== undefined) world.runOk(dir, ['config', 'landing.boxId', boxId]);
  return dir;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function uploadId(seed) {
  return sha256(Buffer.from(String(seed))).slice(0, 32);
}

function slices(bytes, size = PUT_CHUNK_BYTES) {
  const out = [];
  for (let offset = 0; offset < bytes.length; offset += size) out.push({ offset, bytes: bytes.subarray(offset, offset + size) });
  return out;
}

/** Every path under `dir`, relative, sorted — "nothing outside the inbox" is asserted with this. */
function tree(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(current, entry.name);
      out.push(path.relative(dir, full));
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

function inboxDir(from, jobId) {
  return path.join(dataDir, 'landing-inbox', from, jobId);
}

/** The role the FAKE launcher answers for a checkout: the real read is a child (integration tier). */
function statusForRepo(repo) {
  return repo === mirror ? STATUS_MIRROR : STATUS_OK;
}

/**
 * A recording launcher with node's execFile contract — `(file, argv, options, callback)`. It answers
 * EVERY child this op starts: the `integrator status --json` role read (from `status`, a payload or a
 * function of the cwd), the `import` (from `importAnswer`) and the read-only `inspect` (from
 * `inspectAnswer`, falling back to the import's answer so a case that does not care about the
 * difference — the role cache, the abuse cases — keeps working unchanged).
 */
function launcher(overrides = {}) {
  const calls = [];
  const exec = (file, argv, options, callback) => {
    calls.push({ file, argv, options });
    if (argv[1] === 'integrator') {
      if (overrides.statusError) {
        callback(overrides.statusError, '', '');
        return;
      }
      const payload = typeof overrides.status === 'function' ? overrides.status(options.cwd) : (overrides.status || STATUS_OK);
      callback(null, `${JSON.stringify(payload)}\n`, '');
      return;
    }
    const spec = argv[1] === 'inspect' && overrides.inspectAnswer !== undefined ? overrides.inspectAnswer : overrides.importAnswer;
    const answer = typeof spec === 'function' ? spec({ file, argv, options }) : (spec || {});
    callback(answer.error || null, answer.stdout || '', answer.stderr || '');
  };
  return {
    calls,
    exec,
    statusCalls: () => calls.filter((call) => call.argv[1] === 'integrator'),
    importCalls: () => calls.filter((call) => call.argv[1] === 'import'),
    inspectCalls: () => calls.filter((call) => call.argv[1] === 'inspect'),
  };
}

/** The op as the bridge would run it: our data dir, the file's role cache, and a fake launcher. */
function runOp(args, ctx = CTX, deps = {}) {
  const spy = launcher({ status: statusForRepo });
  return forwardOp.runForwardOp(args, ctx, {
    dataDir: () => dataDir,
    roleCache,
    execFile: spy.exec,
    ...deps,
  });
}

/** Assert a refusal by CODE — the lane's whole error contract is the code. */
async function refuses(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal, got a result');
}

async function refusesWithCode(promise, code) {
  const error = await refuses(promise);
  assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
  return error;
}

/** Commit one whole file (chunk… then commit) through the op. */
async function putFile({ file, bytes, from = FROM, jobId = JOB, repo = integrator, ctx = CTX }) {
  const id = uploadId(`${from}-${jobId}-${file}-${bytes.length}`);
  for (const slice of slices(bytes)) {
    await runOp({ stage: 'chunk', repo, from, jobId, file, uploadId: id, offset: slice.offset, data: slice.bytes.toString('base64'), chunkSha256: sha256(slice.bytes) }, ctx);
  }
  return runOp({ stage: 'commit', repo, from, jobId, file, uploadId: id, size: bytes.length, sha256: sha256(bytes) }, ctx);
}

// the op, its tier, and its two registrations

describe('the op and its registration', () => {
  test('`landing.forward` is RELAYABLE — a mirror reaches the integrator through the hub', () => {
    assert.equal(forwardOp.FORWARD_OP, 'landing.forward');
    assert.ok(hubBridge.RELAYABLE_OPS.includes('landing.forward'), `RELAYABLE_OPS=${hubBridge.RELAYABLE_OPS.join(', ')}`);
  });

  test('registerForwardOps registers the op tier `none` (membership authorizes it)', () => {
    const registered = [];
    const fakeHub = { registerOp: (name, def) => registered.push({ name, def }) };
    forwardOp.registerForwardOps(fakeHub, {});
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, 'landing.forward');
    assert.equal(registered[0].def.tier, 'none');
    assert.equal(typeof registered[0].def.run, 'function');
    // A tier-'none' op needs no trust file and no grant row: nothing here reads one.
    assert.equal(registered[0].def.trust, undefined);
    // The fs.put audit rule: a successful chunk is not a row; everything else is.
    assert.equal(registered[0].def.audit({ stage: 'chunk' }, { ok: true }), false);
    assert.equal(registered[0].def.audit({ stage: 'chunk' }, { ok: false }), true);
    assert.equal(registered[0].def.audit({ stage: 'commit' }, { ok: true }), true);
    assert.equal(registered[0].def.audit({ stage: 'import' }, { ok: true }), true);
  });

  test('the relay form is registered beside the fs/exec relays, tier `none`', () => {
    const registered = [];
    hubBridgeOps.registerRelayOps({ registerOp: (name, def) => registered.push({ name, def }) }, {});
    const relay = registered.find((entry) => entry.name === 'relay.landing.forward');
    assert.ok(relay, `registered: ${registered.map((entry) => entry.name).join(', ')}`);
    assert.equal(relay.def.tier, 'none');
  });

  test('the fixed constants the mirror and the runbook read', () => {
    assert.equal(forwardOp.FORWARD_OP_VERSION, 1);
    assert.equal(forwardOp.FORWARD_INBOX_DIR, 'landing-inbox');
    assert.equal(forwardOp.FORWARD_IMPORT_TIMEOUT_MS, 120_000);
    assert.equal(forwardOp.FORWARD_IMPORT_MAX_BUFFER, 1 << 20);
    assert.equal(forwardOp.FORWARD_ROLE_TIMEOUT_MS, 30_000);
    assert.equal(forwardOp.FORWARD_ROLE_CACHE_MS, 60_000);
    assert.equal(forwardOp.FORWARD_INSPECT_TIMEOUT_MS, 30_000);
    assert.deepEqual(forwardOp.FORWARD_FILES.bundle, { name: 'bundle', max: PUT_MAX_BYTES });
    assert.deepEqual(forwardOp.FORWARD_FILES.proofs, { name: 'proofs.json', max: 1024 * 1024 });
    assert.deepEqual(forwardOp.FORWARD_STAGES, ['probe', 'chunk', 'commit', 'import', 'inspect', 'abort', 'hold']);
  });
});

// the role check: ONE async child, cached

describe('the role check is one async child, cached per repo', () => {
  test('the check runs `land integrator status --json` — never synchronous git on CTM\'s thread', async () => {
    const spy = launcher({ status: statusForRepo });
    const cache = new Map();
    const { repo, role } = await forwardOp.validateRepo(integrator, { execFile: spy.exec, roleCache: cache, now: () => 1_000_000 });
    assert.equal(repo, integrator);
    assert.deepStrictEqual(role, { role: 'integrator', integrator: 'box-a', boxId: 'box-a', configured: true });
    assert.equal(spy.calls.length, 1, 'exactly one child for the whole check');
    const call = spy.calls[0];
    assert.equal(call.file, process.execPath);
    // The CLI path is the one lib/landing/forward.js derives for the ssh transport: one CLI, both carriers.
    assert.equal(call.argv[0], forward.importArgv(integrator, 'b', 'p', 'box-b', null)[1]);
    assert.deepStrictEqual(call.argv.slice(1), ['integrator', 'status', '--json']);
    assert.equal(call.options.cwd, integrator);
    assert.equal(call.options.timeout, forwardOp.FORWARD_ROLE_TIMEOUT_MS);
    assert.equal(call.options.maxBuffer, forwardOp.FORWARD_IMPORT_MAX_BUFFER);
    assert.notEqual(call.options.shell, true, 'never a shell');
  });

  test('a mirror refuses not_integrator naming both boxes, and the refusal is NOT cached', async () => {
    const spy = launcher({ status: statusForRepo });
    const cache = new Map();
    const error = await refusesWithCode(forwardOp.validateRepo(mirror, { execFile: spy.exec, roleCache: cache }), 'not_integrator');
    assert.match(error.message, /box-b/, error.message);
    assert.match(error.message, /box-a/, error.message);
    assert.equal(cache.has(mirror), false, 'a refusal ends the forward on its first chunk — no cache entry');
  });

  test('a status child that cannot answer is repo_invalid, never a silent accept', async () => {
    // A child that ran and exited non-zero (no payload), and a launcher fault (no child at all).
    await refusesWithCode(forwardOp.validateRepo(integrator, { execFile: launcher({ statusError: { code: 3, message: 'exited 3' } }).exec, roleCache: new Map() }), 'repo_invalid');
    await refusesWithCode(forwardOp.validateRepo(integrator, { execFile: launcher({ statusError: { code: 'ENOENT', message: 'spawn ENOENT' } }).exec, roleCache: new Map() }), 'repo_invalid');
  });

  test('a chunk (and an abort) after a cached probe makes ZERO execFile calls', async () => {
    const spy = launcher({ status: statusForRepo });
    const cache = new Map();
    const deps = { execFile: spy.exec, roleCache: cache };
    const probe = await runOp({ stage: 'probe', repo: integrator }, CTX, deps);
    assert.equal(probe.ok, true);
    assert.equal(spy.statusCalls().length, 1, 'the probe paid for one role child');

    const bytes = Buffer.from('a cached chunk');
    const id = uploadId('cache-warm');
    const chunk = await runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-cache', file: 'bundle', uploadId: id, offset: 0, data: bytes.toString('base64'), chunkSha256: sha256(bytes) }, CTX, deps);
    assert.equal(chunk.received, bytes.length);
    assert.equal(spy.calls.length, 1, 'the cached verdict cost no child process');
    await runOp({ stage: 'abort', repo: integrator, from: FROM, jobId: 'jr-cache', file: 'bundle', uploadId: id }, CTX, deps);
    assert.equal(spy.calls.length, 1, 'abort reuses the cached verdict too');
  });

  test('an entry older than FORWARD_ROLE_CACHE_MS triggers exactly ONE new status child', async () => {
    const spy = launcher({ status: statusForRepo });
    const cache = new Map();
    let clock = 1_000_000;
    const deps = { execFile: spy.exec, roleCache: cache, now: () => clock };
    const chunkArgs = (seed) => {
      const bytes = Buffer.from(`chunk ${seed}`);
      return { stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-cache-expiry', file: 'bundle', uploadId: uploadId(seed), offset: 0, data: bytes.toString('base64'), chunkSha256: sha256(bytes) };
    };

    await runOp({ stage: 'probe', repo: integrator }, CTX, deps);
    assert.equal(spy.statusCalls().length, 1);
    clock += forwardOp.FORWARD_ROLE_CACHE_MS - 1; // still inside the window
    await runOp(chunkArgs('young'), CTX, deps);
    assert.equal(spy.statusCalls().length, 1, 'one millisecond inside the window, no new child');
    clock += 2; // one millisecond past it
    await runOp(chunkArgs('old'), CTX, deps);
    assert.equal(spy.statusCalls().length, 2, 'past the window the role is read again');
    await runOp({ stage: 'abort', repo: integrator, from: FROM, jobId: 'jr-cache-expiry', file: 'bundle', uploadId: uploadId('old') }, CTX, deps);
    assert.equal(spy.statusCalls().length, 2, 'and the fresh verdict is cached again');
  });

  test('every stage is behind the check — a bad repo refuses before the inbox exists', async () => {
    const before = tree(dataDir);
    const cache = new Map();
    const spy = launcher({ status: statusForRepo });
    const deps = { execFile: spy.exec, roleCache: cache };
    await refusesWithCode(runOp({ stage: 'chunk', repo: bare, from: FROM, jobId: 'jr-bare', file: 'bundle', uploadId: uploadId('bare'), offset: 0, data: '', chunkSha256: sha256(Buffer.alloc(0)) }, CTX, deps), 'repo_invalid');
    await refusesWithCode(runOp({ stage: 'probe', repo: path.join(root, 'nowhere') }, CTX, deps), 'repo_invalid');
    assert.deepStrictEqual(spy.calls, [], 'a path that is not a checkout never spawns a child');
    assert.deepStrictEqual(tree(dataDir), before);
  });
});

// the probe and the repo check

describe('probe + the repo check', () => {
  test('an integrator repo answers the probe, and the probe writes NOTHING', async () => {
    const before = tree(dataDir);
    const result = await runOp({ stage: 'probe', repo: integrator });
    assert.deepStrictEqual(result, { ok: true, op_version: 1, role: 'integrator', boxId: 'box-a', integrator: 'box-a' });
    assert.deepStrictEqual(tree(dataDir), before, 'the probe is a read');
  });

  test('a MIRROR repo answers not_integrator — the receiver decides, not the caller', async () => {
    const error = await refusesWithCode(runOp({ stage: 'probe', repo: mirror }), 'not_integrator');
    assert.match(error.message, /box-b/);
  });

  test('a relative, missing or `.ctm.json`-less repo is repo_invalid', async () => {
    await refusesWithCode(runOp({ stage: 'probe', repo: 'relative/checkout' }), 'repo_invalid');
    await refusesWithCode(runOp({ stage: 'probe', repo: path.join(root, 'nowhere') }), 'repo_invalid');
    await refusesWithCode(runOp({ stage: 'probe', repo: bare }), 'repo_invalid');
    await refusesWithCode(runOp({ stage: 'probe' }), 'repo_invalid');
    await refusesWithCode(runOp({ stage: 'probe', repo: 42 }), 'repo_invalid');
    // A realpath that resolves to a FILE (not a directory) is refused too.
    await refusesWithCode(runOp({ stage: 'probe', repo: path.join(integrator, '.ctm.json') }), 'repo_invalid');
  });

  test('an unknown stage is stage_invalid, refused before anything else', async () => {
    await refusesWithCode(runOp({ stage: 'purge', repo: integrator }), 'stage_invalid');
    await refusesWithCode(runOp({ repo: integrator }), 'stage_invalid');
    // The stage is checked FIRST: a bad stage is a bad stage whatever the repo names.
    await refusesWithCode(runOp({ stage: 'purge', repo: '/not/a/repo' }), 'stage_invalid');
  });
});

// the derived inbox, its names and its cap

describe('the derived inbox and its caps', () => {
  test('chunk…commit lands <dataDir>/landing-inbox/<from>/<jobId>/{bundle,proofs.json} 0600/0700', async () => {
    const bytes = crypto.randomBytes(PUT_CHUNK_BYTES + 4096);
    const committed = await putFile({ file: 'bundle', bytes });
    assert.equal(committed.path, path.join(inboxDir(FROM, JOB), 'bundle'));
    assert.deepStrictEqual(fs.readFileSync(committed.path), bytes, 'the bytes on disk are the bytes sent');
    assert.equal(fs.statSync(committed.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(committed.path)).mode & 0o777, 0o700);
    // the caller names the FILE as an enum and nothing else — 'proofs' is proofs.json.
    const proofs = Buffer.from('{"contract":1,"format":"landing-forward/1","meta":{},"proofs":[]}\n');
    const packet = await putFile({ file: 'proofs', bytes: proofs });
    assert.equal(packet.path, path.join(inboxDir(FROM, JOB), 'proofs.json'));
    assert.deepStrictEqual(fs.readFileSync(packet.path), proofs);
    // this job's whole tree is the two derived names — no part file, nothing else. (Other cases
    // in this file share `dataDir`, so the assertion is scoped to the one job this case owns.)
    assert.deepStrictEqual(tree(inboxDir(FROM, JOB)), ['bundle', 'proofs.json']);
    // A second job under the same forwarder is its own directory (the forwarder's dir lists both).
    await putFile({ file: 'bundle', bytes: Buffer.from('other'), jobId: 'jr-other' });
    const jobsSeen = fs.readdirSync(path.join(dataDir, 'landing-inbox', FROM));
    assert.ok(jobsSeen.includes(JOB) && jobsSeen.includes('jr-other'), `both jobs have their own dir: ${jobsSeen.join(', ')}`);
  });

  test('a traversal name is refused before any write (from, jobId, file)', async () => {
    const before = tree(dataDir);
    for (const from of ['a/b', '..', '.', '', '../etc', '/abs', 'a\\b', '-leading-dash']) {
      await refusesWithCode(runOp({ stage: 'chunk', repo: integrator, from, jobId: JOB, file: 'bundle', uploadId: uploadId(from), offset: 0, data: '', chunkSha256: sha256(Buffer.alloc(0)) }), 'segment_invalid');
      await refusesWithCode(runOp({ stage: 'commit', repo: integrator, from, jobId: JOB, file: 'bundle', uploadId: uploadId(from), size: 0, sha256: sha256(Buffer.alloc(0)) }), 'segment_invalid');
      await refusesWithCode(runOp({ stage: 'abort', repo: integrator, from, jobId: JOB, file: 'bundle', uploadId: uploadId(from) }), 'segment_invalid');
    }
    for (const jobId of ['a/b', '..', '.', '', '-', '../x', '..\\x']) {
      await refusesWithCode(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId, file: 'bundle', uploadId: uploadId(jobId), offset: 0, data: '', chunkSha256: sha256(Buffer.alloc(0)) }), 'segment_invalid');
    }
    // `file` is an enum, never a path — '../x' and a plain name are both file_invalid.
    for (const file of ['../x', 'bundle/../bundle', '', 'Bundle', 'proofs.json', null]) {
      await refusesWithCode(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: JOB, file, uploadId: uploadId('f'), offset: 0, data: '', chunkSha256: sha256(Buffer.alloc(0)) }), 'file_invalid');
      await refusesWithCode(runOp({ stage: 'commit', repo: integrator, from: FROM, jobId: JOB, file, uploadId: uploadId('f'), size: 0, sha256: sha256(Buffer.alloc(0)) }), 'file_invalid');
    }
    assert.deepStrictEqual(tree(dataDir), before, 'not one refused call created a path');
  });

  test('an over-cap file is `too_large` before a byte is written', async () => {
    const before = tree(dataDir);
    // The cap is per FILE: 64 MiB for the bundle, 1 MiB for the proofs packet.
    await refusesWithCode(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-caps', file: 'bundle', uploadId: uploadId('cap-b'), offset: PUT_MAX_BYTES, data: Buffer.from('x').toString('base64'), chunkSha256: sha256(Buffer.from('x')) }), 'too_large');
    await refusesWithCode(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-caps', file: 'bundle', uploadId: uploadId('cap-b'), offset: PUT_MAX_BYTES - 1, data: Buffer.from('xy').toString('base64'), chunkSha256: sha256(Buffer.from('xy')) }), 'too_large');
    await refusesWithCode(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-caps', file: 'proofs', uploadId: uploadId('cap-p'), offset: 1024 * 1024, data: Buffer.from('x').toString('base64'), chunkSha256: sha256(Buffer.from('x')) }), 'too_large');
    assert.deepStrictEqual(tree(dataDir), before, 'a refused chunk wrote nothing');
    // The line the cap draws is exact: the whole 1 MiB proofs packet is accepted, one byte more is not.
    const body = crypto.randomBytes(1024 * 1024);
    const first = await runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-caps', file: 'proofs', uploadId: uploadId('cap-p'), offset: 0, data: body.toString('base64'), chunkSha256: sha256(body) });
    assert.equal(first.received, 1024 * 1024);
    await refusesWithCode(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-caps', file: 'proofs', uploadId: uploadId('cap-p'), offset: 1024 * 1024, data: Buffer.from('x').toString('base64'), chunkSha256: sha256(Buffer.from('x')) }), 'too_large');
    await runOp({ stage: 'abort', repo: integrator, from: FROM, jobId: 'jr-caps', file: 'proofs', uploadId: uploadId('cap-p') });
  });

  test('meta: a replayed chunk and a gapped offset still refuse, inside this inbox', async () => {
    const id = uploadId('replay');
    const args = { stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-replay', file: 'bundle', uploadId: id, offset: 0, data: Buffer.from('first').toString('base64'), chunkSha256: sha256(Buffer.from('first')) };
    await runOp(args);
    await refusesWithCode(runOp(args), 'upload_exists');
    await refusesWithCode(runOp({ ...args, offset: 1, data: Buffer.from('xxxx').toString('base64'), chunkSha256: sha256(Buffer.from('xxxx')) }), 'offset_mismatch');
    await refusesWithCode(runOp({ ...args, offset: 99, data: '', chunkSha256: sha256(Buffer.alloc(0)) }), 'offset_mismatch');
    assert.equal(fs.readFileSync(path.join(inboxDir(FROM, 'jr-replay'), '.put-' + id + '.part'), 'utf8'), 'first', 'the refused chunks wrote nothing');
    await runOp({ stage: 'abort', repo: integrator, from: FROM, jobId: 'jr-replay', file: 'bundle', uploadId: id });
  });
});

// the ONE argv

describe('import runs exactly one argv, never a shell', () => {
  test('the argv is the line, the actor is the VERIFIED caller, and a forged byMachine is ignored', async () => {
    const bytes = crypto.randomBytes(2048);
    await putFile({ file: 'bundle', bytes, jobId: 'jr-argv' });
    await putFile({ file: 'proofs', bytes: Buffer.from('{"proofs":[]}'), jobId: 'jr-argv' });
    const spy = launcher({ status: statusForRepo, importAnswer: { stdout: '{"contract":1,"ok":true,"jobId":"jr-1"}\n' } });

    const result = await runOp(
      // A forged byMachine/from-lookalike in the ARGS must not reach the argv.
      { stage: 'import', repo: integrator, from: FROM, jobId: 'jr-argv', session: '5e550208-5e55-7f7c-8a8f-f33c4b5e23a5', byMachine: 'attacker-box' },
      CTX,
      { execFile: spy.exec },
    );

    const imports = spy.importCalls();
    assert.equal(imports.length, 1, 'exactly one child runs the import');
    const call = imports[0];
    const dir = inboxDir(FROM, 'jr-argv');
    // The CLI path is the one the ssh transport derives, byte for byte (one CLI, both carriers).
    const cli = forward.importArgv(integrator, path.join(dir, 'bundle'), path.join(dir, 'proofs.json'), FROM, null)[1];
    assert.deepStrictEqual(call.argv, [
      cli, 'import', '--repo', integrator, '--bundle', path.join(dir, 'bundle'), '--proofs', path.join(dir, 'proofs.json'),
      '--from', FROM, '--json', '--by-machine', MACHINE, '--session', '5e550208-5e55-7f7c-8a8f-f33c4b5e23a5',
    ]);
    assert.ok(!call.argv.includes('attacker-box'), 'the args can never name the actor');
    assert.equal(call.file, process.execPath);
    assert.deepStrictEqual(Object.keys(call.options).sort(), ['cwd', 'encoding', 'maxBuffer', 'timeout']);
    assert.equal(call.options.cwd, integrator);
    assert.equal(call.options.timeout, forwardOp.FORWARD_IMPORT_TIMEOUT_MS);
    assert.equal(call.options.maxBuffer, forwardOp.FORWARD_IMPORT_MAX_BUFFER);
    assert.notEqual(call.options.shell, true, 'never a shell');
    // The result is the shape forward.js parses unchanged.
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '{"contract":1,"ok":true,"jobId":"jr-1"}\n');
    assert.equal(result.stderr, '');
    // a successful import consumed the packet.
    assert.equal(fs.existsSync(dir), false, 'the job inbox dir is removed after a successful import');
  });

  test('without --session the argv carries no --session flag', async () => {
    await putFile({ file: 'bundle', bytes: Buffer.from('b'), jobId: 'jr-nosession' });
    await putFile({ file: 'proofs', bytes: Buffer.from('p'), jobId: 'jr-nosession' });
    const spy = launcher({ status: statusForRepo });
    await runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-nosession' }, CTX, { execFile: spy.exec });
    assert.deepStrictEqual(spy.importCalls()[0].argv.slice(-2), ['--by-machine', MACHINE]);
  });

  test('a refusal the integrator reports comes back as {status, stdout, stderr} — and the inbox is kept', async () => {
    await putFile({ file: 'bundle', bytes: Buffer.from('b2'), jobId: 'jr-refused' });
    await putFile({ file: 'proofs', bytes: Buffer.from('p2'), jobId: 'jr-refused' });
    const spy = launcher({
      status: statusForRepo,
      importAnswer: { error: { code: 3, message: 'exited 3' }, stdout: '{"ok":false,"error":"conflict_at_submit"}', stderr: 'land: error: conflict_at_submit\n' },
    });
    const result = await runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-refused' }, CTX, { execFile: spy.exec });
    assert.deepStrictEqual(result, { status: 3, stdout: '{"ok":false,"error":"conflict_at_submit"}', stderr: 'land: error: conflict_at_submit\n' });
    assert.equal(fs.existsSync(inboxDir(FROM, 'jr-refused')), true, 'a refused import keeps the packet for the next attempt');
  });

  test('a child that never exited normally is status null (the mirror classifies it transient)', async () => {
    await putFile({ file: 'bundle', bytes: Buffer.from('b3'), jobId: 'jr-killed' });
    await putFile({ file: 'proofs', bytes: Buffer.from('p3'), jobId: 'jr-killed' });
    const spy = launcher({ status: statusForRepo, importAnswer: { error: { code: null, killed: true, signal: 'SIGTERM', message: 'timed out' } } });
    const result = await runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-killed' }, CTX, { execFile: spy.exec });
    assert.equal(result.status, null);
    assert.equal(fs.existsSync(inboxDir(FROM, 'jr-killed')), true);
  });

  test('a launcher fault is named `import_failed`, never a bare op_failed', async () => {
    await putFile({ file: 'bundle', bytes: Buffer.from('b4'), jobId: 'jr-fault' });
    await putFile({ file: 'proofs', bytes: Buffer.from('p4'), jobId: 'jr-fault' });
    const failing = launcher({ status: statusForRepo, importAnswer: { error: { code: 'ENOENT', message: 'spawn ENOENT' } } });
    await refusesWithCode(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-fault' }, CTX, { execFile: failing.exec }), 'import_failed');
    // A launcher that throws synchronously on the IMPORT (after answering the role read) is the same.
    const throwing = {
      execFile: (file, argv, options, callback) => {
        if (argv[1] === 'integrator') {
          callback(null, `${JSON.stringify(STATUS_OK)}\n`, '');
          return;
        }
        throw new TypeError('options');
      },
    };
    await refusesWithCode(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-fault' }, CTX, { execFile: throwing.execFile }), 'import_failed');
  });

  test('import refuses files_missing when either file was never committed', async () => {
    await putFile({ file: 'bundle', bytes: Buffer.from('only-bundle'), jobId: 'jr-missing' });
    const spy = launcher({ status: statusForRepo });
    await refusesWithCode(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-missing' }, CTX, { execFile: spy.exec }), 'files_missing');
    assert.deepStrictEqual(spy.importCalls(), [], 'nothing was launched to import an incomplete packet');
    await putFile({ file: 'proofs', bytes: Buffer.from('now-both'), jobId: 'jr-missing' });
    await runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-missing' }, CTX, { execFile: spy.exec });
    assert.equal(spy.importCalls().length, 1);
  });

  test('import requires an authenticated caller identity, and a bad session is session_invalid', async () => {
    await putFile({ file: 'bundle', bytes: Buffer.from('b5'), jobId: 'jr-identity' });
    await putFile({ file: 'proofs', bytes: Buffer.from('p5'), jobId: 'jr-identity' });
    const spy = launcher({ status: statusForRepo });
    await refusesWithCode(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-identity' }, {}, { execFile: spy.exec }), 'caller_invalid');
    await refusesWithCode(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-identity', session: 'not a session' }, CTX, { execFile: spy.exec }), 'session_invalid');
    await refusesWithCode(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-identity', session: 'A'.repeat(40) }, CTX, { execFile: spy.exec }), 'session_invalid');
    assert.deepStrictEqual(spy.importCalls(), []);
  });

  test('every stage refuses on a non-integrator repo, before it touches the inbox', async () => {
    const before = tree(dataDir);
    await refusesWithCode(runOp({ stage: 'chunk', repo: mirror, from: FROM, jobId: 'jr-mirror', file: 'bundle', uploadId: uploadId('m'), offset: 0, data: '', chunkSha256: sha256(Buffer.alloc(0)) }), 'not_integrator');
    await refusesWithCode(runOp({ stage: 'commit', repo: mirror, from: FROM, jobId: 'jr-mirror', file: 'bundle', uploadId: uploadId('m'), size: 0, sha256: sha256(Buffer.alloc(0)) }), 'not_integrator');
    await refusesWithCode(runOp({ stage: 'import', repo: mirror, from: FROM, jobId: 'jr-mirror' }), 'not_integrator');
    await refusesWithCode(runOp({ stage: 'inspect', repo: mirror, jobId: 'jr-mirror' }), 'not_integrator');
    await refusesWithCode(runOp({ stage: 'abort', repo: mirror, from: FROM, jobId: 'jr-mirror', file: 'bundle', uploadId: uploadId('m') }), 'not_integrator');
    assert.deepStrictEqual(tree(dataDir), before);
  });
});

// the integrator QUALIFIES a caller CTM did not start. The op accepts EITHER the uuid shape
// (unchanged) OR an `ext:<harness>:<id>` id, which it hands to `land import` as
// `<id>@<ctx.machineInstanceId>` — the qualifier ALWAYS from the link identity, never from args
// A caller-supplied qualifier (`ext:…@other`) is not an accepted shape, so a
// machine can never name another machine's job.

describe('the integrator qualifies an ext: caller session', () => {
  const UUID = '5e550208-5e55-7f7c-8a8f-f33c4b5e23a5';
  const EXT_CLAUDE = 'ext:claude:0123456789abcdef';
  const EXT_CODEX = 'ext:codex:fedcba9876543210';

  /** Commit one packet and run the import stage, returning the recording launcher's import call. */
  async function importCall({ session, jobId, ctx = CTX }) {
    await putFile({ file: 'bundle', bytes: Buffer.from(`bundle:${jobId}`), jobId });
    await putFile({ file: 'proofs', bytes: Buffer.from(`proofs:${jobId}`), jobId });
    const spy = launcher({ status: statusForRepo });
    const result = await runOp({ stage: 'import', repo: integrator, from: FROM, jobId, session }, ctx, { execFile: spy.exec });
    return { result, spy, calls: spy.importCalls() };
  }

  function sessionArgOf(call) {
    const index = call.argv.indexOf('--session');
    assert.ok(index > -1, `the argv carries --session: ${JSON.stringify(call.argv)}`);
    return call.argv[index + 1];
  }

  test('an `ext:` session is passed to `land import` as `<id>@<ctx.machineInstanceId>`', async () => {
    const claude = await importCall({ session: EXT_CLAUDE, jobId: 'jr-ext-claude' });
    assert.equal(claude.calls.length, 1, 'exactly one import child');
    assert.equal(sessionArgOf(claude.calls[0]), `${EXT_CLAUDE}@${MACHINE}`);

    // The OTHER harness is the same shape, and the qualifier is the ctx machine — never a constant.
    const codex = await importCall({ session: EXT_CODEX, jobId: 'jr-ext-codex', ctx: { machineInstanceId: 'machine-b' } });
    assert.equal(sessionArgOf(codex.calls[0]), `${EXT_CODEX}@machine-b`);

    // A forged machine identity in the ARGS (never the ctx) can not reach the argv.
    const forged = await importCall({ session: EXT_CLAUDE, jobId: 'jr-ext-forged', ctx: CTX });
    assert.ok(!forged.calls[0].argv.includes('attacker-box'), 'the args can never name the qualifier');
    assert.equal(sessionArgOf(forged.calls[0]), `${EXT_CLAUDE}@${MACHINE}`);
  });

  test('a caller-supplied qualifier — or any other shape — is session_invalid', async () => {
    const bad = [
      `${EXT_CLAUDE}@other`,          // a caller-supplied qualifier: the whole point of
      `${EXT_CLAUDE}@`,               // an empty qualifier
      `${EXT_CLAUDE}@${MACHINE}`,     // even the RIGHT machine, supplied by the caller, is not a shape
      'ext:claude:ab',                // id shorter than the 8-char floor
      'ext:foo:0123456789abcdef',     // harness outside {claude, codex}
      `ext:claude:${'a'.repeat(129)}`, // one char past the 128-char id cap
      'ext:claude:-0123456789abcdef',  // an id that starts with a dash
    ];
    for (const session of bad) {
      const spy = launcher({ status: statusForRepo });
      await refusesWithCode(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-ext-bad', session }, CTX, { execFile: spy.exec }), 'session_invalid');
      assert.deepStrictEqual(spy.importCalls(), [], `nothing launches the import for ${JSON.stringify(session)}`);
    }
  });

  test('a uuid session is passed through byte-identically ( unchanged)', async () => {
    const uuid = await importCall({ session: UUID, jobId: 'jr-ext-uuid' });
    const dir = inboxDir(FROM, 'jr-ext-uuid');
    const cli = forward.importArgv(integrator, path.join(dir, 'bundle'), path.join(dir, 'proofs.json'), FROM, null)[1];
    // The WHOLE argv is the line, unchanged: the uuid rides `--session` verbatim.
    assert.deepStrictEqual(uuid.calls[0].argv, [
      cli, 'import', '--repo', integrator, '--bundle', path.join(dir, 'bundle'), '--proofs', path.join(dir, 'proofs.json'),
      '--from', FROM, '--json', '--by-machine', MACHINE, '--session', UUID,
    ]);
  });
});

// (fix): stage `inspect` — the READ-ONLY twin of the import, so a mirror's `land wait`
// follows its forwarded job through the op instead of an `exec` grant

describe('stage inspect reads the integrator\'s own queue, and writes nothing', () => {
  test('the argv is exactly `land inspect <jobId> --repo <repo>`, one child, 30 s, no shell', async () => {
    const spy = launcher({ status: statusForRepo, inspectAnswer: { stdout: `${JSON.stringify({ contract: 1, job: { id: 'jr-int-7', state: 'queued' } })}\n`, stderr: '' } });
    const inboxBefore = tree(dataDir);
    const result = await runOp({ stage: 'inspect', repo: integrator, jobId: 'jr-int-7' }, CTX, { execFile: spy.exec });
    // The SAME shape the import answers with, so forward.js's parsing is unchanged.
    assert.deepStrictEqual(result, { status: 0, stdout: `${JSON.stringify({ contract: 1, job: { id: 'jr-int-7', state: 'queued' } })}\n`, stderr: '' });
    const inspectCalls = spy.inspectCalls();
    assert.equal(inspectCalls.length, 1, 'exactly one child for the read');
    const call = inspectCalls[0];
    assert.equal(call.file, process.execPath, 'the brokered launcher, never a shell');
    // The CLI is the one lib/landing/forward.js derives for its own carriers: one CLI, both paths.
    assert.equal(call.argv[0], forward.importArgv(integrator, 'b', 'p', 'box-b', null)[1]);
    // The exact argv the ssh transport's `exec` used to build — `inspect` takes no `--json`
    // (lib/landing/cli-spec.js) and `--repo` is what names the checkout the read runs against.
    assert.deepStrictEqual(call.argv.slice(1), ['inspect', 'jr-int-7', '--repo', integrator]);
    assert.equal(call.options.cwd, integrator);
    assert.equal(call.options.timeout, forwardOp.FORWARD_INSPECT_TIMEOUT_MS);
    assert.equal(call.options.maxBuffer, forwardOp.FORWARD_IMPORT_MAX_BUFFER);
    assert.notEqual(call.options.shell, true, 'never a shell');
    // It is a READ: no import, no session, and not one byte added under the data dir.
    assert.deepStrictEqual(spy.importCalls(), [], 'no import ran');
    assert.deepStrictEqual(tree(dataDir), inboxBefore, 'the read wrote nothing into the inbox');
  });

  test('a job id that is not a plain ref-path segment is refused before any child runs', async () => {
    for (const jobId of ['../escape', 'a/b', '', 42, null]) {
      const spy = launcher({ status: statusForRepo });
      await refusesWithCode(runOp({ stage: 'inspect', repo: integrator, jobId }, CTX, { execFile: spy.exec }), 'segment_invalid');
      assert.deepStrictEqual(spy.inspectCalls(), [], `no child for jobId ${JSON.stringify(jobId)}`);
    }
  });

  test('the read reuses the cached role verdict (no second status child) and needs no session', async () => {
    const spy = launcher({ status: statusForRepo });
    const cache = new Map();
    const deps = { execFile: spy.exec, roleCache: cache };
    await runOp({ stage: 'probe', repo: integrator }, CTX, deps);
    await runOp({ stage: 'inspect', repo: integrator, jobId: 'jr-int-8' }, CTX, deps);
    assert.equal(spy.statusCalls().length, 1, 'the role child was paid for once');
    assert.equal(spy.inspectCalls().length, 1);
    // The caller identity is NOT required: an inspect is a read of this box's own queue, not an import.
    const anonymous = await runOp({ stage: 'inspect', repo: integrator, jobId: 'jr-int-8' }, {}, { execFile: spy.exec, roleCache: cache });
    assert.equal(typeof anonymous.status, 'number', 'a callCtx with no machine identity still reads');
  });

  test('a launcher fault is named `inspect_failed`, never a bare op_failed', async () => {
    const spy = launcher({ status: statusForRepo, inspectAnswer: { error: { code: 'ENOENT', message: 'spawn ENOENT' } } });
    const error = await refusesWithCode(runOp({ stage: 'inspect', repo: integrator, jobId: 'jr-int-9' }, CTX, { execFile: spy.exec }), 'inspect_failed');
    assert.match(error.message, /could not run/);
    // A child that RAN and exited non-zero is a verdict, not a fault: it comes back as its status.
    const exited = await runOp({ stage: 'inspect', repo: integrator, jobId: 'jr-int-10' }, CTX, { execFile: launcher({ status: statusForRepo, inspectAnswer: { error: { code: 3 }, stdout: '', stderr: 'no such job' } }).exec });
    assert.deepStrictEqual(exited, { status: 3, stdout: '', stderr: 'no such job' });
  });
});

// stage `hold`: the HOME box ships its program's ledger entry to the integrator

describe('stage hold runs one fixed `land hold-ledger record` argv, never a shell', () => {
  /** The `hold-ledger` children a spy saw (the role read is a different argv[1]). */
  const holdCalls = (spy) => spy.calls.filter((call) => call.argv[1] === 'hold-ledger');

  test('the argv is exactly the receiver line — the actor/values are args, the inbox is untouched', async () => {
    const before = tree(dataDir);
    const answer = { stdout: `${JSON.stringify({ contract: 1, ok: true, program: 'prg_1', held: true, home: FROM })}\n` };
    const spy = launcher({ status: statusForRepo, importAnswer: answer });
    const result = await runOp({ stage: 'hold', repo: integrator, programId: 'prg_1', held: true, from: FROM }, CTX, { execFile: spy.exec });
    // The SAME `{status, stdout, stderr}` shape the import/inspect answer with, so the sender parses a
    // refusal and a success alike — plus the normalized ACKNOWLEDGEMENT: `ok:true` only when the
    // child exited 0 AND printed `{ok:true}` (which the CLI does after its ledger rename completed).
    assert.deepStrictEqual(result, {
      status: 0, stdout: answer.stdout, stderr: '',
      ok: true, program: 'prg_1', held: true, home: FROM, rev: null, error: null,
    });
    const calls = holdCalls(spy);
    assert.equal(calls.length, 1, 'exactly one child runs the record');
    const call = calls[0];
    assert.equal(call.file, process.execPath);
    // The CLI path is the one lib/landing/forward.js derives: one CLI, both carriers.
    assert.equal(call.argv[0], forward.importArgv(integrator, 'b', 'p', 'box-b', null)[1]);
    assert.deepStrictEqual(call.argv.slice(1), [
      'hold-ledger', 'record', '--repo', integrator, '--program', 'prg_1', '--held', 'true', '--from', FROM, '--json',
    ]);
    assert.equal(call.options.cwd, integrator);
    assert.equal(call.options.timeout, forwardOp.FORWARD_HOLD_TIMEOUT_MS);
    assert.equal(call.options.maxBuffer, forwardOp.FORWARD_IMPORT_MAX_BUFFER);
    assert.notEqual(call.options.shell, true, 'never a shell');
    // A hold is a ledger write on the integrator's box: no import, no session, no inbox byte here.
    assert.deepStrictEqual(spy.importCalls(), [], 'no import ran');
    assert.deepStrictEqual(tree(dataDir), before, 'the inbox is untouched');
  });

  test('--at/--reason ride only when given, and held:false prints the literal `false`', async () => {
    const spy = launcher({ status: statusForRepo });
    await runOp({
      stage: 'hold', repo: integrator, programId: 'prg_2', held: false,
      at: '2026-11-24T00:00:00.000Z', reason: 'released by EM', from: FROM,
    }, CTX, { execFile: spy.exec });
    assert.deepStrictEqual(holdCalls(spy)[0].argv.slice(1), [
      'hold-ledger', 'record', '--repo', integrator, '--program', 'prg_2', '--held', 'false',
      '--at', '2026-11-24T00:00:00.000Z', '--reason', 'released by EM', '--from', FROM, '--json',
    ]);
    // A bare release (no at, no reason) omits both optional flags rather than sending empty strings.
    const bare = launcher({ status: statusForRepo });
    await runOp({ stage: 'hold', repo: integrator, programId: 'prg_2', held: false, from: FROM }, CTX, { execFile: bare.exec });
    assert.deepStrictEqual(holdCalls(bare)[0].argv.slice(1), [
      'hold-ledger', 'record', '--repo', integrator, '--program', 'prg_2', '--held', 'false', '--from', FROM, '--json',
    ]);
  });

  test('a malformed payload is refused before ANY child — the role read included', async () => {
    const cases = [
      [{ programId: 'bad id!', held: true, from: FROM }, 'program_invalid'],
      [{ programId: '', held: true, from: FROM }, 'program_invalid'],
      [{ programId: 42, held: true, from: FROM }, 'program_invalid'],
      [{ programId: 'prg_1', held: 'true', from: FROM }, 'held_invalid'],
      [{ programId: 'prg_1', held: 1, from: FROM }, 'held_invalid'],
      [{ programId: 'prg_1', held: true, at: 'not-a-date', from: FROM }, 'at_invalid'],
      [{ programId: 'prg_1', held: true, reason: 'x'.repeat(forwardOp.FORWARD_HOLD_REASON_MAX + 1), from: FROM }, 'reason_invalid'],
      [{ programId: 'prg_1', held: true, from: '../escape' }, 'segment_invalid'],
      [{ programId: 'prg_1', held: true, from: '' }, 'segment_invalid'],
    ];
    for (const [payload, code] of cases) {
      const spy = launcher({ status: statusForRepo });
      // repo names the integrator, yet the payload is refused BEFORE validateRepo — zero children.
      await refusesWithCode(runOp({ stage: 'hold', repo: integrator, ...payload }, CTX, { execFile: spy.exec }), code);
      assert.deepStrictEqual(spy.calls, [], `${code}: not one child started`);
    }
  });

  test('a non-integrator repo refuses not_integrator after the payload validates', async () => {
    const spy = launcher({ status: statusForRepo });
    await refusesWithCode(runOp({ stage: 'hold', repo: mirror, programId: 'prg_1', held: true, from: FROM }, CTX, { execFile: spy.exec }), 'not_integrator');
    assert.deepStrictEqual(holdCalls(spy), [], 'no record child on a mirror');
  });

  test('a launcher fault is `hold_failed`; a child that exited is a verdict, not a fault', async () => {
    const failing = launcher({ status: statusForRepo, importAnswer: { error: { code: 'ENOENT', message: 'spawn ENOENT' } } });
    await refusesWithCode(runOp({ stage: 'hold', repo: integrator, programId: 'prg_1', held: true, from: FROM }, CTX, { execFile: failing.exec }), 'hold_failed');
    // A record that RAN and exited non-zero (a hold_home_mismatch refusal) is the child's own status —
    // and its `ok:false` carries the child's own refusal code, never a silent success.
    const refused = await runOp(
      { stage: 'hold', repo: integrator, programId: 'prg_1', held: false, from: 'box-other' },
      CTX,
      { execFile: launcher({ status: statusForRepo, importAnswer: { error: { code: 1 }, stdout: '{"ok":false,"error":"hold_home_mismatch"}\n', stderr: '' } }).exec },
    );
    assert.deepStrictEqual(refused, {
      status: 1, stdout: '{"ok":false,"error":"hold_home_mismatch"}\n', stderr: '',
      ok: false, program: 'prg_1', held: false, home: 'box-other', rev: null, error: 'hold_home_mismatch',
    });
  });

  test('the ACKNOWLEDGEMENT is exit 0 AND `{ok:true}` — either half alone is `ok:false`', async () => {
    const hold = { stage: 'hold', repo: integrator, programId: 'prg_1', held: true, from: FROM };
    const run = (answer) => runOp(hold, CTX, { execFile: launcher({ status: statusForRepo, importAnswer: answer }).exec });
    // The one success: the child exited 0 and printed the CLI's own `{ok:true, rev}` — the writer's
    // `writeHoldEntry` resolved, i.e. the ledger document's atomic rename completed.
    const acked = await run({ stdout: '{"contract":1,"ok":true,"program":"prg_1","held":true,"home":"box-b","rev":3}\n' });
    assert.equal(acked.ok, true);
    assert.equal(acked.rev, 3, 'the integrator\'s new ledger revision rides back to the sender');
    // Exit 0 but a refusal payload (a fake/older CLI): NOT an acknowledgement.
    const lying = await run({ stdout: '{"ok":false,"error":"hold_home_mismatch"}\n' });
    assert.equal(lying.ok, false);
    assert.equal(lying.error, 'hold_home_mismatch');
    // Non-zero exit but an `{ok:true}` payload (a torn write that still printed): NOT an acknowledgement.
    const torn = await run({ error: { code: 1 }, stdout: '{"ok":true}\n' });
    assert.equal(torn.ok, false);
    // A silent child that exited 0: no payload at all is a refusal, never a success.
    assert.equal((await run({ stdout: '' })).ok, false);
  });
});

// meta (abuse) — the whole surface, asserted from outside the inbox

describe('meta (abuse)', () => {
  test('nothing this op refuses or accepts ever writes outside <dataDir>/landing-inbox', async () => {
    const dataTree = tree(dataDir);
    const outside = tree(root);
    const spy = launcher({ status: statusForRepo });
    // A spread of hostile calls: path traversal, oversize, a forged actor, a missing packet, a
    // non-integrator repo, a bad stage.
    await refuses(runOp({ stage: 'chunk', repo: integrator, from: '../../etc', jobId: JOB, file: 'bundle', uploadId: uploadId('h1'), offset: 0, data: 'AAAA', chunkSha256: sha256(Buffer.from('AAAA')) }));
    await refuses(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: '..', file: 'bundle', uploadId: uploadId('h2'), offset: 0, data: 'AAAA', chunkSha256: sha256(Buffer.from('AAAA')) }));
    await refuses(runOp({ stage: 'commit', repo: integrator, from: FROM, jobId: JOB, file: '../bundle', uploadId: uploadId('h3'), size: 0, sha256: sha256(Buffer.alloc(0)) }));
    await refuses(runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-abuse-cap', file: 'bundle', uploadId: uploadId('h4'), offset: PUT_MAX_BYTES, data: 'AAAA', chunkSha256: sha256(Buffer.from('AAAA')) }));
    await refuses(runOp({ stage: 'import', repo: integrator, from: FROM, jobId: 'jr-abuse-missing' }, CTX, { execFile: spy.exec }));
    await refuses(runOp({ stage: 'probe', repo: mirror }));
    await refuses(runOp({ stage: 'run', repo: integrator }));
    assert.deepStrictEqual(tree(dataDir), dataTree, 'the data dir is untouched by every refusal above');
    assert.deepStrictEqual(tree(root), outside, 'and nothing was created beside it either');
    assert.deepStrictEqual(spy.importCalls(), [], 'no refusal reached the import');
  });

  test('a foreign `subdir` key in the args is ignored — the inbox path is derived, never supplied', async () => {
    const bytes = Buffer.from('derived');
    const id = uploadId('subdir-forgery');
    await runOp({ stage: 'chunk', repo: integrator, from: FROM, jobId: 'jr-subdir', file: 'bundle', uploadId: id, offset: 0, data: bytes.toString('base64'), chunkSha256: sha256(bytes), subdir: '../../../tmp/evil' });
    const committed = await runOp({ stage: 'commit', repo: integrator, from: FROM, jobId: 'jr-subdir', file: 'bundle', uploadId: id, size: bytes.length, sha256: sha256(bytes), subdir: '/etc' });
    assert.equal(committed.path, path.join(inboxDir(FROM, 'jr-subdir'), 'bundle'));
  });
});

// the priority stamp on a forward packet, and its reader on the integrator
// `forwardPriorityMeta` and `priorityFromMeta`
// (lib/landing/submit.js) are the ONE round trip: the mirror stamps `meta.priority` /
// `meta.priorityReason`; the integrator normalizes them back through `resolveOwnJob`. The CLI halves —
// that the level really reaches the integrator job over a real transport — are
// tests-integration/landing-forward.test.js (ssh carrier) and landing-forward-local.test.js (local).

describe('the priority stamp and its reader', () => {
  test('forwardPriorityMeta: {} for normal, {priority, priorityReason} for high/urgent', () => {
    const w = world.mkWorld();
    const root = state.landingDir(w.repo);
    const at = '2026-12-06T00:00:00.000Z';
    queue.enqueue(root, { contract: 1, id: 'prio-normal', state: 'queued', priority: 'normal', priorityHistory: [], timestamps: { queued: at } });
    queue.enqueue(root, { contract: 1, id: 'prio-high', state: 'queued', priority: 'high', priorityHistory: [{ from: 'normal', to: 'high', reason: 'why', via: 'submit', at, by: null }], timestamps: { queued: at } });
    queue.enqueue(root, { contract: 1, id: 'prio-plain', state: 'queued', priority: undefined, timestamps: { queued: at } });
    assert.deepStrictEqual(submit.forwardPriorityMeta(root, 'prio-normal'), {}, 'a normal job stamps nothing');
    assert.deepStrictEqual(submit.forwardPriorityMeta(root, 'prio-high'), { priority: 'high', priorityReason: 'why' });
    assert.deepStrictEqual(submit.forwardPriorityMeta(root, 'prio-plain'), {}, 'a job with no priority is normal');
    assert.deepStrictEqual(submit.forwardPriorityMeta(root, 'missing-job'), {}, 'an unknown job stamps nothing');
  });

  test('priorityFromMeta: absent/unknown levels are normal, never an inflation', () => {
    assert.deepStrictEqual(submit.priorityFromMeta({}), { level: 'normal', reason: null });
    assert.deepStrictEqual(submit.priorityFromMeta(undefined), { level: 'normal', reason: null }, 'an older packet with no fields is a plain normal forward');
    assert.deepStrictEqual(submit.priorityFromMeta({ priority: 'bogus', priorityReason: 'x' }), { level: 'normal', reason: null }, 'an unknown level never inflates');
    assert.deepStrictEqual(submit.priorityFromMeta({ priority: 'high', priorityReason: 'why' }), { level: 'high', reason: 'why' });
    assert.deepStrictEqual(submit.priorityFromMeta({ priority: 'urgent' }), { level: 'urgent', reason: null }, 'a missing reason is null, never a refusal');
    assert.deepStrictEqual(submit.priorityFromMeta({ priority: 'high', priorityReason: 42 }), { level: 'high', reason: null }, 'a non-string reason is dropped');
  });
});
