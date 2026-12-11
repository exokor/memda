'use strict';

// The integrator-side transport (tools/remote-shard/hub-transport.js) and the
// member runner (tools/remote-shard/member-run.js), driven against a FAKE hub.
//
// The fake hub is a local http server on port 0 (NEVER 3456/3457) that plays this machine's CTM: it
// answers /api/hub-bridge/call (machine.state / job.start / job.status / job.read / job.cancel) and
// /api/hub-bridge/put. The member itself is a TEMP GIT REPO, so the bundle flow is exercised for
// real (`git bundle create` -> `git fetch` in a second clone of the base).
//
// The end-to-end case that would need `npm ci` is deliberately NOT here (member-run.js's dependency
// provisioning is covered with an injected no-op provisioner instead).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  RECEIPT_MARKER,
  AVAILABILITY_TTL_MS,
  BUNDLE_PREREQ_EXIT,
  MEMBER_RUNNER_REL,
  createHubTransport,
  membersFromStatus,
  bootstrapScript,
  parseReceiptTail,
  lastNonEmptyLine,
  jobExitCode,
  shardRunner,
  resolveCallerSessionId,
} = require('../tools/remote-shard/hub-transport.js');
const { runShardWithRemote, parseMembers, treeForCommit, remoteShardEnabled } = require('../tools/remote-shard/index.js');
const { computeBinding, buildReceipt } = require('../tools/remote-shard/receipt.js');
const { splitForRemote } = require('../tools/remote-shard/dispatch.js');
const memberRun = require('../tools/remote-shard/member-run.js');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout.js');
const { binDirName, projectBinDirName } = require('../packages/shared/repo-root.js');

// The fixture lays out a repo shaped like THIS checkout, so every directory name comes from the tree's
// own resolvers — never a spelled literal (the OSS export moves packages/ctm/ -> packages/ctm/,
// packages/agent/ -> packages/agent/ and renames tools/ -> tools/; tools/layout-literal-lint.js).
const REPO_ROOT = path.resolve(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;                                   // the ctm project directory
const AGENT_PROJECT = NAME_TO_PROJECT.get('@memda/agent');                    // the agent project id
const AGENT_DIR = projectDirs(REPO_ROOT)[AGENT_PROJECT];                      // the agent project directory
const CTM_BIN_DIR = projectBinDirName(path.join(REPO_ROOT, CTM_DIR));         // the ctm project's script dir
const REPO_BIN_DIR = binDirName(__dirname);                                   // this repo's script dir
// A REPO-ROOT-relative ctm test file. The real shard path's manifest is PROJECT-relative
// (packages/ctm/bin/lib/changed-shards.js#runChangedLane normalises through
// loadCache.relativeFile(ROOT, ...) with ROOT = the project dir); this spelling is the older form
// member-run.js still accepts, so the fixtures stay valid under either.
const ctmTestFile = (name) => `${CTM_DIR}/tests/${name}`;

// The caller session the fake hub MIRRORS (its mirrored-session roster). A hub-bridge call naming a session outside
// this set is refused exactly as the real hub refuses one it does not mirror (lib/hub-bridge.js
// `caller_session_not_on_machine`), which is what makes a synthetic default detectable.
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
 * `config`: `{ members: {name: {main, root}}, delayMs, delayFor(name), jobs: Map, log, status, onCall }`.
 * `onCall(body)` may return a full `{ok,...}` reply to short-circuit.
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
      const delay = typeof config.delayFor === 'function' ? config.delayFor(machine) : (config.delayMs || 0);
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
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
    if (op === 'job.status') {
      const job = jobs.get(args.jobId) || { log: config.log || '', status: defaultStatus };
      const log = job.log;
      return {
        ok: true,
        result: {
          jobId: args.jobId,
          state: job.status.state,
          rc: job.status.rc === undefined ? 0 : job.status.rc,
          signal: null,
          timedOut: false,
          heartbeatAt: job.status.heartbeatAt === undefined ? null : job.status.heartbeatAt,
          endedAt: null,
          logBytes: Buffer.byteLength(log, 'utf8'),
        },
      };
    }
    if (op === 'job.read') {
      const job = jobs.get(args.jobId) || { log: config.log || '' };
      const buf = Buffer.from(job.log, 'utf8');
      const offset = Number.isInteger(args.offset) ? args.offset : 0;
      const limit = Number.isInteger(args.limit) ? args.limit : 262144;
      const slice = buf.subarray(offset, offset + limit);
      return { ok: true, result: { jobId: args.jobId, data: slice.toString('utf8'), bytes: slice.length, next: offset + slice.length, size: buf.length, offset, state: 'exited' } };
    }
    if (op === 'job.cancel') return { ok: true, result: { ok: true, state: 'exited' } };
    return { ok: false, error: { code: 'unknown_op', message: `unknown op ${op}` } };
  };
}

/**
 * Start the fake hub on port 0. Returns `{url, calls, puts, close()}`.
 * `statusBody` is what `GET /api/hub-bridge/status` answers (a raw CTM status body, not an
 * `{ok,result}` envelope — that is the shape the route serves); it defaults to an empty pool.
 *
 * `mirroredSessions` is the roster: the caller sessions this hub mirrors from the target machine.
 * A `/api/hub-bridge/call` or `/api/hub-bridge/put` whose `callerSessionId` is not in it is refused
 * with the same `{ok:false, error:{code:'caller_session_not_on_machine', message}}` envelope the real
 * hub returns (`lib/hub-bridge.js`) — HTTP 200, refusal as DATA. It defaults to `[CALLER_SESSION]`.
 */
