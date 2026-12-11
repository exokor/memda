'use strict';

// Remote-shard bundle-cut cases: the integrator-side transport
// (tools/remote-shard/hub-transport.js) must cut a NON-EMPTY incremental bundle when the picked
// member's `machine.state` repo.main already equals the commit under test, and must fall back to
// no `--not` at all for a root commit. Before the fix, `<commit> --not <base>` with base == commit
// was an empty bundle that `git bundle create` refused (exit 128, "Refusing to create empty
// bundle"). It also covers `pickMember`'s usable-members log line.
//
// These cases lived in tests/remote-shard-transport.test.js until that file hit the 1500-line cap
// (lint/file-size.config.json); they were moved here whole. The fake hub and the temp git repos are
// the same shapes the transport suite uses -- a local http server on port 0 (NEVER 3456/3457) and
// real `git bundle create` / `git fetch`, so the bundle flow is exercised for real.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createHubTransport, AVAILABILITY_TTL_MS } = require('../tools/remote-shard/hub-transport.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const { projectBinDirName } = require('../packages/shared/repo-root.js');

// The fixture lays out a repo shaped like THIS checkout, so every directory name comes from the tree's
// own resolvers — never a spelled literal (the OSS export moves packages/ctm/ -> packages/ctm/,
// packages/agent/ -> packages/agent/ and renames tools/ -> tools/; tools/layout-literal-lint.js).
const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;                                   // the ctm project directory
const CTM_BIN_DIR = projectBinDirName(path.join(REPO_ROOT, CTM_DIR));         // the ctm project's script dir
const ctmTestFile = (name) => `${CTM_DIR}/tests/${name}`;

// The caller session the fake hub MIRRORS (its mirrored-session roster); a call naming a session outside this set
// is refused exactly as the real hub refuses one it does not mirror (lib/hub-bridge.js).
const CALLER_SESSION = 'session-mirrored-on-machine';

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * A throwaway repo shaped like the tools checkout: a `base` branch, then a commit on `main`. The
 * runner and both lockfiles the transport binds to exist, so computeBinding never fails on the
 * fixture itself.
 */