async function startFakeHub({ inbox, callHandler, putOk = true, statusBody, mirroredSessions = [CALLER_SESSION] }) {
  const calls = [];
  const puts = [];
  const mirrored = new Set(mirroredSessions.map((id) => String(id)));
 // The real hub's not-mirrored refusal, byte for byte (`session X is not mirrored from machine Y`).
  const notMirrored = (body) => (!mirrored.has(String(body.callerSessionId == null ? '' : body.callerSessionId))
    ? { ok: false, error: { code: 'caller_session_not_on_machine', message: `session ${body.callerSessionId || '(none)'} is not mirrored from machine ${body.machine || '(unknown)'}` } }
    : null);
  const state = { aborted: 0 };
  const abortWaiters = [];
  const markAborted = () => {
    state.aborted += 1;
    while (abortWaiters.length) abortWaiters.shift()();
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    let replied = false;
    req.on('data', (chunk) => { raw += chunk; });
    req.on('error', () => { /* expected: an aborted request socket */ });
    res.on('error', () => { /* expected: a client that hung up */ });
 // A client that aborts at its own deadline destroys the socket before we reply; counting those
 // closes (event-driven, never a wall-clock assertion) is the structural proof the probe was
 // bounded. `res`'s 'close' is the event Node emits for an aborted fetch ('aborted' on `req` is
 // no longer emitted).
    res.on('close', () => { if (!replied) markAborted(); });
    req.on('end', async () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
      const reply = (payload, status = 200) => {
        replied = true;
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      try {
        if (req.url.startsWith('/api/hub-bridge/status')) {
          return reply(statusBody === undefined ? { role: 'none', hubs: [], members: [], relayMembers: [] } : statusBody);
        }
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
    get aborted() { return state.aborted; },
 // Resolves once at least one request socket was closed before a reply (an aborted probe). This
 // wait is event-driven, so a probe that was NOT bounded would hang the test rather than pass it.
    waitForAbort: () => (state.aborted >= 1 ? Promise.resolve() : new Promise((resolve) => abortWaiters.push(resolve))),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ── hub-transport: createHubTransport ───────────────────────────────────────────────────────────

test('createHubTransport returns null for an empty member list', () => {
  assert.equal(createHubTransport({ members: [], repoRoot: '/x', commit: 'a'.repeat(40), project: 'ctm' }), null);
  assert.equal(createHubTransport({ members: ['', '  '], repoRoot: '/x', commit: 'a'.repeat(40), project: 'ctm' }), null);
});

test('createHubTransport refuses incomplete options with a named code (unlisted shape)', () => {
  const base = { members: ['member-a'], repoRoot: '/x', commit: 'a'.repeat(40), project: 'ctm' };
  assert.throws(() => createHubTransport({ ...base, repoRoot: '' }), (err) => err.code === 'bad_transport_options');
  assert.throws(() => createHubTransport({ ...base, commit: '' }), (err) => err.code === 'bad_transport_options');
  assert.throws(() => createHubTransport({ ...base, project: 'nope' }), (err) => err.code === 'unknown_project');
});

test('cachedAvailable is sync and true exactly when there are members', () => {
  const root = tmpDir('rs-cached-');
  const origin = makeOriginRepo(root);
  const transport = createHubTransport({
    members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm',
    availabilityCachePath: path.join(root, 'availability.json'),
    fetch: () => { throw new Error('no I/O expected'); },
  });
  assert.equal(transport.cachedAvailable(), true);
  fs.rmSync(root, { recursive: true, force: true });
});

// ── hub-transport: pickMember ───────────────────────────────────────────────────────────────────

test('pickMember picks a member whose main is an ancestor and skips one whose main is unknown', async (t) => {
  const root = tmpDir('rs-pick-');
  const inbox = tmpDir('rs-pick-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({
      members: {
        'member-a': { main: 'f'.repeat(40), root }, // unknown here
        'member-b': { main: origin.base, root }, // the base commit, a strict ancestor of `commit`
      },
    }),
  });
  t.after(() => { hub.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(inbox, { recursive: true, force: true }); });

  const transport = createHubTransport({ members: ['member-a', 'member-b'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  const picked = await transport.pickMember({ timeoutMs: 500 });
  assert.equal(picked, 'member-b');
 // `member-a` was probed and skipped, not thrown on.
  const probed = hub.calls.filter((c) => c.op === 'machine.state').map((c) => c.machine);
  assert.ok(probed.includes('member-a') && probed.includes('member-b'), `both members probed: ${probed.join(',')}`);
});

test('pickMember resolves a short-sha main and accepts a commit that is its own ancestor (unlisted shape)', async (t) => {
  const root = tmpDir('rs-pick-short-');
  const inbox = tmpDir('rs-pick-short-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: origin.short, root } } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  assert.equal(await transport.pickMember({ timeoutMs: 500 }), 'member-a');
});

test('pickMember returns null when no member main resolves locally or is an ancestor', async (t) => {
  const root = tmpDir('rs-pick-null-');
  const inbox = tmpDir('rs-pick-null-inbox-');
  const origin = makeOriginRepo(root);
 // A commit on a SIDE branch is a real commit here, but not an ancestor of `commit`.
  git(['checkout', '-q', '-b', 'side', 'base'], root);
  fs.writeFileSync(path.join(root, CTM_DIR, 'tests', 'side.test.js'), '// side\n');
  git(['add', '-A'], root);
  git(['commit', '-qm', 'side'], root);
  const side = git(['rev-parse', 'HEAD'], root);
  git(['checkout', '-q', 'main'], root);

  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({ members: { 'member-a': { main: side, root }, 'member-b': { main: 'e'.repeat(40), root } } }),
  });
  t.after(() => { hub.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(inbox, { recursive: true, force: true }); });

  const transport = createHubTransport({ members: ['member-a', 'member-b'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  assert.equal(await transport.pickMember({ timeoutMs: 500 }), null);
});

test('pickMember returns null on timeout (a silent member is skipped, never thrown on)', async (t) => {
  const root = tmpDir('rs-pick-timeout-');
  const inbox = tmpDir('rs-pick-timeout-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({ members: { 'member-a': { main: origin.short, root } }, delayMs: 400 }),
  });
  t.after(() => { hub.close(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(inbox, { recursive: true, force: true }); });

  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  const picked = await transport.pickMember({ timeoutMs: 60 });
 // The member never answers inside the probe budget, so the probe is abandoned: the member's main IS
 // an ancestor, so a probe that were not bounded would have picked it. `waitForAbort` is
 // event-driven (the server saw the socket closed before any reply), never a wall-clock assertion.
  assert.equal(picked, null);
  await hub.waitForAbort();
  assert.ok(hub.aborted >= 1, 'the probe was aborted at its deadline');
});

// ── hub-transport: start ships a fetchable incremental bundle ────────────────────────────────────

test('start ships a bundle git fetch accepts into a clone that has only the base', async (t) => {
  const root = tmpDir('rs-start-');
  const inbox = tmpDir('rs-start-inbox-');
  const member = tmpDir('rs-start-member-');
  const origin = makeOriginRepo(root);
  makeMemberRepo(member, root);
 // The member clone has the base but NOT the shard commit's objects, so the bundle is what supplies
 // them (this is the "incremental" tooth).
  assert.throws(() => git(['cat-file', '-e', `${origin.commit}^{tree}`], member), /./);

  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: origin.base, root } } }) });
  t.after(() => { hub.close(); [root, inbox, member].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  assert.equal(await transport.pickMember({ timeoutMs: 500 }), 'member-a');
  const expected = { tree: origin.tree };
  const { jobId } = await transport.start({ member: 'member-a', files: [ctmTestFile('b.test.js')], expected, deadlineMs: 1000 });
  assert.equal(jobId, 'job-1');

  const bundlePut = hub.puts.find((p) => p.name.endsWith('.bundle'));
  const manifestPut = hub.puts.find((p) => p.name.endsWith('.json'));
  assert.ok(bundlePut && manifestPut, 'both the bundle and the manifest were put');

 // The manifest names the requested files and the expected binding.
  const manifest = JSON.parse(fs.readFileSync(manifestPut.landed, 'utf8'));
  assert.deepEqual(manifest.files, [ctmTestFile('b.test.js')]);
  assert.deepEqual(manifest.expected, expected);

 // The bundle is fetchable and carries the shard commit's tree.
  const refLine = git(['bundle', 'list-heads', bundlePut.landed], root).split('\n')[0];
  const bundleRef = refLine.split(/\s+/)[1];
  assert.match(bundleRef, /^refs\/remote-shard\/[0-9a-f]{16}$/);
  git(['fetch', '-q', bundlePut.landed, `+${bundleRef}:refs/remote-shard/run`], member);
  assert.equal(git(['rev-parse', 'refs/remote-shard/run'], member), origin.commit);
  const files = git(['ls-tree', '-r', '--name-only', 'refs/remote-shard/run'], member).split('\n');
  assert.ok(files.includes(ctmTestFile('b.test.js')), `tree carries the new file: ${files.join(', ')}`);

 // Local temp files are cleaned up.
  assert.equal(fs.existsSync(bundlePut.sourcePath), false, 'the local bundle is removed');
  assert.equal(fs.existsSync(manifestPut.sourcePath), false, 'the local manifest is removed');
});

test('start fails when the hub starts a job without a jobId (unlisted shape)', async (t) => {
  const root = tmpDir('rs-nojobid-');
  const inbox = tmpDir('rs-nojobid-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: async (body) => {
      if (body.op === 'machine.state') return { ok: true, result: { instanceId: 'm', repo: { main: origin.base, root } } };
      if (body.op === 'job.start') return { ok: true, result: {} };
      return { ok: false, error: { code: 'unknown_op', message: body.op } };
    },
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  await transport.pickMember({ timeoutMs: 500 });
  await assert.rejects(
    transport.start({ member: 'member-a', files: [], expected: { tree: origin.tree }, deadlineMs: 1000 }),
    (err) => err.code === 'job_start_failed',
  );
});

test('a put refusal becomes a thrown error with the hub code (unlisted shape)', async (t) => {
  const root = tmpDir('rs-putrefuse-');
  const inbox = tmpDir('rs-putrefuse-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({ inbox, putOk: false, callHandler: makeCallHandler({ members: { 'member-a': { main: origin.base, root } } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  await transport.pickMember({ timeoutMs: 500 });
  await assert.rejects(
    transport.start({ member: 'member-a', files: ['a'], expected: { tree: origin.tree }, deadlineMs: 1000 }),
    (err) => err.code === 'put_refused',
  );
});

test('start refuses a member that was never picked', async (t) => {
  const root = tmpDir('rs-start-unpicked-');
  const inbox = tmpDir('rs-start-unpicked-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: origin.short, root } } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  await assert.rejects(transport.start({ member: 'member-a', files: [], expected: { tree: origin.tree }, deadlineMs: 1000 }), (err) => err.code === 'member_unknown');
});

// ── hub-transport: fetchReceipt ─────────────────────────────────────────────────────────────────

test('fetchReceipt parses the LAST marker line in the log tail', async (t) => {
  const root = tmpDir('rs-receipt-');
  const inbox = tmpDir('rs-receipt-inbox-');
  const origin = makeOriginRepo(root);
  const first = JSON.stringify({ v: 1, tree: 'a'.repeat(40) });
  const last = JSON.stringify({ v: 1, tree: origin.tree, files: [{ file: 'x', verdict: 'pass' }] });
  const log = `noise\n${RECEIPT_MARKER}${first}\nmore noise\n${RECEIPT_MARKER}${last}\n`;
  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: {}, log }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  const receipt = await transport.fetchReceipt({ member: 'member-a', jobId: 'job-1' });
  assert.deepEqual(receipt, JSON.parse(last));
});

test('fetchReceipt returns null when the log has no marker or a malformed one', async (t) => {
  const root = tmpDir('rs-receipt-null-');
  const inbox = tmpDir('rs-receipt-null-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: {}, log: `plain output\n${RECEIPT_MARKER}{not json}\n` }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  assert.equal(await transport.fetchReceipt({ member: 'member-a', jobId: 'job-1' }), null);
});

test('parseReceiptTail finds the last marker and tolerates junk (unlisted shape)', () => {
  assert.equal(parseReceiptTail(''), null);
  assert.equal(parseReceiptTail('nothing here\n'), null);
  assert.equal(parseReceiptTail(`${RECEIPT_MARKER}`), null);
  assert.equal(parseReceiptTail(`${RECEIPT_MARKER}oops\n`), null);
  assert.deepEqual(parseReceiptTail(`${RECEIPT_MARKER}{"a":1}\n${RECEIPT_MARKER}{"a":2}\n`), { a: 2 });
 // A marker not at the start of a line is not a marker.
  assert.equal(parseReceiptTail(`xx${RECEIPT_MARKER}{"a":1}\n`), null);
});

// ── hub-transport: refusals become thrown errors ────────────────────────────────────────────────

test('a hub refusal becomes a thrown error carrying the hub code', async (t) => {
  const root = tmpDir('rs-refuse-');
  const inbox = tmpDir('rs-refuse-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({ onCall: () => ({ ok: false, error: { code: 'hub_grant_required', message: 'needs approval' } }) }),
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });

  await assert.rejects(transport.status({ member: 'member-a', jobId: 'j' }), (err) => {
    assert.equal(err.code, 'hub_grant_required');
    assert.match(err.message, /hub_grant_required: needs approval/);
    return true;
  });
 // pickMember swallows the same refusal and answers null (never throws).
  assert.equal(await transport.pickMember({ timeoutMs: 500 }), null);
});

test('an unreachable hub answers a named hub_unreachable error (unlisted shape)', async (t) => {
  const root = tmpDir('rs-unreachable-');
  const origin = makeOriginRepo(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 // Port 1 on loopback refuses instantly.
  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: 'http://127.0.0.1:1', availabilityCachePath: path.join(root, 'availability.json') });
  await assert.rejects(transport.cancel({ member: 'member-a', jobId: 'j' }), (err) => err.code === 'hub_unreachable');
  assert.equal(await transport.pickMember({ timeoutMs: 300 }), null);
});

// ── index.js: runShardWithRemote ────────────────────────────────────────────────────────────────

function passRunShard(calls) {
  return async ({ files, project, family }) => {
    calls.push({ files: files.slice(), project, family });
    return { rc: 0, files: files.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 0.01 })) };
  };
}

test('runShardWithRemote with no members calls runShard once with all files', async () => {
  const calls = [];
  const cache = path.join(tmpDir('rs-cacheless-'), 'availability.json');
  const files = [ctmTestFile('a.test.js'), ctmTestFile('b.test.js')];
  const result = await runShardWithRemote({ files, project: 'ctm', family: 'unit', runShard: passRunShard(calls), env: { CTM_SESSION_ID: CALLER_SESSION }, repoRoot: '/nope', commit: 'a'.repeat(40), availabilityCachePath: cache });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].files, files);
  assert.equal(calls[0].project, 'ctm');
  assert.equal(calls[0].family, 'unit');
  assert.equal(result.rc, 0);
  assert.deepEqual(result.files.map((row) => row.file), files);
  assert.deepEqual(result.remote, { member: null, outcome: 'none', reasons: [] });
});

test('runShardWithRemote ignores an empty CTM_REMOTE_SHARD_MEMBERS ("," or spaces)', async () => {
  const calls = [];
  const cache = path.join(tmpDir('rs-cacheless2-'), 'availability.json');
  const files = ['a', 'b', 'c'];
  await runShardWithRemote({ files, project: 'ctm', family: null, runShard: passRunShard(calls), env: { CTM_REMOTE_SHARD_MEMBERS: ' , ', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: '/nope', commit: 'a'.repeat(40), availabilityCachePath: cache });
  assert.equal(calls.length, 1);
});

test('runShardWithRemote with members but no usable member re-runs both halves locally', async (t) => {
  const root = tmpDir('rs-rws-');
  const inbox = tmpDir('rs-rws-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: 'd'.repeat(40), root } } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const files = Array.from({ length: 8 }, (_, i) => `packages/ctm/tests/f${i}.test.js`);
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 500,
    availabilityCachePath: path.join(root, 'availability.json'),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.rc, 0);
  assert.equal(result.remote.outcome, 'none');
 // Both halves ran locally and the union is the input.
  const ranFiles = calls.flatMap((c) => c.files).sort();
  assert.deepEqual(ranFiles, files.slice().sort());
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('parseMembers splits on commas and drops blanks (unlisted shape)', () => {
  assert.deepEqual(parseMembers('a,b , c'), ['a', 'b', 'c']);
  assert.deepEqual(parseMembers(''), []);
  assert.deepEqual(parseMembers(undefined), []);
  assert.deepEqual(parseMembers(['x', ' y ']), ['x', 'y']);
});

test('treeForCommit rev-parse resolves a commit to its tree (unlisted shape)', () => {
  const root = tmpDir('rs-tree-');
  const origin = makeOriginRepo(root);
  try {
    assert.equal(treeForCommit(origin.commit, root), origin.tree);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── member-run.js ───────────────────────────────────────────────────────────────────────────────

test('member-run refuses a worktree whose tree is not the manifest tree (infra exit)', () => {
  const root = tmpDir('rs-member-bad-');
  const origin = makeOriginRepo(root);
  try {
    const manifestFile = path.join(root, 'manifest.json');
    fs.writeFileSync(manifestFile, JSON.stringify({ v: 1, project: 'ctm', family: null, files: [], expected: { tree: 'c'.repeat(40) } }));
    assert.throws(
      () => memberRun.runMemberShard({ manifestFile, worktree: root, provision: () => {}, run: () => [] }),
      (err) => err.infra === true && /not the manifest tree/.test(err.message),
    );
 // main() reports it as the infra exit code (3) and writes no receipt.
    assert.equal(memberRun.main(['--manifest', manifestFile, '--worktree', root]), 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run maps a runner result file to per-file rows in the requested order', () => {
  const root = tmpDir('rs-member-files-');
  const origin = makeOriginRepo(root);
  const requested = [ctmTestFile('a.test.js'), ctmTestFile('b.test.js')];
 // A fake spawn: it writes a machine-readable runner result and reports exit 1 (tests failed).
  const spawn = (cmd, args, opts) => {
    const resultPath = opts.env.CTM_TEST_RESULT_PATH;
    fs.writeFileSync(resultPath, JSON.stringify({
      tree: origin.tree,
      tests: [
        { file: 'tests/b.test.js', verdict: 'FAIL', attempts: [{ durationMs: 200 }] },
        { file: 'tests/a.test.js', verdict: 'PASS', attempts: [{ durationMs: 100 }] },
      ],
    }));
    assert.ok(args.includes('--no-cache'), 'the runner is asked not to serve cached verdicts');
    return { status: 1, signal: null };
  };
  try {
    const rows = memberRun.runFiles({ project: 'ctm', worktree: root, files: requested, spawn });
    assert.deepEqual(rows, [
      { file: requested[0], verdict: 'pass', attempts: 1, seconds: 0.1 },
      { file: requested[1], verdict: 'fail', attempts: 1, seconds: 0.2 },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run accepts a runner row named repo-root-relative too (unlisted shape)', () => {
  const root = tmpDir('rs-member-files2-');
  makeOriginRepo(root);
  const requested = [ctmTestFile('a.test.js')];
  const spawn = (cmd, args, opts) => {
    fs.writeFileSync(opts.env.CTM_TEST_RESULT_PATH, JSON.stringify({ tests: [{ file: requested[0], verdict: 'PASS', attempts: [{ durationMs: 100 }] }] }));
    return { status: 0, signal: null };
  };
  try {
    assert.deepEqual(memberRun.runFiles({ project: 'ctm', worktree: root, files: requested, spawn }), [
      { file: requested[0], verdict: 'pass', attempts: 1, seconds: 0.1 },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run: a runner result missing a requested file is an infra failure', () => {
  const root = tmpDir('rs-member-missing-');
  makeOriginRepo(root);
  const spawn = (cmd, args, opts) => {
    fs.writeFileSync(opts.env.CTM_TEST_RESULT_PATH, JSON.stringify({ tests: [{ file: 'tests/a.test.js', verdict: 'PASS', attempts: [] }] }));
    return { status: 1, signal: null };
  };
  try {
    assert.throws(
      () => memberRun.runFiles({ project: 'ctm', worktree: root, files: [ctmTestFile('a.test.js'), ctmTestFile('b.test.js')], spawn }),
      (err) => err.infra === true && /no result row/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run computes the binding on its own worktree and builds a receipt', () => {
  const root = tmpDir('rs-member-receipt-');
  const origin = makeOriginRepo(root);
  try {
    const manifestFile = path.join(root, 'manifest.json');
    fs.writeFileSync(manifestFile, JSON.stringify({
      v: 1, project: 'ctm', family: 'unit',
      files: [ctmTestFile('a.test.js')],
      expected: { tree: origin.tree, lockHashes: {}, node: process.version, platform: { os: process.platform, arch: process.arch }, runnerSha: origin.tree },
    }));
    const receipt = memberRun.runMemberShard({
      manifestFile,
      worktree: root,
      provision: () => {},
      run: ({ files }) => files.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 0 })),
    });
    assert.equal(receipt.v, 1);
    assert.equal(receipt.tree, origin.tree);
    assert.equal(receipt.node, process.version);
    assert.deepEqual(receipt.platform, { os: process.platform, arch: process.arch });
 // runnerSha is this tree's blob sha for the runner, resolved here.
    assert.equal(receipt.runnerSha, git(['rev-parse', `${origin.tree}:packages/ctm/bin/run-test-suite.js`], root));
    assert.equal(receipt.lockHashes[CTM_DIR].length, 64);
    assert.deepEqual(receipt.files, [{ file: ctmTestFile('a.test.js'), verdict: 'pass', attempts: 1, seconds: 0 }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run: an unreadable manifest is the infra exit code, with no receipt on stdout', () => {
  assert.equal(memberRun.main(['--manifest', '/no/such/manifest.json', '--worktree', '/tmp']), 3);
  assert.equal(memberRun.main([]), 3);
});

test('member-run reads TREE_SUBS through a child node, never a computed require (unlisted shape)', () => {
  const calls = [];
 // A realistic TREE_SUBS: the repo root ('') plus this tree's ctm project dir (the layout table
 // decides its name, so the fixture is never a spelled literal).
  const spawn = (cmd, args) => { calls.push({ cmd, args }); return { status: 0, stdout: JSON.stringify(['', CTM_DIR]) }; };
  assert.deepEqual(memberRun.readTreeSubs('/wt', spawn), ['', CTM_DIR]);
  assert.equal(calls[0].cmd, process.execPath);
  assert.deepEqual(calls[0].args, ['-e', memberRun.TREE_SUBS_READER, path.join('/wt', REPO_BIN_DIR, 'deps-doctor.js')]);
 // A reader that fails is an infra error, not a silent "no trees".
  assert.throws(() => memberRun.readTreeSubs('/wt', () => ({ status: 1, stderr: 'boom' })), (err) => err.infra === true && /dependency tree list/.test(err.message));
  assert.throws(() => memberRun.readTreeSubs('/wt', () => ({ status: 0, stdout: 'not json' })), (err) => err.infra === true && /not JSON/.test(err.message));
});

test('member-run: a missing dependency tree list is an infra failure', () => {
  const root = tmpDir('rs-member-deps-');
  try {
    assert.throws(
      () => memberRun.provisionTreeModules(root, { log: () => {} }),
      (err) => err.infra === true && /dependency tree list/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run: cloneTree picks the platform copy flags (unlisted shape)', () => {
  const calls = [];
  const spawn = (cmd, args) => { calls.push({ cmd, args }); return { status: 0 }; };
  const src = path.join(tmpDir('rs-clone-src-'), 'node_modules');
  const dst = path.join(tmpDir('rs-clone-dst-'), 'node_modules');
  memberRun.cloneTree(src, dst, 'darwin', spawn);
  memberRun.cloneTree(src, dst, 'linux', spawn);
  assert.deepEqual(calls[0], { cmd: 'cp', args: ['-cR', src, dst] });
  assert.deepEqual(calls[1], { cmd: 'cp', args: ['-R', '--reflink=auto', src, dst] });
});

test('shardRunner rejects an unknown project and getters are frozen data (unlisted shape)', () => {
  assert.throws(() => shardRunner('nope'), (err) => err.code === 'unknown_project');
  assert.equal(shardRunner('ctm').resultEnv, 'CTM_TEST_RESULT_PATH');
  assert.equal(shardRunner(AGENT_PROJECT).resultEnv, 'MEMDA_TEST_RESULT_PATH');
});

// ── member-run: the manifest is PROJECT-relative, so the runner's args live under the project ────

// A recording spawn that writes the runner's machine-readable result and reports success.
function recordingSpawn(seen, resultEnv, result) {
  return (cmd, args, opts) => {
    seen.push({ cmd, args: args.slice(), opts });
    fs.writeFileSync(opts.env[resultEnv], JSON.stringify(result));
    return { status: 0, signal: null };
  };
}

test('member-run hands the runner a project-relative file resolved under the project dir (ctm)', () => {
  const root = tmpDir('rs-member-rel-ctm-');
  makeOriginRepo(root);
  const seen = [];
  const spawn = recordingSpawn(seen, 'CTM_TEST_RESULT_PATH', { tests: [{ file: 'tests/a.test.js', verdict: 'PASS', attempts: [{ durationMs: 100 }] }] });
  try {
    const rows = memberRun.runFiles({ project: 'ctm', worktree: root, files: ['tests/a.test.js'], spawn });
 // The runner is handed ONE absolute path, and it is the file UNDER THE PROJECT DIR (a
 // repo-root join would name `<root>/tests/a.test.js`, which does not exist).
    assert.deepEqual(seen[0].args.slice(2), [path.join(root, CTM_DIR, 'tests', 'a.test.js')]);
    assert.ok(fs.existsSync(seen[0].args[2]), `the runner arg exists on disk: ${seen[0].args[2]}`);
    assert.deepEqual(rows, [{ file: 'tests/a.test.js', verdict: 'pass', attempts: 1, seconds: 0.1 }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run resolves a project-relative file under the project dir for the agent project too', () => {
  const root = tmpDir('rs-member-rel-agent-');
  fs.mkdirSync(path.join(root, AGENT_DIR, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, AGENT_DIR, 'tests', 'run-hermetic.js'), '// runner stub\n');
  fs.writeFileSync(path.join(root, AGENT_DIR, 'tests', 'a.test.js'), '// base\n');
  const seen = [];
  const spawn = recordingSpawn(seen, 'MEMDA_TEST_RESULT_PATH', { tests: [{ file: 'tests/a.test.js', verdict: 'PASS', attempts: [{ durationMs: 100 }] }] });
  try {
    const rows = memberRun.runFiles({ project: AGENT_PROJECT, worktree: root, files: ['tests/a.test.js'], spawn });
    assert.equal(seen[0].args[0], path.join(root, AGENT_DIR, 'tests', 'run-hermetic.js'));
    assert.deepEqual(seen[0].args.slice(2), [path.join(root, AGENT_DIR, 'tests', 'a.test.js')]);
    assert.ok(fs.existsSync(seen[0].args[2]), `the runner arg exists on disk: ${seen[0].args[2]}`);
    assert.deepEqual(rows, [{ file: 'tests/a.test.js', verdict: 'pass', attempts: 1, seconds: 0.1 }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('member-run reports a requested file the runner never reported as an infra failure (failure path)', () => {
  const root = tmpDir('rs-member-rel-none-');
  makeOriginRepo(root);
 // The runner answers with NO row for the file the manifest asked for -> no receipt can be bound.
  try {
    assert.throws(
      () => memberRun.runFiles({ project: 'ctm', worktree: root, files: ['tests/ghost.test.js'], spawn: recordingSpawn([], 'CTM_TEST_RESULT_PATH', { tests: [] }) }),
      (err) => err.infra === true && /no result row/.test(err.message),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── the bootstrap: refresh the repo cache from the MEMBER before fetching the bundle ─────────────

function gitInit(dir) {
  git(['init', '-q', '-b', 'main'], dir);
  git(['config', 'user.email', 't@example.invalid'], dir);
  git(['config', 'user.name', 't'], dir);
}

// A member repo carrying the REAL member-run.js path (so the shipped worktree can exec it).
function makeMemberRepoWithRunner(dir) {
  gitInit(dir);
  fs.mkdirSync(path.dirname(path.join(dir, MEMBER_RUNNER_REL)), { recursive: true });
  fs.mkdirSync(path.join(dir, CTM_DIR, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, MEMBER_RUNNER_REL), `process.stdout.write('${RECEIPT_MARKER}{"v":1}\\n');\n`);
  fs.writeFileSync(path.join(dir, CTM_DIR, 'tests', 'a.test.js'), '// base\n');
  git(['add', '-A'], dir);
  git(['commit', '-qm', 'base'], dir);
  return dir;
}

function commitShardFile(dir, name, body, message) {
  fs.writeFileSync(path.join(dir, name), body);
  git(['add', '-A'], dir);
  git(['commit', '-qm', message], dir);
  return git(['rev-parse', 'HEAD'], dir);
}

function runBootstrap(script, { bundle, manifest, memberRoot, home }) {
  return spawnSync('/bin/sh', ['-c', script, 'remote-shard-bootstrap', bundle, manifest, memberRoot], {
    env: { ...process.env, HOME: home, HUB_JOB_REPO_ROOT: memberRoot, HUB_JOB_DIR: path.join(home, 'job') },
    encoding: 'utf8',
  });
}

test('the bootstrap refreshes a stale cache from the member so the incremental bundle applies', () => {
  const member = tmpDir('rs-boot-member-');
  const home = tmpDir('rs-boot-home-');
  const integrator = tmpDir('rs-boot-integ-');
  try {
 // The member has the base (with the runner); the cache is cloned NOW, so it lacks whatever main
 // gains later -- exactly the commit the bundle is cut against.
    makeMemberRepoWithRunner(member);
    const cache = path.join(home, '.cache', 'remote-shard', 'repo');
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    git(['clone', '-q', '--no-checkout', member, cache], home);
 // Main advances AFTER the clone: the cache is now stale.
    commitShardFile(member, path.join(CTM_DIR, 'tests', 'main1.test.js'), '// main1\n', 'main1');
    const base = git(['rev-parse', 'HEAD'], member);

 // The integrator branches off the member's main, commits the shard, and cuts `<shard> --not <main>`.
    gitInit(integrator);
    git(['fetch', '-q', member, 'main'], integrator);
    git(['checkout', '-q', 'FETCH_HEAD'], integrator);
    const commit = commitShardFile(integrator, path.join(CTM_DIR, 'tests', 'shard.test.js'), '// shard\n', 'shard');
    const id = 'deadbeefdeadbeef';
    git(['update-ref', `refs/remote-shard/${id}`, commit], integrator);
    const bundle = path.join(home, 'shard.bundle');
    git(['bundle', 'create', bundle, `refs/remote-shard/${id}`, '--not', base], integrator);
    const manifest = path.join(home, 'manifest.json');
    fs.writeFileSync(manifest, '{}');

 // The cache really lacks the prerequisite BEFORE the run (this is the bug the refresh fixes).
    assert.throws(() => git(['cat-file', '-e', `${base}^{commit}`], cache));

    const res = runBootstrap(bootstrapScript(id), { bundle, manifest, memberRoot: member, home });
    assert.equal(res.status, 0, `bootstrap exited ${res.status}: ${res.stderr}`);
    assert.equal(git(['rev-parse', 'HEAD'], path.join(home, 'job', 'wt')), commit, 'the worktree is the shipped commit');
    assert.match(res.stdout, new RegExp(`${RECEIPT_MARKER.trim()} `), 'the member runner ran inside the worktree');
  } finally {
    [member, home, integrator].forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  }
});

test('the bootstrap names a still-missing prerequisite and exits with the distinct code', () => {
  const member = tmpDir('rs-bootmiss-member-');
  const home = tmpDir('rs-bootmiss-home-');
  const integrator = tmpDir('rs-bootmiss-integ-');
  try {
 // The member shares NO history with the bundle, so no refresh can supply the base.
    gitInit(member);
    fs.writeFileSync(path.join(member, 'unrelated.txt'), 'x\n');
    git(['add', '-A'], member);
    git(['commit', '-qm', 'unrelated'], member);

    gitInit(integrator);
    const base = commitShardFile(integrator, 'b.txt', 'b\n', 'base');
    const commit = commitShardFile(integrator, 'c.txt', 'c\n', 'shard');
    const id = 'deadbeefdeadbeef';
    git(['update-ref', `refs/remote-shard/${id}`, commit], integrator);
    const bundle = path.join(home, 'shard.bundle');
    git(['bundle', 'create', bundle, `refs/remote-shard/${id}`, '--not', base], integrator);
    const manifest = path.join(home, 'manifest.json');
    fs.writeFileSync(manifest, '{}');

    const res = runBootstrap(bootstrapScript(id), { bundle, manifest, memberRoot: member, home });
    assert.equal(res.status, BUNDLE_PREREQ_EXIT, `expected exit ${BUNDLE_PREREQ_EXIT}, got ${res.status}: ${res.stderr}`);
    const lines = res.stderr.trim().split('\n');
    assert.equal(lines.length, 1, `exactly one clear line: ${res.stderr}`);
    assert.match(lines[0], /prerequisites missing from the cache even after refreshing from the member repo/);
    assert.ok(lines[0].includes(base), `the missing commit is named: ${lines[0]}`);
  } finally {
    [member, home, integrator].forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
  }
});

test('the bootstrap refreshes the cache BEFORE it fetches the bundle (unlisted shape)', () => {
  const script = bootstrapScript('cafebabecafebabe');
  const refresh = script.indexOf('remote-shard-upstream');
  const fetch = script.indexOf('refs/remote-shard/cafebabecafebabe:refs/remote-shard/run');
  assert.ok(refresh >= 0, 'the cache is refreshed from the member repo');
  assert.ok(fetch > refresh, 'the refresh runs before the bundle fetch');
  assert.match(script, new RegExp(`exit ${BUNDLE_PREREQ_EXIT}\\b`), 'a distinct non-zero exit code');
  assert.match(script, /prerequisites missing from the cache/);
});

// ── describeJob: name WHY an exited job produced no receipt ──────────────────────────────────────

test('describeJob names an exited job by its exit code and last non-empty log line', async (t) => {
  const root = tmpDir('rs-describe-');
  const inbox = tmpDir('rs-describe-inbox-');
  const origin = makeOriginRepo(root);
  const log = 'chatter\nmember-run: runner produced no result row for tests/x.test.js\n\n';
  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: {}, log, status: { state: 'exited', heartbeatAt: 1, rc: 3 } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const transport = createHubTransport({ members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm', baseUrl: hub.url, callerSessionId: CALLER_SESSION, availabilityCachePath: path.join(root, 'availability.json') });
  assert.equal(await transport.fetchReceipt({ member: 'member-a', jobId: 'job-1' }), null);
  assert.deepEqual(await transport.describeJob({ member: 'member-a', jobId: 'job-1' }), { rc: 3, lastLine: 'member-run: runner produced no result row for tests/x.test.js' });
 // A different job is re-read, never served the previous job's row.
  assert.deepEqual(await transport.describeJob({ member: 'member-a', jobId: 'job-2' }), { rc: 3, lastLine: 'member-run: runner produced no result row for tests/x.test.js' });
});

test('jobExitCode and lastNonEmptyLine tolerate junk (unlisted shape)', () => {
  assert.equal(jobExitCode(null), null);
  assert.equal(jobExitCode({}), null);
  assert.equal(jobExitCode({ rc: 'x' }), null);
  assert.equal(jobExitCode({ rc: '3' }), 3);
  assert.equal(jobExitCode({ rc: 0 }), 0);
  assert.equal(lastNonEmptyLine(''), '');
  assert.equal(lastNonEmptyLine('a\n\n   \n'), 'a');
  assert.equal(lastNonEmptyLine('a\n  b   c  \n'), 'b c');
  assert.equal(lastNonEmptyLine(`${'x'.repeat(300)}\n`).length, 201, 'bounded to 200 chars plus an ellipsis');
});

test('a job that exits with no receipt names its rc and last line in the outcome line', async (t) => {
  const root = tmpDir('rs-noreceipt-');
  const inbox = tmpDir('rs-noreceipt-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({
      members: { 'member-a': { main: origin.base, root } },
      log: 'member-run: runner wrote no usable result\n',
      status: { state: 'exited', heartbeatAt: 1, rc: 3 },
    }),
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'error');
  assert.deepEqual(result.remote.reasons, ['receipt-missing: rc=3 last="member-run: runner wrote no usable result"']);
  const fallback = lines.filter((line) => line.startsWith('local fallback'));
  assert.equal(fallback.length, 1);
  assert.match(fallback[0], /outcome=error member=member-a reason=receipt-missing: rc=3 last="member-run: runner wrote no usable result"/);
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

// ── sharding is ON by default: lazy discovery, the availability cache, the verify log ────────────

test('remoteShardEnabled is on by default and only CTM_REMOTE_SHARD=0 turns it off (unlisted shape)', () => {
  assert.equal(remoteShardEnabled({}), true);
  assert.equal(remoteShardEnabled({ CTM_REMOTE_SHARD: '1' }), true);
  assert.equal(remoteShardEnabled({ CTM_REMOTE_SHARD: 'true' }), true);
  assert.equal(remoteShardEnabled({ CTM_REMOTE_SHARD: '0' }), false);
  assert.equal(remoteShardEnabled(undefined), true);
});

test('membersFromStatus lists reachable members, excludes self, ignores unproven reach rows (unlisted shape)', () => {
  assert.deepEqual(membersFromStatus(null), []);
  assert.deepEqual(membersFromStatus('x'), []);
  assert.deepEqual(membersFromStatus({}), []);
  const status = {
    self: { name: 'me' },
    members: [{ name: 'dial-a' }, 'dial-b', { displayName: 'me' }],
    relayMembers: [{ name: 'relay-a' }, { name: 'dial-a' }],
    reach: {
      members: [
        { displayName: 'reach-ok', origin: 'https://x', verified: true },
        { displayName: 'reach-ok2', origin: 'https://y', lastOkAt: 5 },
        { displayName: 'reach-no-origin', verified: true },
        { displayName: 'reach-unproven', origin: 'https://z' },
        { displayName: 'me', origin: 'https://self', verified: true },
        'reach-str',
      ],
    },
  };
  assert.deepEqual(membersFromStatus(status), ['relay-a', 'dial-a', 'reach-ok', 'reach-ok2', 'dial-b']);
});

test('createHubTransport keeps a transport for an empty member list only with discovery on (unlisted shape)', () => {
  const root = tmpDir('rs-discover-');
  const origin = makeOriginRepo(root);
  const cache = path.join(root, 'availability.json');
  try {
    const off = createHubTransport({ members: [], repoRoot: root, commit: origin.commit, project: 'ctm', availabilityCachePath: cache, fetch: () => { throw new Error('no I/O'); } });
    assert.equal(off, null, 'no members and no discovery is still no transport');
    const on = createHubTransport({ members: [], discover: true, repoRoot: root, commit: origin.commit, project: 'ctm', availabilityCachePath: cache, fetch: () => { throw new Error('no I/O'); } });
    assert.ok(on, 'discovery keeps the transport even with no configured member');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cachedAvailable honours the disabled switch and the 10-minute empty-cache TTL (unlisted shape)', () => {
  const root = tmpDir('rs-avail-ttl-');
  const origin = makeOriginRepo(root);
  const cache = path.join(root, 'availability.json');
  const mk = (extra) => createHubTransport({
    members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm',
    availabilityCachePath: cache, fetch: () => { throw new Error('no I/O'); }, ...extra,
  });
  try {
    assert.equal(mk({ enabled: false }).cachedAvailable(), false, 'disabled is always false');
    assert.equal(mk({}).cachedAvailable(), true, 'no cache means probe');
    fs.writeFileSync(cache, JSON.stringify({ at: Date.now(), usable: [] }));
    assert.equal(mk({}).cachedAvailable(), false, 'a fresh empty cache means no member');
    fs.writeFileSync(cache, JSON.stringify({ at: Date.now() - AVAILABILITY_TTL_MS - 1, usable: [] }));
    assert.equal(mk({}).cachedAvailable(), true, 'a stale empty cache probes again');
    fs.writeFileSync(cache, JSON.stringify({ at: Date.now(), usable: ['member-b'] }));
    assert.equal(mk({}).cachedAvailable(), true, 'a fresh cache with a member probes');
    fs.writeFileSync(cache, 'not json');
    assert.equal(mk({}).cachedAvailable(), true, 'an unreadable cache is treated as absent');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the bootstrap prunes stale worktree metadata before worktree add (unlisted shape)', () => {
  const script = bootstrapScript('deadbeefdeadbeef');
  const pruneIdx = script.indexOf('worktree prune');
  const addIdx = script.indexOf('worktree add');
  assert.ok(pruneIdx >= 0, 'the bootstrap runs `git -C "$cache" worktree prune`');
  assert.ok(addIdx > pruneIdx, 'prune runs before worktree add');
});

test('runShardWithRemote is ON by default and discovers no members from an empty status', async (t) => {
  const root = tmpDir('rs-disc-');
  const inbox = tmpDir('rs-disc-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({ inbox, statusBody: { role: 'box', hubs: [], members: [], relayMembers: [] } });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit, baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
 // The empty-discovery path names itself, then the outcome line names the probed-but-empty pool.
  assert.deepEqual(lines, [
    'no members discovered (hub-bridge status returned none)',
    'no usable member (probed): all-local',
  ]);
 // No machine was probed: the status named no member.
  assert.equal(hub.calls.filter((c) => c.op === 'machine.state').length, 0);
  assert.equal(result.rc, 0);
  assert.equal(result.remote.outcome, 'none');
  assert.deepEqual(result.files.map((row) => row.file).sort(), files.slice().sort());
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a member whose machine.state fails prints the failure, then the all-local outcome (unlisted shape)', async (t) => {
  const root = tmpDir('rs-statefail-');
  const inbox = tmpDir('rs-statefail-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
 // machine.state is refused outright on the one member; every other op falls through to the fake.
    callHandler: makeCallHandler({
      onCall: (body) => (body.op === 'machine.state'
        ? { ok: false, error: { code: 'hub_grant_required', message: 'needs approval' } }
        : null),
    }),
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
 // The probe failed on the member, so the run names WHY (the hub code rides the message) and then
 // falls all-local; the machine.state line is the one the transport used to swallow.
  assert.deepEqual(lines, [
    'machine.state failed on member-a: hub_grant_required: needs approval',
    'no usable member (probed): all-local',
  ]);
  assert.equal(result.rc, 0);
  assert.equal(result.remote.outcome, 'none');
  assert.equal(result.remote.member, null);
  const ranFiles = calls.flatMap((c) => c.files).sort();
  assert.deepEqual(ranFiles, files.slice().sort());
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('a fresh empty availability cache means one all-local run with no probe', async () => {
  const root = tmpDir('rs-fresh-cache-');
  const origin = makeOriginRepo(root);
  const cache = path.join(root, 'availability.json');
  fs.writeFileSync(cache, JSON.stringify({ at: Date.now(), usable: [] }));

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    availabilityCachePath: cache, log: (line) => lines.push(line),
  });
  assert.equal(calls.length, 1, 'the cache short-circuits before any split');
  assert.deepEqual(calls[0].files, files);
  assert.deepEqual(lines, ['no usable member (cached): all-local']);
  assert.equal(result.remote.outcome, 'none');
  assert.equal(result.rc, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('CTM_REMOTE_SHARD=0 prints the disabled line and runs the shard once', async () => {
  const calls = [];
  const lines = [];
  const files = ['a', 'b', 'c'];
  const result = await runShardWithRemote({
    files, project: 'ctm', family: null, runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD: '0' }, repoRoot: '/nope', commit: 'a'.repeat(40),
    log: (line) => lines.push(line),
  });
  assert.deepEqual(lines, ['disabled (CTM_REMOTE_SHARD=0): all-local']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].files, files);
  assert.equal(result.rc, 0);
  assert.deepEqual(result.remote, { member: null, outcome: 'none', reasons: [] });
});

test('a job.start refused with op_unknown falls back locally with the hub code in the reason', async (t) => {
  const root = tmpDir('rs-op-unknown-');
  const inbox = tmpDir('rs-op-unknown-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: async (body) => {
      if (body.op === 'machine.state') return { ok: true, result: { instanceId: 'member-a', repo: { main: origin.base, root } } };
      if (body.op === 'job.start') return { ok: false, error: { code: 'op_unknown', message: 'the member does not know job.start' } };
      return { ok: false, error: { code: 'unknown_op', message: body.op } };
    },
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'error');
  assert.equal(result.remote.member, 'member-a');
  assert.match(result.remote.reasons.join('; '), /op_unknown/, 'the refusal code rides the reason');
  const fallback = lines.filter((line) => line.startsWith('local fallback'));
  assert.equal(fallback.length, 1);
  assert.match(fallback[0], /outcome=error member=member-a reason=.*op_unknown/);
  assert.equal(lines.filter((line) => line.startsWith('dispatched')).length, 0, 'no dispatched line when start refused');
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('an accepted remote run prints the dispatched and merged lines', async (t) => {
  const root = tmpDir('rs-merged-');
  const inbox = tmpDir('rs-merged-inbox-');
  const origin = makeOriginRepo(root);
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const { remote } = splitForRemote(files);
  const spec = shardRunner('ctm');
  const expected = computeBinding({ repoRoot: root, tree: origin.tree, runnerPath: spec.runnerRel, projects: spec.lockProjects });
  const receipt = buildReceipt(expected, remote.map((file) => ({ file, verdict: 'pass', attempts: 1, seconds: 0.1 })));
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({ members: { 'member-a': { main: origin.base, root } }, log: `${RECEIPT_MARKER}${JSON.stringify(receipt)}\n` }),
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.equal(result.remote.outcome, 'accepted');
  const dispatched = lines.filter((line) => line.startsWith('dispatched'));
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0], new RegExp(`^dispatched ${remote.length} file\\(s\\) to member-a job=job-1 tree=${origin.tree}$`));
  const merged = lines.filter((line) => line.startsWith('merged '));
  assert.equal(merged.length, 1);
  assert.equal(merged[0], `merged outcome=accepted member=member-a tree-check=ok remote-pass=${remote.length} local-rerun=0`);
  assert.equal(result.rc, 0);
  assert.equal(result.files.filter((row) => row.ranOn === 'remote').length, remote.length);
});

// ── the failure paths of the calls this change added ─────────────────────────────────────

test('discovery that cannot reach CTM is no members, never a throw (unlisted shape)', async (t) => {
 // A REAL fixture repo (a `/nope` root would bail earlier at the tree-binding step and never reach
 // discovery). Port 1 on loopback refuses instantly: `discoverMembers` sees a transport error.
  const root = tmpDir('rs-novm-');
  const origin = makeOriginRepo(root);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: 'http://127.0.0.1:1', pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
  });
 // Discovery failed (a transport error) AND then found no members: both now name themselves, then
 // the outcome line. The transport error's own text is environment-dependent (`fetch failed`), so
 // it is matched by prefix.
  assert.match(lines[0] || '', /^hub-bridge status discovery failed: /, `discovery failure named: ${lines.join(' | ')}`);
  assert.ok(lines.includes('no members discovered (hub-bridge status returned none)'), `empty discovery named: ${lines.join(' | ')}`);
  assert.equal(lines[lines.length - 1], 'no usable member (probed): all-local');
  assert.equal(result.rc, 0);
  assert.deepEqual(result.files.map((row) => row.file).sort(), files.slice().sort());
});

test('an unwritable availability cache never fails a pick (unlisted shape)', async () => {
  const root = tmpDir('rs-badcache-');
  const origin = makeOriginRepo(root);
 // A regular FILE where the cache's parent directory should be: mkdirSync throws ENOTDIR.
  const blocker = path.join(root, 'blocker');
  fs.writeFileSync(blocker, 'not a directory\n');
  try {
    const transport = createHubTransport({
      members: ['member-a'], repoRoot: root, commit: origin.commit, project: 'ctm',
      baseUrl: 'http://127.0.0.1:1', availabilityCachePath: path.join(blocker, 'availability.json'),
    });
    assert.equal(transport.cachedAvailable(), true, 'an unreadable cache means probe');
    assert.equal(await transport.pickMember({ timeoutMs: 300 }), null, 'the write failure is swallowed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runShardWithRemote falls back all-local for a project the sharder cannot run (unlisted shape)', async () => {
  const calls = [];
  const lines = [];
  const files = ['a', 'b'];
  const result = await runShardWithRemote({
    files, project: 'not-a-project', family: null, runShard: passRunShard(calls),
    env: { CTM_SESSION_ID: CALLER_SESSION }, repoRoot: '/nope', commit: 'a'.repeat(40),
    availabilityCachePath: path.join(tmpDir('rs-badproj-'), 'availability.json'),
    log: (line) => lines.push(line),
  });
  assert.deepEqual(lines, ['no usable member (probed): all-local']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].files, files);
  assert.equal(result.rc, 0);
});

test('runShardWithRemote falls back all-local when the commit tree cannot be resolved (unlisted shape)', async () => {
  const calls = [];
  const lines = [];
  const files = ['a', 'b'];
  const result = await runShardWithRemote({
    files, project: 'ctm', family: null, runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: '/nope', commit: 'a'.repeat(40),
    availabilityCachePath: path.join(tmpDir('rs-badtree-'), 'availability.json'),
    log: (line) => lines.push(line),
  });
  assert.deepEqual(lines, ['no usable member (probed): all-local']);
  assert.equal(calls.length, 1);
  assert.equal(result.rc, 0);
});

// ── the caller session: never synthetic, resolved from the option or CTM_SESSION_ID ─────────────

test('resolveCallerSessionId prefers an explicit option, else CTM_SESSION_ID, else none (unlisted shape)', () => {
  assert.equal(resolveCallerSessionId('explicit', { CTM_SESSION_ID: 'env' }), 'explicit');
  assert.equal(resolveCallerSessionId('  spaced  ', {}), 'spaced');
  assert.equal(resolveCallerSessionId(undefined, { CTM_SESSION_ID: ' from-env ' }), 'from-env');
 // An empty/whitespace explicit option falls through to the env, exactly like "not given".
  assert.equal(resolveCallerSessionId('', { CTM_SESSION_ID: 'env' }), 'env');
  assert.equal(resolveCallerSessionId('   ', { CTM_SESSION_ID: 'env' }), 'env');
 // No session anywhere is '', never a synthetic default.
  assert.equal(resolveCallerSessionId(undefined, {}), '');
  assert.equal(resolveCallerSessionId(undefined, { CTM_SESSION_ID: '   ' }), '');
  assert.equal(resolveCallerSessionId(undefined, undefined), '');
  assert.equal(resolveCallerSessionId(null, null), '');
});

test('(a) with no caller session the run reaches no hub at all and prints the one no-caller line', async (t) => {
  const root = tmpDir('rs-nocaller-');
  const inbox = tmpDir('rs-nocaller-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({ inbox, callHandler: makeCallHandler({ members: { 'member-a': { main: origin.base, root } } }) });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
 // Members ARE configured and the hub IS reachable, so the ONLY reason nothing is offloaded is the
 // missing caller session. `CTM_SESSION_ID` is unset in the injected env.
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a' }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
 // Exactly one outcome line, and it is the no-caller line.
  assert.deepEqual(lines, ['no caller session (CTM_SESSION_ID unset): all-local']);
 // Zero requests reached the fake hub: no machine.state probe, no put, nothing.
  assert.equal(hub.calls.length, 0, `no hub-bridge call reached the hub: ${JSON.stringify(hub.calls)}`);
  assert.equal(hub.puts.length, 0, 'no put reached the hub');
 // Every file ran locally, once (the all-local shortcut calls runShard a single time with the whole
 // list), and the result shape is exactly the all-local one.
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].files, files);
  assert.equal(result.rc, 0);
  assert.deepEqual(result.remote, { member: null, outcome: 'none', reasons: [] });
  assert.deepEqual(result.files.map((row) => row.file), files);
});

test('(b) CTM_SESSION_ID rides machine.state as the caller session the hub mirrors', async (t) => {
  const root = tmpDir('rs-session-');
  const inbox = tmpDir('rs-session-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
 // A member whose main is unknown here is probed and skipped, so the run falls back all-local
 // without a bundle -- but the probe still carries the caller session this test is about.
    callHandler: makeCallHandler({ members: { 'member-a': { main: 'f'.repeat(40), root } } }),
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  const probes = hub.calls.filter((c) => c.op === 'machine.state');
  assert.ok(probes.length >= 1, 'the member was probed');
  for (const probe of probes) assert.equal(probe.callerSessionId, CALLER_SESSION, 'the env session rides machine.state');
  assert.ok(!lines.includes('no caller session (CTM_SESSION_ID unset): all-local'), 'the run got past the caller gate');
});

test('(b2) an explicit callerSessionId option is used when CTM_SESSION_ID is unset (unlisted shape)', async (t) => {
  const root = tmpDir('rs-session-opt-');
  const inbox = tmpDir('rs-session-opt-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({ members: { 'member-a': { main: 'f'.repeat(40), root } } }),
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a' }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300, callerSessionId: CALLER_SESSION,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  const probes = hub.calls.filter((c) => c.op === 'machine.state');
  assert.ok(probes.length >= 1, 'the member was probed');
  for (const probe of probes) assert.equal(probe.callerSessionId, CALLER_SESSION);
  assert.ok(!lines.includes('no caller session (CTM_SESSION_ID unset): all-local'), 'an explicit session is not "no session"');
});

test('(c) a caller session the hub does not mirror prints the refusal and falls back all-local', async (t) => {
  const root = tmpDir('rs-unmirrored-');
  const inbox = tmpDir('rs-unmirrored-inbox-');
  const origin = makeOriginRepo(root);
  const hub = await startFakeHub({
    inbox,
    callHandler: makeCallHandler({ members: { 'member-a': { main: origin.base, root } } }),
 // The hub mirrors only some OTHER session, so CALLER_SESSION is refused -- the real not-mirrored refusal.
    mirroredSessions: ['some-other-session'],
  });
  t.after(() => { hub.close(); [root, inbox].forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  const calls = [];
  const lines = [];
  const files = Array.from({ length: 8 }, (_, i) => ctmTestFile(`f${i}.test.js`));
  const result = await runShardWithRemote({
    files, project: 'ctm', family: 'unit', runShard: passRunShard(calls),
    env: { CTM_REMOTE_SHARD_MEMBERS: 'member-a', CTM_SESSION_ID: CALLER_SESSION }, repoRoot: root, commit: origin.commit,
    baseUrl: hub.url, pickTimeoutMs: 300,
    availabilityCachePath: path.join(root, 'availability.json'),
    log: (line) => lines.push(line),
    setTimer: (fn) => setImmediate(fn), clearTimer: clearImmediate,
  });
  assert.deepEqual(lines, [
    `machine.state failed on member-a: caller_session_not_on_machine: session ${CALLER_SESSION} is not mirrored from machine member-a`,
    'no usable member (probed): all-local',
  ]);
 // The refusal is swallowed into an all-local run, never thrown.
  assert.equal(result.rc, 0);
  assert.equal(result.remote.outcome, 'none');
  assert.equal(result.remote.member, null);
  const ranFiles = calls.flatMap((c) => c.files).sort();
  assert.deepEqual(ranFiles, files.slice().sort());
  assert.ok(result.files.every((row) => row.ranOn === 'local'));
});

test('(d) no remote-shard source names a synthetic caller session', () => {
 // The script directory comes from the tree's own resolver, never a spelled `bin` (layout-literal-lint).
  const dir = path.resolve(REPO_ROOT, REPO_BIN_DIR, 'remote-shard');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.js'));
  assert.ok(files.length >= 4, `expected the remote-shard sources, got ${files.join(', ')}`);
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(text, /remote-shard:verify/, `${name} still names the synthetic default`);
    assert.doesNotMatch(text, /DEFAULT_CALLER_SESSION_ID/, `${name} still declares or reads a default caller session`);
  }
});