function makeOriginRepo(root) {
  fs.mkdirSync(path.join(root, CTM_DIR, CTM_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(root, CTM_DIR, 'tests'), { recursive: true });
  git(['init', '-q', '-b', 'main'], root);
  git(['config', 'user.email', 't@example.invalid'], root);
  git(['config', 'user.name', 't'], root);
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{"name":"root","lockfileVersion":3}\n');
  fs.writeFileSync(path.join(root, CTM_DIR, 'package-lock.json'), '{"name":"ctm","lockfileVersion":3}\n');
  fs.writeFileSync(path.join(root, CTM_DIR, CTM_BIN_DIR, 'run-test-suite.js'), '// runner stub\n');
  fs.writeFileSync(path.join(root, CTM_DIR, 'tests', 'a.test.js'), '// base\n');
  git(['add', '-A'], root);
  git(['commit', '-qm', 'base'], root);
  git(['branch', 'base'], root);
  const base = git(['rev-parse', 'HEAD'], root);
  fs.writeFileSync(path.join(root, CTM_DIR, 'tests', 'b.test.js'), '// new\n');
  git(['add', '-A'], root);
  git(['commit', '-qm', 'second'], root);
  return {
    base,
    commit: git(['rev-parse', 'HEAD'], root),
    tree: git(['rev-parse', 'HEAD^{tree}'], root),
    short: git(['rev-parse', '--short=10', 'HEAD'], root),
  };
}

/** A second repo that has the BASE commit (and its ancestors) but not the shard's committed objects. */
function makeMemberRepo(root, originRoot) {
  git(['init', '-q', '-b', 'main'], root);
  git(['config', 'user.email', 't@example.invalid'], root);
  git(['config', 'user.name', 't'], root);
  git(['fetch', '-q', originRoot, 'base'], root);
  return root;
}

// ── the fake hub ────────────────────────────────────────────────────────────────────────────────

/**
 * `config`: `{ members: {name: {main, root}}, jobId }`. Answers /api/hub-bridge/call for the two ops
 * these cases exercise (`machine.state`, `job.start`) and /api/hub-bridge/put for the landed files.
 */
function makeCallHandler(config = {}) {
  const jobs = config.jobs || new Map();
  const defaultStatus = config.status || { state: 'exited', heartbeatAt: 1 };
  return async (body) => {
    const { op, args = {}, machine } = body;
    if (typeof config.onCall === 'function') {
      const custom = await config.onCall(body);
      if (custom) return custom;
    }
    if (op === 'machine.state') {
      const entry = (config.members && config.members[machine]) || {};
      return {
        ok: true,
        result: {
          instanceId: machine,
          displayName: machine,
          repo: { main: entry.main === undefined ? '' : entry.main, root: entry.root === undefined ? '' : entry.root },
          errors: {},
        },
      };
    }
    if (op === 'job.start') {
      const jobId = config.jobId || 'job-1';
      jobs.set(jobId, { log: config.log || '', status: defaultStatus });
      return { ok: true, result: { jobId } };
    }
    return { ok: false, error: { code: 'unknown_op', message: `unknown op ${op}` } };
  };
}

/**
 * Start the fake hub on port 0. Returns `{url, calls, puts, close()}`. `mirroredSessions` is the
 * roster; a call naming a session outside it is refused the same way the real hub refuses one it does
 * not mirror (`lib/hub-bridge.js`) — HTTP 200, refusal as DATA.
 */
async function startFakeHub({ inbox, callHandler, putOk = true, mirroredSessions = [CALLER_SESSION] }) {
  const calls = [];
  const puts = [];
  const mirrored = new Set(mirroredSessions.map((id) => String(id)));
  const notMirrored = (body) => (!mirrored.has(String(body.callerSessionId == null ? '' : body.callerSessionId))
    ? { ok: false, error: { code: 'caller_session_not_on_machine', message: `session ${body.callerSessionId || '(none)'} is not mirrored from machine ${body.machine || '(unknown)'}` } }
    : null);
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('error', () => { /* expected: an aborted request socket */ });
    res.on('error', () => { /* expected: a client that hung up */ });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
      const reply = (payload, status = 200) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      try {
        if (req.url === '/api/hub-bridge/call') {
          calls.push({ op: body.op, machine: body.machine, args: body.args, callerSessionId: body.callerSessionId });
          const refused = notMirrored(body);
          if (refused) return reply(refused);
          return reply(await callHandler(body));
        }
        if (req.url === '/api/hub-bridge/put') {
          const refused = notMirrored(body);
          if (refused) return reply(refused);
          if (!putOk) return reply({ ok: false, error: { code: 'put_refused', message: 'put is not allowed' } });
          const name = path.basename(String(body.name || 'file'));
          const landed = path.join(inbox, name);
          fs.copyFileSync(String(body.sourcePath), landed);
          puts.push({ sourcePath: body.sourcePath, name, landed, machine: body.machine });
          return reply({ ok: true, result: { path: landed, bytes: fs.statSync(landed).size, sha256: 'x', machine: body.machine, chunks: 1 } });
        }
        return reply({ ok: false, error: { code: 'not_found', message: `no route ${req.url}` } }, 404);
      } catch (error) {
        return reply({ ok: false, error: { code: 'hub_error', message: String((error && error.message) || error) } }, 500);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    puts,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ── hub-transport: pickMember's usable-members line ──────────────────────────────────────────────

test('pickMember names every usable member and the one it picked (unlisted shape)', async (t) => {
  const root = tmpDir('rs-usable-');
  const inbox = tmpDir('rs-usable-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({
      members: {
        'member-a': { main: origin.base, root }, // the base commit, an ancestor of `commit`
        'member-b': { main: origin.short, root }, // the commit itself, its own ancestor
        'member-c': { main: 'f'.repeat(40), root }, // unknown here -> not usable
      },
    }),
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const lines = [];
  const transport = createHubTransport({
    members: ['member-a', 'member-b', 'member-c'], repoRoot: root, commit: origin.commit, project: 'ctm',
    baseUrl: hub.url, callerSessionId: CALLER_SESSION, log: (m) => lines.push(m),
    availabilityCachePath: path.join(root, 'availability.json'),
  });
  assert.equal(await transport.pickMember({ timeoutMs: 500 }), 'member-a');
  assert.ok(
    lines.includes('usable members: member-a, member-b (picked member-a)'),
    `the usable-members line names both and the pick: ${lines.join(' | ')}`,
  );

  // Failure path of the added call: with NO usable member the line is not emitted (only the skip
  // lines are), so the diagnostic never claims a pick that did not happen.
  const noneLines = [];
  const none = createHubTransport({
    members: ['member-c'], repoRoot: root, commit: origin.commit, project: 'ctm',
    baseUrl: hub.url, callerSessionId: CALLER_SESSION, log: (m) => noneLines.push(m),
    availabilityCachePath: path.join(root, 'availability-none.json'),
  });
  assert.equal(await none.pickMember({ timeoutMs: 500 }), null);
  assert.ok(!noneLines.some((m) => m.startsWith('usable members:')), `no usable-members line: ${noneLines.join(' | ')}`);
});

// ── hub-transport: start cuts a non-empty bundle when base == commit ─────────────────────────────

test('start cuts a non-empty bundle when the member main IS the commit under test (base == commit)', async (t) => {
  const root = tmpDir('rs-start-eq-');
  const inbox = tmpDir('rs-start-eq-inbox-');
  const member = tmpDir('rs-start-eq-member-');
  const origin = makeOriginRepo(root);
  // The member is ALREADY at the commit under test, so `<commit> --not <base>` was an EMPTY bundle
  // and `git bundle create` refused it (exit 128). The base rides in as `machine.state`'s repo.main,
  // which is the ABBREVIATED sha -- a literal `base === commit` comparison would miss that, so the
  // fix resolves both to full shas. Cover the abbreviated `repo.main` AND a full one.
  makeMemberRepo(member, root);
  git(['fetch', '-q', root, 'main'], member);

  t.after(() => { [root, inbox, member].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  for (const base of [origin.short, origin.commit]) {
    const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: base, root } } }) });
    try {
      const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
      assert.equal(await transport.pickMember({ timeoutMs: 500 }), 'member-a', `picked for base ${base}`);
      const { jobId } = await transport.start({ member: 'member-a', files: [ctmTestFile('b.test.js')], expected: { tree: origin.tree }, deadlineMs: 1000 });
      assert.equal(jobId, 'job-1');

      const bundlePut = hub.puts.find((p) => p.name.endsWith('.bundle'));
      assert.ok(bundlePut, `bundle put for base ${base}`);
      assert.ok(fs.statSync(bundlePut.landed).size > 0, `base==commit bundle is NON-empty for base ${base}`);
      const [sha, bundleRef] = git(['bundle', 'list-heads', bundlePut.landed], root).split('\n')[0].split(/\s+/);
      assert.equal(sha, origin.commit, 'the bundle names the commit under test');
      assert.match(bundleRef, /^refs\/remote-shard\/[0-9a-f]{16}$/);
      // The member (whose main IS the commit) still fetches it: the bundle excluded `commit^`, which
      // the member already carries, so no prerequisite is missing.
      git(['fetch', '-q', bundlePut.landed, `+${bundleRef}:refs/remote-shard/run`], member);
      assert.equal(git(['rev-parse', 'refs/remote-shard/run'], member), origin.commit);
    } finally {
      await hub.close();
    }
  }
});

test('start cuts a bundle with no --not when the commit under test is a root commit (unlisted shape)', async (t) => {
  const root = tmpDir('rs-start-root-');
  const inbox = tmpDir('rs-start-root-inbox-');
  fs.mkdirSync(path.join(root, CTM_DIR, 'tests'), { recursive: true });
  git(['init', '-q', '-b', 'main'], root);
  git(['config', 'user.email', 't@example.invalid'], root);
  git(['config', 'user.name', 't'], root);
  fs.writeFileSync(path.join(root, 'a.txt'), 'root\n');
  git(['add', '-A'], root);
  git(['commit', '-qm', 'root'], root);
  const commit = git(['rev-parse', 'HEAD'], root);
  assert.equal(git(['rev-list', '--count', 'HEAD'], root), '1', 'fixture is a single root commit');

  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: commit, root } } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  assert.equal(await transport.pickMember({ timeoutMs: 500 }), 'member-a');
  const expected = { tree: git(['rev-parse', 'HEAD^{tree}'], root) };
  const { jobId } = await transport.start({ member: 'member-a', files: [], expected, deadlineMs: 1000 });
  assert.equal(jobId, 'job-1');

  const bundlePut = hub.puts.find((p) => p.name.endsWith('.bundle'));
  assert.ok(bundlePut && fs.statSync(bundlePut.landed).size > 0, 'the root-commit bundle is non-empty');
  const sha = git(['bundle', 'list-heads', bundlePut.landed], root).split('\n')[0].split(/\s+/)[0];
  assert.equal(sha, commit);
});

// ── hub-transport: the availability cache records a COMPLETED determination only ──────────────────
//
// A transient discovery timeout or a faulting `machine.state` probe is "we do not know", never "there
// is no member": caching the empty list off a fault latches every run to all-local for the whole TTL.
// (These cases moved here from tests/remote-shard-transport.test.js for the file-size cap.)

test('a discovery timeout never caches the empty pool (asks again next pick)', async () => {
  // A plain temp root: a FAILED discovery returns before any git call, so no real repo is needed.
  const root = tmpDir('rs-discovery-fail-');
  const cache = path.join(root, 'availability.json');
  let fetches = 0;
  // The exact abort the hub-bridge status probe raises at its deadline (`This operation was aborted`).
  const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  const transport = createHubTransport({
    members: [], discover: true, repoRoot: root, commit: 'a'.repeat(40), project: 'ctm',
    availabilityCachePath: cache, env: {},
    fetch: async () => { fetches += 1; throw aborted(); },
  });
  try {
    assert.equal(await transport.pickMember({ timeoutMs: 50 }), null, 'a failed discovery picks nothing');
    assert.equal(fs.existsSync(cache), false, 'the cache file is NOT written on a failed discovery');
    assert.equal(transport.cachedAvailable(), true, 'the next run asks again instead of latching');
    assert.equal(await transport.pickMember({ timeoutMs: 50 }), null, 'a second pick probes again');
    assert.equal(fetches, 2, 'discovery ran once per pick, not once per TTL');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a discovery that COMPLETES with zero members IS cached as an empty pool', async () => {
  const root = tmpDir('rs-discovery-empty-');
  const cache = path.join(root, 'availability.json');
  const status = { self: { name: 'me' }, members: [], relayMembers: [], reach: { members: [] } };
  const transport = createHubTransport({
    members: [], discover: true, repoRoot: root, commit: 'a'.repeat(40), project: 'ctm',
    availabilityCachePath: cache, env: {},
    fetch: async () => ({ text: async () => JSON.stringify(status) }),
  });
  try {
    assert.equal(await transport.pickMember({ timeoutMs: 50 }), null, 'a completed empty status picks nothing');
    const doc = JSON.parse(fs.readFileSync(cache, 'utf8'));
    assert.deepEqual(doc.usable, [], 'a completed empty answer is cached as empty');
    assert.equal(typeof doc.at, 'number', 'the record carries a timestamp');
    assert.equal(transport.cachedAvailable(), false, 'the fresh empty cache short-circuits the next run');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a faulting machine.state probe never caches the empty pool', async () => {
  // Discovery completes with one member (served from the fake status body); its machine.state call
  // then aborts, so the probe never completes and the empty result must not be cached.
  const root = tmpDir('rs-probe-fail-');
  const cache = path.join(root, 'availability.json');
  const status = { self: { name: 'me' }, members: [{ name: 'member-a' }], relayMembers: [], reach: { members: [] } };
  const lines = [];
  const transport = createHubTransport({
    members: [], discover: true, repoRoot: root, commit: 'a'.repeat(40), project: 'ctm',
    baseUrl: 'http://127.0.0.1:1', callerSessionId: CALLER_SESSION, availabilityCachePath: cache, log: (line) => lines.push(line),
    fetch: async (url) => {
      if (String(url).includes('/api/hub-bridge/status')) return { text: async () => JSON.stringify(status) };
      throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    },
  });
  try {
    assert.equal(await transport.pickMember({ timeoutMs: 300 }), null, 'a faulting probe picks nothing');
    assert.match(lines.join(' | '), /machine\.state failed on member-a/, 'the probe fault is named');
    assert.equal(fs.existsSync(cache), false, 'a faulting probe leaves the cache unwritten');
    assert.equal(transport.cachedAvailable(), true, 'the next run probes again');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('members that COMPLETE and are skipped are cached as an empty pool (completed answer)', async (t) => {
  const root = tmpDir('rs-skip-cache-');
  const inbox = tmpDir('rs-skip-cache-inbox-');
  const origin = makeOriginRepo(root);
  // A commit on a SIDE branch is a real commit here but not an ancestor of `commit`: the probe
  // completes, the member is skipped, and the empty result is still a completed answer.
  git(['checkout', '-q', '-b', 'side', 'base'], root);
  fs.writeFileSync(path.join(root, CTM_DIR, 'tests', 'side.test.js'), '// side\n');
  git(['add', '-A'], root);
  git(['commit', '-qm', 'side'], root);
  const side = git(['rev-parse', 'HEAD'], root);
  git(['checkout', '-q', 'main'], root);

  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: side, root } } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const cache = path.join(root, 'availability.json');
  const transport = createHubTransport({
    members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm',
    baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: cache,
  });
  assert.equal(await transport.pickMember({ timeoutMs: 500 }), null, 'the non-ancestor member is skipped');
  const doc = JSON.parse(fs.readFileSync(cache, 'utf8'));
  assert.deepEqual(doc.usable, [], 'the completed skip is cached as empty');
  assert.equal(transport.cachedAvailable(), false, 'the run latched as before');
});

test('a stale empty cache is not refreshed when discovery fails (its `at` stays)', async () => {
  const root = tmpDir('rs-stale-fail-');
  const cache = path.join(root, 'availability.json');
  const staleAt = Date.now() - AVAILABILITY_TTL_MS - 1000;
  fs.writeFileSync(cache, JSON.stringify({ at: staleAt, usable: [] }));
  const transport = createHubTransport({
    members: [], discover: true, repoRoot: root, commit: 'a'.repeat(40), project: 'ctm',
    availabilityCachePath: cache, env: {},
    fetch: async () => { throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }); },
  });
  try {
    assert.equal(transport.cachedAvailable(), true, 'a stale empty cache probes');
    assert.equal(await transport.pickMember({ timeoutMs: 50 }), null, 'the failed discovery picks nothing');
    const doc = JSON.parse(fs.readFileSync(cache, 'utf8'));
    assert.equal(doc.at, staleAt, 'the failed discovery left the cache record untouched');
    assert.deepEqual(doc.usable, [], 'it is still the old empty record');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
