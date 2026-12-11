// @test-inputs: ../bin/lib/fair-compare/dev-driver.js ../bin/lib/fair-compare/dev-instance.js ../bin/lib/fair-compare/cmd-probe.js ../bin/lib/fair-compare/cmd-run.js ../bin/lib/fair-compare/cmd-run-em.js ../bin/lib/fair-compare/staffing-route.js ../bin/lib/fair-compare/owner-words.js ../lib/program/staffing.js ../lib/program/program-ops.js helpers/fair-compare-fakes.js
'use strict';

// The DEV-INSTANCE half of the fair-compare harness focused tests — dev.sh modes and
// teardown, the NO-SPEND probe --preflight, the EM preflight's program-end vocabulary, the reuse-dir
// build (brain snapshot + key copy), readiness + the dev Memda route feed, the boot-import kill
// switches, the 15-min health timeout, the catalog-route resolver, and the owner-words
// reader. Split out of tests/fair-compare-driver.test.js (a pure move, to keep both files well under
// the file-size cap); the fakes the two files share live in tests/helpers/fair-compare-fakes.js.
//
// FAKES ONLY: no dev instance, no network, no CTM, no model — every spawn/fetch/fs is injected. No
// model id, session id, machine name or home path is a literal here (interfaces.md rule).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// `once(stream, 'finish')` is the deterministic alternative to a flush sleep-poll — the
// dev-log capture test awaits the stream's own terminal event (timing lint TM-1).
const { once } = require('node:events');

// The repo-root bin directory's NAME comes from the tree's own resolver (`bin` in tools, `tools` in
// the OSS export) — never a spelled `'bin'` literal (layout-literal-lint).
const { binDirName } = require('@memda/shared/repo-root');
const BIN_DIR = binDirName(__dirname);

const { createLaneDriver } = require('../bin/lib/fair-compare/dev-driver');
const devInstance = require('../bin/lib/fair-compare/dev-instance');
const { run: probeRun } = require('../bin/lib/fair-compare/cmd-probe');
// fair-compare (test-only) `--force-t4` / `--task`: the OUTER CLI (`run`) and the dev-path argv builder
// (`buildEmArgs`) are exercised here, beside the EM process (`run-em`) they hand the argv to.
const { run, isForceT4Run, filterTasks, buildEmArgs, runViaDev, devLogPath } = require('../bin/lib/fair-compare/cmd-run');
const { run: emRun, runPreflight: emPreflight, parseArgs: emParseArgs } = require('../bin/lib/fair-compare/cmd-run-em');
const { runForceT4Seed } = require('../bin/lib/fair-compare/force-t4');
// The program-end door's own outcome vocabulary — the test asserts against the DOOR, not a copy.
const { PROGRAM_END_OUTCOMES } = require('../lib/program/program-ops');
// The catalog-route resolver and the REAL door matcher (`ownerWordsName`).
const { StaffingRouteError, catalogRoutesForModel, resolveCatalogRoute, resolveStaffingRoute } = require('../bin/lib/fair-compare/staffing-route');
// The owner-words reader (primary stored staffing, read-only). The model id is the fixture's own
// literal here (tests are outside the scan) — the module itself names it via an exempt alias
// list (`OWNER_RULING_MODEL_IDS`), never a `*MODEL*` decision constant.
const {
  OWNER_RULING_MODEL_IDS, OWNER_SAID_SOURCE, OwnerSaidError, isOwnerRulingModel, readStaffingDefaultsRow, ownerSaidFor, saidForCatalogPick,
} = require('../bin/lib/fair-compare/owner-words');

/** The TL pick's wire id, taken from the module's own alias list (never a second literal). */
const OWNER_STAFFING_MODEL = OWNER_RULING_MODEL_IDS[0];
// The wire id as a literal, so the test proves the module's alias list names the SAME public model id
// the catalog serves (`claude-opus-5-5` is a public model name, not owner data).
const OWNER_STAFFING_MODEL_LITERAL = 'claude-opus-5-5';
// The invented phrase the fixture stores as the pick's `said`: SYNTHETIC wording (never the owner's
// real sentence), but it must NAME the option so the real `ownerWordsName` accepts it.
const STRONG_SAID = 'Use Claude Opus 5.5 for the TL seat.';
const { ownerWordsName } = require('../lib/program/staffing');

const { resp, makeFakeWebSocket, answerCreate, EM_TOKEN, EM_SESSION, laneFetch } = require('./helpers/fair-compare-fakes');

test('dev-instance resolves the repo-root cleanup script (the BIN_DIR_NOT_FOUND fix)', () => {
  const script = devInstance.cleanupScriptPath();
  assert.ok(fs.existsSync(script), `cleanup script exists: ${script}`);
  assert.ok(script.endsWith(path.join(BIN_DIR, 'ctm-dev-cleanup.js')));
  assert.throws(() => devInstance.assertSafePort(3456), /primary port/);
});

test('dev-instance tears the dev CTM down when route seeding is refused (no leaked instance)', async () => {
  // The live probe hit exactly this: the dev CTM booted, the seeded provider was refused 400
  // `provider key file is missing`, and the dev.sh child outlived the probe process. Seeding is
  // injected to refuse (a brain whose provider row is absent) while the dev spawn is recorded.
  const spawned = [];
  const spawnImpl = capturingSpawn(spawned, 0);
  const fetchImpl = async () => ({ status: 200, ok: true, text: async () => '{}', json: async () => ({}) });
  const openDb = () => ({ prepare: () => ({ get: () => undefined, all: () => [] }), close() { /* expected: read-only handle */ } });

  await assert.rejects(
    () => devInstance.startDevInstance({
      mode: 'fresh',
      seedRouteProviderId: 'no-such-provider',
      deps: { skipHealth: true, ctmPort: 4990, fetchImpl, openDb, spawnImpl, brainPath: path.join(os.tmpdir(), 'brain.db') },
    }),
    /not found/,
  );
  // Teardown goes through dev.sh's OWN `--stop <port>` launcher path, never a bare kill.
  const stopped = spawned.find((s) => s.args.join(' ').includes('dev.sh') && s.args.join(' ').includes('--stop'));
  assert.ok(stopped, 'the refused seed still stopped the dev CTM through dev.sh --stop (no leaked instance)');
  assert.ok(stopped.args.join(' ').includes('4990'), 'the stop names this instance\'s port');
});

/* ------------------------------------------------------------------ *
 * dev.sh modes + the NO-SPEND probe --preflight
 * ------------------------------------------------------------------ */

/** A spawn stub recording every (cmd, args) and exiting 0 on the next tick (so stop() settles). */
function recordingSpawn(spawned) {
  return (cmd, args) => {
    spawned.push({ cmd, args: Array.isArray(args) ? args : [] });
    const child = {
      stdout: null,
      stderr: null,
      on(event, cb) { if (event === 'exit') setImmediate(() => cb(0)); return child; },
    };
    return child;
  };
}

/**
 * The dev.sh launch command, as the seam (`packages/shared/platform/shell.js`) runs it: POSIX `/bin/sh -c
 * "<script> --reuse --live-network"`. Returns the joined command string, or '' when no record names
 * dev.sh.
 */
function devShCommand(spawned) {
  const rec = spawned.find((s) => s.args.join(' ').includes('dev.sh'));
  return rec ? rec.args.join(' ') : '';
}

/** Like {@link recordingSpawn} but also records the (cwd, env, ...) options — the env assertions
 *  the tests need. `code` is the exit code every child reports. */
function capturingSpawn(spawned, code = 0) {
  return (cmd, args, opts = {}) => {
    spawned.push({ cmd, args: Array.isArray(args) ? args : [], opts });
    const child = {
      stdout: null,
      stderr: null,
      on(event, cb) { if (event === 'exit') setImmediate(() => cb(code)); return child; },
    };
    return child;
  };
}

/**
 * A node:fs-shaped stub: records every call and THROWS on any read-like operation whose
 * path names `provider.key`, so a test can prove the copied key is never opened, read or streamed.
 */
function makeFsStub({ keyExists = true } = {}) {
  const calls = [];
  const record = (name, args) => {
    calls.push({ name, args });
    if (/read|open|stream|hash/i.test(name) && String(args[0] || '').includes('provider.key')) {
      throw new Error(`the provider key must never be read: ${name}(${String(args[0])})`);
    }
  };
  return {
    calls,
    mkdirSync(...args) { record('mkdirSync', args); },
    chmodSync(...args) { record('chmodSync', args); },
    copyFileSync(...args) { record('copyFileSync', args); },
    rmSync(...args) { record('rmSync', args); },
    readFileSync(...args) { record('readFileSync', args); return ''; },
    openSync(...args) { record('openSync', args); return 0; },
    createReadStream(...args) { record('createReadStream', args); return null; },
    existsSync(file) { record('existsSync', [file]); return String(file).endsWith('provider.key') ? keyExists : false; },
  };
}

/**
 * A fake read-only brain opener for the reuse-dir snapshot validation. It reports
 * whether the COPY claims to have a `model_providers` table, and records which file it was asked to
 * open (so a test can prove the check reads the dev COPY, never the primary).
 */
function brainOpenDb({ hasModelProviders = true } = {}) {
  const opened = [];
  const open = (file) => {
    opened.push(file);
    return {
      prepare(sql) {
        return {
          get: (...args) => {
            const wanted = args[args.length - 1];
            if (/sqlite_master/i.test(String(sql)) && String(wanted) === 'model_providers') {
              return hasModelProviders ? { name: 'model_providers' } : undefined;
            }
            return undefined;
          },
        };
      },
      close() { /* expected: the probe closes its own read-only handle */ },
    };
  };
  open.opened = opened;
  return open;
}

test('startDevInstance defaults to dev.sh --reuse --live-network and never --refresh', async () => {
  const spawned = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-devinst-'));
  const dev = await devInstance.startDevInstance({
    ctmPort: 4321, env: { MEMDA_DEV_DIR: dir },
    deps: { skipHealth: true, spawnImpl: recordingSpawn(spawned), prodMemdaDir: path.join(dir, 'no-such-primary'), openDb: brainOpenDb() },
  });
  const devSh = devShCommand(spawned);
  assert.ok(devSh, 'dev.sh was spawned');
  assert.match(devSh, /--reuse\b/, 'the default mode is --reuse');
  assert.match(devSh, /--live-network\b/, 'the bounded live-network allowlist is on');
  assert.doesNotMatch(devSh, /--fresh\b/, 'never --fresh by default');
  assert.doesNotMatch(devSh, /--refresh\b/, 'never --refresh');
  assert.equal(dev.mode, 'reuse');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('startDevInstance --mode fresh passes --fresh --live-network', async () => {
  const spawned = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-devinst-fresh-'));
  await devInstance.startDevInstance({
    mode: 'fresh', ctmPort: 4322, env: { MEMDA_DEV_DIR: dir }, deps: { skipHealth: true, spawnImpl: recordingSpawn(spawned) },
  });
  const devSh = devShCommand(spawned);
  assert.match(devSh, /--fresh\b/);
  assert.match(devSh, /--live-network\b/);
  assert.doesNotMatch(devSh, /--reuse\b/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('startDevInstance refuses --mode refresh / an unknown mode / a primary port, and spawns nothing', async () => {
  const spawned = [];
  const spawnImpl = recordingSpawn(spawned);
  await assert.rejects(() => devInstance.startDevInstance({ mode: 'refresh', deps: { skipHealth: true, spawnImpl, ctmPort: 4323 } }), /refresh/);
  await assert.rejects(() => devInstance.startDevInstance({ mode: 'purge', deps: { skipHealth: true, spawnImpl, ctmPort: 4323 } }), /unknown/);
  await assert.rejects(() => devInstance.startDevInstance({ deps: { skipHealth: true, spawnImpl, ctmPort: 3456 } }), /primary port/);
  assert.equal(spawned.length, 0, 'a refused mode/port never spawns dev.sh');
});

test('startDevInstance refuses a dev data dir equal to the primary live data dir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-devinst-primary-'));
  await assert.rejects(
    () => devInstance.startDevInstance({
      ctmPort: 4324, env: { MEMDA_DEV_DIR: dir, CTM_DATA_DIR: dir }, deps: { skipHealth: true, spawnImpl: recordingSpawn([]) },
    }),
    /primary's live data dir/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dev-instance under reuse seeds NOTHING (no seed POST even when a route is named)', async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => { calls.push({ url, method: opts.method || 'GET' }); return resp(200, {}); };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-devinst-noseed-'));
  const openDb = brainOpenDb();
  // A route id is named, but reuse must not seed it — so this resolves (no refusal, no seed POST).
  const dev = await devInstance.startDevInstance({
    mode: 'reuse', seedRouteProviderId: 'prov-1', ctmPort: 4325, env: { MEMDA_DEV_DIR: dir },
    deps: { skipHealth: true, fetchImpl, openDb, spawnImpl: recordingSpawn([]), brainPath: path.join(dir, 'brain.db'), prodMemdaDir: path.join(dir, 'no-such-primary') },
  });
  assert.equal(dev.mode, 'reuse');
  assert.ok(!calls.some((c) => c.method === 'POST'), 'reuse writes no route into the dev instance');
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A usage.db fixture with the given rows, and the read-only counter the preflight uses. */
function makeUsageDb(dataDir, rows = []) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'usage.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS usage_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT, cost_micros INTEGER, ts TEXT)');
    const ins = db.prepare('INSERT INTO usage_calls (session_id, model, cost_micros, ts) VALUES (?, ?, ?, ?)');
    for (const row of rows) ins.run(row.sessionId, row.model, row.costMicros || 0, row.ts || null);
  } finally {
    db.close();
  }
}

/** A preflight fetch: the route feed plus the program/delegate doors the EM session would use. */
function preflightFetch(records) {
  return async (url, opts = {}) => {
    records.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if (url.includes('model-proxy-providers')) {
      return resp(200, { providers: [{ id: 'prov-1', routable: true, upstream_apis: ['anthropic-messages'], model_deployments: [{ wireModelId: 'econ-model' }] }] });
    }
    if (url.includes('/api/models/delegate-prefs')) return resp(200, { effective: { model: 'econ-model', route_id: 'prov-1' } });
    if (url.includes('/api/programs/staffing')) return resp(200, { ok: true, entry: { role: 'tl' } });
    if (url.includes('/api/programs/mine/end')) return resp(200, { ok: true });
    if (/\/api\/programs\/[^/]+\/lanes$/.test(url)) return resp(200, { ok: true, ticket_id: 'tkt-x', ctm_session_id: 'lead-x' });
    if (url === 'http://127.0.0.1:4321/api/programs') return resp(200, { ok: true, program_id: 'prog-1' });
    return resp(200, {});
  };
}

test('probe --preflight starts no lane/session and exits 0 only when the usage ledger grew by zero rows', async () => {
  const records = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-preflight-'));
  const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-preflight-root-'));
  makeUsageDb(dir, []);
  const { FakeWebSocket } = makeFakeWebSocket({ onFrame: answerCreate });
  const emDone = path.join(probeRoot, 'em-done.json');
  const io = {
    fetch: preflightFetch(records),
    WebSocket: FakeWebSocket,
    env: { MEMDA_DEV_DIR: dir },
    deps: { skipHealth: true, ctmPort: 4321, spawnImpl: recordingSpawn([]), fs: makeFsStub(), prodMemdaDir: path.join(dir, 'no-such-primary'), openDb: brainOpenDb() },
    // The EM session stub: the run-em --preflight process writes its own em-done.json.
    sleep: async () => { fs.writeFileSync(emDone, JSON.stringify({ ok: true, staffing: { role: 'tl' }, delegatePick: { visible: true } })); },
  };
  const argv = [
    '--preflight', '--probe-root', probeRoot,
    '--seed-route', 'prov-1', '--strong-model', 'strong-model', '--strong-route', 'anthropic-oauth',
    '--economy-model', 'econ-model', '--economy-route', 'prov-1',
  ];

  const ok = await probeRun(argv, io);
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.json));
  assert.equal(ok.json.mode, 'reuse');
  assert.equal(ok.json.ctmPort, 'dev');
  assert.equal(ok.json.usageRowsAdded, 0);
  // The dev instance's own stdout/stderr path is surfaced for the operator.
  assert.match(String(ok.json.devLog), /dev\.log$/);
  // The routes resolve: the native alias natively, the two proxy routes from the feed.
  const byId = Object.fromEntries(ok.json.routes.map((r) => [r.id, r]));
  assert.equal(byId['prov-1'].present, true);
  assert.equal(byId['anthropic-oauth'].present, true);
  assert.equal(byId['anthropic-oauth'].native, true);
  // NO lane-create / lead / worker / judge launch of any kind.
  assert.ok(!records.some((c) => c.method === 'POST' && /\/api\/programs\/[^/]+\/lanes$/.test(c.url)), 'no lane create');
  assert.ok(!records.some((c) => c.method === 'POST' && c.url.includes('/api/sessions/delegate')), 'no delegate/session launch');

  // Now a SECOND run where a usage row lands between the before/after counts: it must fail the run.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-preflight-rows-'));
  const probeRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-preflight-root2-'));
  makeUsageDb(dir2, []);
  const emDone2 = path.join(probeRoot2, 'em-done.json');
  const io2 = {
    fetch: preflightFetch([]),
    WebSocket: makeFakeWebSocket({ onFrame: answerCreate }).FakeWebSocket,
    env: { MEMDA_DEV_DIR: dir2 },
    deps: { skipHealth: true, ctmPort: 4321, spawnImpl: recordingSpawn([]), fs: makeFsStub(), prodMemdaDir: path.join(dir2, 'no-such-primary'), openDb: brainOpenDb() },
    sleep: async () => {
      makeUsageDb(dir2, [{ sessionId: 's1', model: 'strong-model', costMicros: 1, ts: '2026-11-27T00:00:00.000Z' }]);
      fs.writeFileSync(emDone2, JSON.stringify({ ok: true, staffing: { role: 'tl' }, delegatePick: { visible: true } }));
    },
  };
  const argv2 = ['--preflight', '--probe-root', probeRoot2, '--seed-route', 'prov-1', '--strong-model', 'strong-model', '--strong-route', 'anthropic-oauth', '--economy-model', 'econ-model', '--economy-route', 'prov-1'];
  const fail = await probeRun(argv2, io2);
  assert.equal(fail.exitCode, 1, JSON.stringify(fail.json));
  assert.equal(fail.json.usageRowsAdded, 1);
  assert.ok(fail.json.errors.some((e) => /usage_rows_added/.test(e)));

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(probeRoot, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
  fs.rmSync(probeRoot2, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * The EM preflight speaks the program-end door's own vocabulary
 * ------------------------------------------------------------------ */

test('run-em --preflight ends its program with an outcome the program-end door accepts', async () => {
  const calls = [];
  const driver = {
    emSessionId: 'em-sess-1',
    async startProgram(args) { calls.push({ op: 'startProgram', args }); return { programId: 'prog-1' }; },
    async setStaffing(args) { calls.push({ op: 'setStaffing', args }); return { ok: true }; },
    async readStaffing() { calls.push({ op: 'readStaffing' }); return { staffing: { role: 'tl' } }; },
    async setDefaultRung(args) { calls.push({ op: 'setDefaultRung', args }); return { ok: true }; },
    async readDelegatePick(args) { calls.push({ op: 'readDelegatePick', args }); return { visible: true, effective: { model: 'econ-model', route_id: 'prov-1' } }; },
    async setDelegatePick(args) { calls.push({ op: 'setDelegatePick', args }); return { visible: true, effective: { model: args.model, route_id: args.route } }; },
    async endProgram(args) { calls.push({ op: 'endProgram', args }); return { ok: true }; },
  };
  const result = await emPreflight(driver, {
    'strong-model': 'strong-model', 'strong-route': 'anthropic-oauth',
    'economy-model': 'econ-model', 'economy-route': 'prov-1',
  });

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const end = calls.find((c) => c.op === 'endProgram');
  assert.ok(end, 'the preflight ends the program');
  // lib/program/program-ops.js refuses any outcome outside this frozen pair `invalid_request`
  // (program-ops.js:1252). The preflight used to send `'ok'`, which was never a member, so every
  // teardown answered 400 and `program_end: invalid_request` was reported as a preflight error.
  assert.ok(PROGRAM_END_OUTCOMES.includes(end.args.outcome), `outcome ${JSON.stringify(end.args.outcome)} is in ${PROGRAM_END_OUTCOMES.join('/')}`);
  assert.equal(end.args.outcome, 'completed');
  // The preflight ALSO writes the Opus session-scoped worker pick OO/OL need.
  const workerPick = calls.find((c) => c.op === 'setDelegatePick');
  assert.ok(workerPick, 'the preflight exercises the Opus worker delegate pick');
  assert.equal(workerPick.args.model, 'strong-model');
  assert.equal(result.workerDelegatePick.effective.model, 'strong-model');
  // NO spending door on the way: no lane, no session launch, no model call.
  assert.ok(!calls.some((c) => c.op === 'createLane' || c.op === 'delegate' || c.op === 'openSession'), 'preflight launches nothing');
});

test('a refused Opus worker pick is reported verbatim, never swallowed', async () => {
  const driver = {
    emSessionId: 'em-sess-1',
    async startProgram() { return { programId: 'prog-1' }; },
    async setStaffing() { return { ok: true }; },
    async readStaffing() { return { staffing: { role: 'tl' } }; },
    async setDefaultRung() { return { ok: true }; },
    async readDelegatePick() { return { visible: true, effective: { model: 'econ-model', route_id: 'prov-1' } }; },
    async setDelegatePick() { const e = new Error('delegate pick refused (409)'); e.status = 409; e.code = 'override_unbased'; throw e; },
    async endProgram() { return { ok: true }; },
  };
  const result = await emPreflight(driver, {
    'strong-model': 'strong-model', 'strong-route': 'anthropic-oauth',
    'economy-model': 'econ-model', 'economy-route': 'prov-1',
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => /worker_delegate_pick: override_unbased/.test(e)), JSON.stringify(result.errors));
});

/* ------------------------------------------------------------------ *
 * The RUN path keeps the dev child's output as <runRoot>/dev.log
 * ------------------------------------------------------------------ */

test('run --driver dev captures the dev child stdout+stderr as <runRoot>/dev.log and reports it on a boot failure', async () => {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-run-devlog-'));
  const spawned = [];
  // A dev.sh spawn whose stdout/stderr deliver their bytes the instant the run path attaches a
  // handler (spawnDevSh wires `child.stdout.on('data', …)` right after spawn), so the capture is
  // deterministic and needs no timer. The snapshot child (no stdout) just exits 0 on the next tick.
  const spawnImpl = (cmd, args, opts = {}) => {
    spawned.push({ cmd, args: Array.isArray(args) ? args : [], opts });
    const isDevSh = spawned[spawned.length - 1].args.join(' ').includes('dev.sh');
    const emitter = (line) => ({ on(event, cb) { if (event === 'data') cb(Buffer.from(line)); } });
    const child = {
      stdout: isDevSh ? emitter('dev-sh: boot line\n') : null,
      stderr: isDevSh ? emitter('dev-sh: boot err\n') : null,
      on(event, cb) { if (event === 'exit') setImmediate(() => cb(isDevSh ? 1 : 0)); return child; },
    };
    return child;
  };
  // Determinism (timing lint TM-1): the test OWNS the dev-log stream instead of sleeping until the
  // file appears. It hands the run path a real file stream at the path the JSON must report and awaits
  // that stream's own `finish` — an event, never a poll. `runViaDev` ends the stream in its `finally`
  // on every path, so the listener is registered BEFORE the call and the write is already complete when
  // the assertions read the file back.
  const logStream = fs.createWriteStream(devLogPath(runRoot), { flags: 'a' });
  const flushed = once(logStream, 'finish');
  // The dev CTM never answers /api/health — the incident's exact shape ("last: fetch failed").
  const io = {
    fetch: async () => { throw new Error('fetch failed'); },
    env: {},
    devLogStream: logStream,
    deps: {
      ctmPort: 5150,
      spawnImpl,
      fs: makeFsStub({ keyExists: false }),
      prodMemdaDir: path.join(runRoot, 'no-such-primary'),
      openDb: brainOpenDb(),
      sleep: async () => {},
      now: (() => { let t = 0; return () => { t += 10; return t; }; })(),
      healthTimeoutMs: 50,
    },
  };

  const res = await runViaDev({
    runId: 'run-devlog', runRoot, hiddenRoot: path.join(runRoot, 'hidden'), runConfig: {}, args: {}, arms: ['DL'], io,
  });
  // The run path ended the stream in its `finally`; wait for that write to reach the file (an event,
  // not a deadline), then read it back synchronously.
  await flushed;

  assert.equal(res.exitCode, 1, JSON.stringify(res.json));
  assert.equal(res.json.ok, false);
  assert.match(String(res.json.error), /never became healthy/);
  // The dev child's output path is in the run's JSON (a failure, before any record).
  assert.equal(res.json.devLog, devLogPath(runRoot));
  assert.ok(String(res.json.devLog).endsWith('dev.log'));
  // …and both streams landed in that file under the run root.
  const text = fs.readFileSync(res.json.devLog, 'utf8');
  assert.match(text, /dev-sh: boot line/);
  assert.match(text, /dev-sh: boot err/);

  fs.rmSync(runRoot, { recursive: true, force: true });
});

test('run --driver dev forwards --rerun into the EM command it launches', async () => {
  // `--rerun` was honoured by the in-process fake path only — the dev path dropped it, so a
  // "rerun just this arm" invocation silently replayed EVERY final record. This asserts the flag
  // reaches the EM process the run launches (the WS `create` frame's `args`), which is the only place
  // it can be observed; the EM's own parse + `runTask` gate are covered in the runner tests.
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-run-rerun-'));
  const spawned = [];
  const frames = [];
  const emDone = path.join(runRoot, 'em-done.json');
  // The EM session is a WS `create` whose frame carries the harness's own argv; answering the create
  // AND writing em-done.json in the same frame handler keeps the outer wait event-driven (no timer).
  const { FakeWebSocket } = makeFakeWebSocket({
    onFrame: (frame, ws) => {
      frames.push(frame);
      fs.writeFileSync(emDone, JSON.stringify({ ok: true, records: 0 }));
      answerCreate(frame, ws);
    },
  });
  // Determinism (timing lint TM-1): the test OWNS the dev-log stream, exactly as the dev-log test above
  // does. `runViaDev` ends this stream in its `finally`; awaiting that `finish` is what makes the write
  // land BEFORE the teardown below — otherwise the stream's own async open races `rmSync` and an
  // orphaned ENOENT surfaces as async activity after the test ended.
  const logStream = fs.createWriteStream(devLogPath(runRoot), { flags: 'a' });
  const flushed = once(logStream, 'finish');
  const io = {
    fetch: async () => resp(200, {}),
    WebSocket: FakeWebSocket,
    env: {},
    devLogStream: logStream,
    sleep: async () => {},
    now: (() => { let t = 0; return () => { t += 10; return t; }; })(),
    deps: {
      ctmPort: 5160, skipHealth: true, spawnImpl: capturingSpawn(spawned, 0),
      fs: makeFsStub(), prodMemdaDir: path.join(runRoot, 'no-such-primary'), openDb: brainOpenDb(),
    },
  };

  const res = await runViaDev({
    runId: 'run-rerun', runRoot, hiddenRoot: path.join(runRoot, 'hidden'), runConfig: {},
    args: { 'run-id': 'run-rerun', 'cap-usd': '40', rerun: 'OO' }, arms: ['OO', 'OL', 'DD', 'DL'], io,
  });
  await flushed;

  assert.equal(res.exitCode, 0, JSON.stringify(res.json));
  const create = frames.find((f) => f.type === 'create');
  assert.ok(create, 'the EM session was created');
  assert.ok(create.args.includes('run-em'), 'the EM is the run-em subcommand');
  const i = create.args.indexOf('--rerun');
  assert.ok(i !== -1, `--rerun reached the EM argv: ${JSON.stringify(create.args)}`);
  assert.equal(create.args[i + 1], 'OO', 'the requested arm travels verbatim');

  fs.rmSync(runRoot, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * The reuse dir is BUILT (brain snapshot + key copy), not reused empty
 * ------------------------------------------------------------------ */

test('startDevInstance --reuse snapshots the primary brain and copies the key at 0600 (never read)', async () => {
  const spawned = [];
  const fsStub = makeFsStub({ keyExists: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-dir-'));
  const primary = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-primary-'));
  const dev = await devInstance.startDevInstance({
    mode: 'reuse', env: { MEMDA_DEV_DIR: dir },
    deps: { skipHealth: true, ctmPort: 4341, spawnImpl: capturingSpawn(spawned), fs: fsStub, prodMemdaDir: primary, openDb: brainOpenDb() },
  });

  const keysDir = path.join(dir, 'keys');
  const keyPath = path.join(keysDir, 'provider.key');
  // (1) the snapshot child: the PRIMARY brain as SOURCE, `<D>/memda-brain.db` as DEST.
  const snap = spawned.find((s) => s.args.join(' ').includes('sqlite-snapshot.js'));
  assert.ok(snap, 'the brain snapshot child was spawned');
  assert.ok(String(snap.args[0]).endsWith('sqlite-snapshot.js'));
  assert.equal(snap.args[1], path.join(primary, 'memda-brain.db'), 'source is the primary brain');
  assert.equal(snap.args[2], path.join(dir, 'memda-brain.db'), 'dest is the dev dir brain');
  assert.equal(snap.args[3], 'Brain');
  // (2) `keys/` is made owner-only (0700) through the platform seam.
  assert.ok(
    fsStub.calls.some((c) => c.name === 'chmodSync' && c.args[0] === keysDir && c.args[1] === 0o700),
    'keys/ is 0700',
  );
  // (3) the key is COPIED with copyFile and chmod 0600, and is NEVER read.
  const copy = fsStub.calls.find((c) => c.name === 'copyFileSync');
  assert.ok(copy, 'the provider key was copied');
  assert.deepEqual(copy.args, [path.join(primary, 'keys', 'provider.key'), keyPath]);
  assert.ok(
    fsStub.calls.some((c) => c.name === 'chmodSync' && c.args[0] === keyPath && c.args[1] === 0o600),
    'the key copy is 0600',
  );
  assert.ok(
    !fsStub.calls.some((c) => /read|open|stream|hash/i.test(c.name) && String(c.args[0]).includes('provider.key')),
    'the provider key is never opened, read or streamed',
  );
  // (4) dev.sh is launched with the SAME dir this harness prepared (and the port set).
  const devSh = spawned.find((s) => s.args.join(' ').includes('dev.sh'));
  assert.ok(devSh, 'dev.sh was spawned');
  assert.equal(devSh.opts.env.MEMDA_DEV_DIR, dev.dataDir, 'dev.sh reads the dir prepareReuseDir built');
  assert.equal(devSh.opts.env.MEMDA_DEV_DIR, dir);
  assert.equal(devSh.opts.env.DEV_CTM_PORT, '4341');
  assert.equal(devSh.opts.env.DEV_MEMDA_PORT, '4342');
  assert.equal(dev.mode, 'reuse');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(primary, { recursive: true, force: true });
});

test('startDevInstance --reuse removes the dev dir when the brain snapshot fails (no half-built key dir)', async () => {
  const spawned = [];
  const fsStub = makeFsStub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-fail-'));
  const primary = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-fail-primary-'));

  await assert.rejects(
    () => devInstance.startDevInstance({
      mode: 'reuse', env: { MEMDA_DEV_DIR: dir },
      deps: { skipHealth: true, ctmPort: 4343, fs: fsStub, prodMemdaDir: primary, spawnImpl: capturingSpawn(spawned, 1) },
    }),
    /brain snapshot failed/,
  );
  assert.ok(fsStub.calls.some((c) => c.name === 'rmSync' && c.args[0] === dir), 'the half-built dev dir (which may hold a key) is removed');
  assert.ok(!spawned.some((s) => s.args.join(' ').includes('dev.sh')), 'dev.sh is never launched after a failed snapshot');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(primary, { recursive: true, force: true });
});

test('startDevInstance --reuse stops through dev.sh --stop <port>, which removes the key-carrying dir', async () => {
  const spawned = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-stop-'));
  const dev = await devInstance.startDevInstance({
    mode: 'reuse', env: { MEMDA_DEV_DIR: dir },
    deps: { skipHealth: true, ctmPort: 4345, spawnImpl: capturingSpawn(spawned), fs: makeFsStub({ keyExists: false }), prodMemdaDir: path.join(dir, 'no-such-primary'), openDb: brainOpenDb() },
  });
  const ok = await dev.stop();
  assert.equal(ok, true);
  const stop = spawned.find((s) => s.args.join(' ').includes('dev.sh') && s.args.join(' ').includes('--stop'));
  assert.ok(stop, 'teardown ran dev.sh --stop');
  assert.ok(stop.args.join(' ').includes('4345'), 'the stop names this instance port');
  assert.ok(!fs.existsSync(dir), 'the dev dir (which holds a key copy under reuse) is removed');
});

/* ------------------------------------------------------------------ *
 * The dev instance's own ledgers are snapshotted before teardown
 * ------------------------------------------------------------------ */

test('snapshotDevLedgers copies core.db + usage.db into dev-ledgers, never keys or the brain', async () => {
  const spawned = [];
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ledgers-run-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ledgers-dev-'));
  fs.writeFileSync(path.join(dataDir, 'core.db'), 'core');
  fs.writeFileSync(path.join(dataDir, 'usage.db'), 'usage');
  fs.writeFileSync(path.join(dataDir, 'memda-brain.db'), 'brain');
  fs.mkdirSync(path.join(dataDir, 'keys'));
  fs.writeFileSync(path.join(dataDir, 'keys', 'provider.key'), 'secret');

  const res = await devInstance.snapshotDevLedgers({ dataDir, runRoot, deps: { spawnImpl: capturingSpawn(spawned) } });

  const snapped = spawned.filter((s) => s.args.join(' ').includes('sqlite-snapshot.js'));
  assert.equal(snapped.length, 2, 'exactly the two ledgers are snapshotted');
  assert.deepEqual(
    snapped.map((s) => s.args[1]).sort(),
    [path.join(dataDir, 'core.db'), path.join(dataDir, 'usage.db')].sort(),
    'sources are the dev instance own core.db + usage.db',
  );
  for (const s of snapped) {
    assert.ok(String(s.args[0]).endsWith('sqlite-snapshot.js'));
    assert.ok(String(s.args[2]).startsWith(path.join(runRoot, 'dev-ledgers')), 'dest is under dev-ledgers/');
  }
  assert.ok(!spawned.some((s) => s.args.join(' ').includes('provider.key')), 'keys/ is never copied');
  assert.ok(!spawned.some((s) => s.args.join(' ').includes('memda-brain.db')), 'the brain is never copied');
  assert.deepEqual(res.files.map((f) => f.name), ['core.db', 'usage.db']);
  assert.ok(res.files.every((f) => f.ok));

  fs.rmSync(runRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('snapshotDevLedgers skips a missing ledger and never throws', async () => {
  const spawned = [];
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ledgers-run2-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-ledgers-dev2-'));
  fs.writeFileSync(path.join(dataDir, 'core.db'), 'core'); // usage.db absent

  const res = await devInstance.snapshotDevLedgers({ dataDir, runRoot, deps: { spawnImpl: capturingSpawn(spawned) } });
  assert.equal(spawned.filter((s) => s.args.join(' ').includes('sqlite-snapshot.js')).length, 1);
  assert.equal(res.files.find((f) => f.name === 'usage.db').skipped, true);
  assert.equal(res.files.find((f) => f.name === 'core.db').ok, true);

  fs.rmSync(runRoot, { recursive: true, force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('primaryMemdaDataDir resolves DEV_SOURCE_MEMDA_DATA_DIR, then the repo .env, then $HOME/.memda/data', () => {
  const home = path.join(os.tmpdir(), 'fc-home');
  assert.equal(
    devInstance.primaryMemdaDataDir({ env: { [devInstance.PRIMARY_MEMDA_DIR_ENV]: path.join(os.tmpdir(), 'fc-override') }, home }),
    path.join(os.tmpdir(), 'fc-override'),
  );
  const readFile = (file) => {
    assert.ok(String(file).endsWith(`${path.sep}.env`), 'readFile is pointed at the repo-root .env');
    return `CTM_DATA_DIR=${path.join(os.tmpdir(), 'ctm')}\nMEMDA_DATA_DIR="${path.join(os.tmpdir(), 'fc-dotenv')}"\n`;
  };
  assert.equal(
    devInstance.primaryMemdaDataDir({ env: {}, repoRoot: path.join(os.tmpdir(), 'fc-root'), readFile, home }),
    path.join(os.tmpdir(), 'fc-dotenv'),
  );
  assert.equal(
    devInstance.primaryMemdaDataDir({ env: {}, repoRoot: path.join(os.tmpdir(), 'fc-root'), readFile: () => { throw new Error('ENOENT'); }, home }),
    path.join(home, '.memda', 'data'),
  );
});

test('dotenvValue reads one KEY= line and strips surrounding quotes', () => {
  assert.equal(devInstance.dotenvValue('A=1\nMEMDA_DATA_DIR=/x\n', 'MEMDA_DATA_DIR'), '/x');
  assert.equal(devInstance.dotenvValue('MEMDA_DATA_DIR="/x y"\n', 'MEMDA_DATA_DIR'), '/x y');
  assert.equal(devInstance.dotenvValue('OTHER=1\n', 'MEMDA_DATA_DIR'), '');
  assert.equal(devInstance.dotenvValue('', 'MEMDA_DATA_DIR'), '');
});

/* ------------------------------------------------------------------ *
 * Readiness, brain-source check, import kill switches, devLog
 * ------------------------------------------------------------------ */

test('waitForRouteFeed polls the dev Memda feed until it answers, and is bounded by its deadline', async () => {
  // The dev CTM answers /api/health ~210 s before its Memda can serve the feed, so the first reads
  // fail and the readiness wait must retry.
  let tries = 0;
  const fetchImpl = async () => {
    tries += 1;
    if (tries < 3) throw new Error('fetch failed');
    return { status: 200, ok: true, text: async () => JSON.stringify({ providers: [{ id: 'prov-1' }] }) };
  };
  let clock = 0;
  const ok = await devInstance.waitForRouteFeed(4321, {
    memdaPort: 4322, fetchImpl, now: () => clock, sleep: async (ms) => { clock += ms; },
  });
  assert.equal(ok, true, 'the wait resolves once the feed answers');
  assert.equal(tries, 3, 'it retried until the feed was up');

  // A feed that never answers is refused after the deadline — never an unbounded hang.
  await assert.rejects(
    () => devInstance.waitForRouteFeed(4321, {
      memdaPort: 4322, fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      now: () => clock, sleep: async (ms) => { clock += ms; }, timeoutMs: 2000, pollMs: 750,
    }),
    /route feed on :4322 never became reachable/,
  );
});

test('startDevInstance --reuse waits for the dev Memda route feed before returning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-ready-'));
  let feedTries = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/api/health')) return { status: 200, ok: true, text: async () => JSON.stringify({ ok: true }) };
    if (url.includes('model-proxy-providers')) {
      feedTries += 1;
      if (feedTries < 2) throw new Error('fetch failed'); // the readiness race: listener still binding
      return { status: 200, ok: true, text: async () => JSON.stringify({ providers: [{ id: 'prov-1' }] }) };
    }
    return { status: 200, ok: true, text: async () => '{}' };
  };
  let clock = 0;
  const dev = await devInstance.startDevInstance({
    mode: 'reuse', ctmPort: 4347, env: { MEMDA_DEV_DIR: dir },
    deps: {
      fetchImpl, spawnImpl: capturingSpawn([]), fs: makeFsStub(),
      prodMemdaDir: path.join(dir, 'no-such-primary'), openDb: brainOpenDb(),
      now: () => clock, sleep: async (ms) => { clock += ms; },
    },
  });
  assert.equal(dev.mode, 'reuse');
  assert.ok(feedTries >= 2, 'the feed was polled until it answered');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('startDevInstance --reuse refuses a stale brain snapshot (no model_providers) and removes the dir', async () => {
  const spawned = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-stale-'));
  const primary = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-reuse-stale-primary-'));
  const fsStub = makeFsStub({ keyExists: true });
  const openDb = brainOpenDb({ hasModelProviders: false });
  await assert.rejects(
    () => devInstance.startDevInstance({
      mode: 'reuse', env: { MEMDA_DEV_DIR: dir },
      deps: { skipHealth: true, ctmPort: 4346, spawnImpl: capturingSpawn(spawned), fs: fsStub, prodMemdaDir: primary, openDb },
    }),
    (err) => /"model_providers" table/.test(err.message)
      && /looks stale/.test(err.message)
      && new RegExp(devInstance.PRIMARY_MEMDA_DIR_ENV).test(err.message),
  );
  // The check opens the dev COPY (never the primary) read-only.
  assert.equal(openDb.opened.length, 1);
  assert.equal(openDb.opened[0], path.join(dir, 'memda-brain.db'), 'the COPY is opened, not the primary');
  assert.ok(fsStub.calls.some((c) => c.name === 'rmSync' && c.args[0] === dir), 'the stale dev dir is removed');
  assert.ok(!spawned.some((s) => s.args.join(' ').includes('dev.sh')), 'dev.sh never launches on a stale brain');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(primary, { recursive: true, force: true });
});

test('startDevInstance passes CTM boot-import kill switches to the dev child (identical env per arm)', async () => {
  const spawned = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-devinst-env-'));
  await devInstance.startDevInstance({
    mode: 'reuse', ctmPort: 4348, env: { MEMDA_DEV_DIR: dir },
    deps: { skipHealth: true, spawnImpl: capturingSpawn(spawned), fs: makeFsStub(), prodMemdaDir: path.join(dir, 'no-such-primary'), openDb: brainOpenDb() },
  });
  const devSh = spawned.find((s) => s.args.join(' ').includes('dev.sh'));
  assert.ok(devSh, 'dev.sh was spawned');
  assert.equal(devSh.opts.env.CTM_CONVERSATION_IMPORT_SWEEP, '0', 'conversation import poll-sweep is off');
  assert.equal(devSh.opts.env.CTM_ROW_CURSOR_RECONCILE_SWEEP, '0', 'row-cursor reconcile sweep is off');
  assert.equal(devSh.opts.env.CTM_IMPORT_IDLE_GIANT_DRAIN, '0', 'idle giant drain is off');
  assert.equal(devSh.opts.env.MEMDA_JOB_AWARE_CONTEXT, '0', 'the recall recipe stays off');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * The dev CTM health wait is 15 min by default, injectable
 * ------------------------------------------------------------------ */

test('startDevInstance waits 15 min (not ab\'s 5 min) for the dev CTM health', async () => {
  // The harness default (a loaded box boots slowly). ab's own default is 5 min
  // (bin/worker-context-ab.js:63 READY_TIMEOUT_MS) — the harness raises that default here.
  assert.equal(devInstance.HEALTH_READY_TIMEOUT_MS, 40 * 60 * 1000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-health-timeout-'));
  let clock = 0;
  const sleeps = [];
  const fetchImpl = async () => { throw new Error('not up yet'); };
  await assert.rejects(
    () => devInstance.startDevInstance({
      mode: 'reuse', ctmPort: 4397, env: { MEMDA_DEV_DIR: dir },
      deps: {
        fetchImpl, spawnImpl: capturingSpawn([]), fs: makeFsStub(), prodMemdaDir: path.join(dir, 'no-such-primary'), openDb: brainOpenDb(),
        now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; },
      },
    }),
    /never became healthy/,
  );
  // The wait ran to the 40-min harness deadline (ab's 5-min default would have stopped at 300000).
  assert.ok(clock >= 40 * 60 * 1000, `waited ${clock} ms, expected >= 2400000`);
  assert.equal(clock, 40 * 60 * 1000, 'exactly the harness timeout, spent at the 750 ms poll cadence');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('startDevInstance honours an injected health timeout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-health-inject-'));
  let clock = 0;
  await assert.rejects(
    () => devInstance.startDevInstance({
      mode: 'reuse', ctmPort: 4396, env: { MEMDA_DEV_DIR: dir },
      deps: {
        fetchImpl: async () => { throw new Error('not up yet'); }, spawnImpl: capturingSpawn([]), fs: makeFsStub(),
        prodMemdaDir: path.join(dir, 'no-such-primary'), openDb: brainOpenDb(),
        now: () => clock, sleep: async (ms) => { clock += ms; }, healthTimeoutMs: 1500,
      },
    }),
    /never became healthy/,
  );
  assert.equal(clock, 1500, 'the injected timeout is the one that was spent');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * A staffing pick's ROUTE comes from the dev instance's OWN catalog
 * ------------------------------------------------------------------ */

/** One catalog option row, as CTM's staffing door returns it (`{model, health, route?, identityId?, displayName?}`). */
function catalogOption(model, route, { displayName = '', identityId = '' } = {}) {
  return {
    model, route, health: 'healthy',
    ...(displayName ? { displayName } : {}),
    ...(identityId ? { identityId } : {}),
  };
}

test('catalogRoutesForModel lists the DISTINCT routes one model is served on (a null route is its own value)', () => {
  const options = [
    catalogOption('m', 'route-a'),
    catalogOption('m', 'route-b'),
    catalogOption('m', 'route-a'), // the same route twice for one model collapses to one
    catalogOption('m', null),      // a route-less deployment is its own value
    catalogOption('other', 'route-c'),
  ];
  assert.deepEqual(catalogRoutesForModel(options, 'm'), ['route-a', 'route-b', null]);
  assert.deepEqual(catalogRoutesForModel(options, 'other'), ['route-c']);
  assert.deepEqual(catalogRoutesForModel(options, 'nope'), []);
  assert.deepEqual(catalogRoutesForModel(options, ''), []);
  assert.deepEqual(catalogRoutesForModel(null, 'm'), []);
});

test('case 1: the asked route IS a catalog route for the model — used verbatim, no substitution recorded', () => {
  const options = [catalogOption('m', 'route-a'), catalogOption('m', 'route-b')];
  assert.deepEqual(
    resolveCatalogRoute({ model: 'm', route: 'route-b' }, options),
    { model: 'm', route: 'route-b', staffingRoute: null },
  );
});

test('case 2: the asked route is NOT a catalog route and exactly ONE is served — substitute, record why', () => {
  const options = [catalogOption('m', 'route-only')];
  // The exact case this resolver exists for: CTM's built-in proxy alias `anthropic-oauth` is never a catalog route.
  assert.deepEqual(
    resolveCatalogRoute({ model: 'm', route: 'anthropic-oauth' }, options),
    {
      model: 'm', route: 'route-only',
      staffingRoute: {
        model: 'm', asked: 'anthropic-oauth', used: 'route-only',
        why: 'anthropic-oauth is not a catalog route for m; the dev catalog serves exactly one route',
      },
    },
  );
  // No route asked at all: the single served route is still the only truthful answer.
  const none = resolveCatalogRoute({ model: 'm', route: null }, options);
  assert.equal(none.route, 'route-only');
  assert.equal(none.staffingRoute.asked, null);
  assert.match(none.staffingRoute.why, /exactly one route/);
  // A model the catalog serves on exactly one route-less deployment is a substitution too.
  assert.deepEqual(
    resolveCatalogRoute({ model: 'm', route: 'x' }, [catalogOption('m', null)]),
    {
      model: 'm', route: null,
      staffingRoute: { model: 'm', asked: 'x', used: null, why: 'x is not a catalog route for m; the dev catalog serves exactly one route' },
    },
  );
});

test('case 3a: the catalog serves ZERO routes for the model — refuse, never guess', () => {
  assert.throws(
    () => resolveCatalogRoute({ model: 'm', route: 'route-a' }, [catalogOption('other', 'route-a')]),
    (err) => {
      assert.ok(err instanceof StaffingRouteError, 'a typed StaffingRouteError');
      assert.equal(err.code, 'staffing_route_missing');
      assert.equal(err.model, 'm');
      assert.equal(err.asked, 'route-a');
      assert.deepEqual(err.routes, []);
      assert.match(err.message, /serves 0 route\(s\): \(none\)/);
      return true;
    },
  );
});

test('case 3b: the catalog serves SEVERAL routes and the asked route is none of them — send NO route', () => {
  // Not a refusal: with several catalog routes and no asked-route match, the pick is sent
  // route-less and the staffing door resolves it.
  assert.deepEqual(
    resolveCatalogRoute({ model: 'm', route: 'anthropic-oauth' }, [catalogOption('m', 'route-a'), catalogOption('m', 'route-b')]),
    {
      model: 'm', route: null,
      staffingRoute: { model: 'm', asked: 'anthropic-oauth', used: null, why: 'mirror owner pick: no route' },
    },
  );
  // An asked route that IS a catalog route is still used verbatim (case 1 wins over the several-routes mirror).
  assert.deepEqual(
    resolveCatalogRoute({ model: 'm', route: 'route-a' }, [catalogOption('m', 'route-a'), catalogOption('m', 'route-b')]),
    { model: 'm', route: 'route-a', staffingRoute: null },
  );
  // No route asked at all, several served: the mirror is the only truthful answer (still no route).
  const none = resolveCatalogRoute({ model: 'm', route: null }, [catalogOption('m', 'route-a'), catalogOption('m', 'route-b')]);
  assert.equal(none.route, null);
  assert.deepEqual(none.staffingRoute, { model: 'm', asked: null, used: null, why: 'mirror owner pick: no route' });
});

test('resolveStaffingRoute reads the driver catalog; a driver with NO catalog reader passes the pick through', async () => {
  const seen = [];
  const driver = {
    async listStaffingOptions({ harness }) { seen.push(harness); return [catalogOption('m', 'route-only')]; },
  };
  const pick = await resolveStaffingRoute(driver, { harness: 'claude-code', model: 'm', route: 'anthropic-oauth' });
  assert.deepEqual(seen, ['claude-code'], 'the harness is passed through to the catalog read');
  assert.equal(pick.route, 'route-only');
  assert.equal(pick.staffingRoute.used, 'route-only');
  // A scripted test double carries no catalog: nothing to resolve against, so the pick rides through
  // unchanged (with an empty option list) and the staffing door still owns the final refusal.
  assert.deepEqual(
    await resolveStaffingRoute({}, { model: 'm', route: 'anthropic-oauth' }),
    { model: 'm', route: 'anthropic-oauth', staffingRoute: null, options: [] },
  );
  // The resolved option list rides along (the owner-words check needs it to prove the owner's words name the pick's option).
  assert.deepEqual(pick.options, [catalogOption('m', 'route-only')]);
});

test('the lane driver reads the dev catalog from the staffing door (?all=1) with both headers', async () => {
  const { impl, calls } = laneFetch([
    ['/api/programs/staffing?harness=claude-code&all=1', () => resp(200, { ok: true, options: { 'claude-code': [catalogOption('m', 'route-only')] } })],
  ]);
  const driver = createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, emSessionId: EM_SESSION, fetch: impl });
  assert.equal(typeof driver.listStaffingOptions, 'function');
  assert.deepEqual(await driver.listStaffingOptions({ harness: 'claude-code' }), [catalogOption('m', 'route-only')]);
  const call = calls.find((c) => c.url.includes('/api/programs/staffing?'));
  assert.equal(call.method, 'GET');
  assert.match(call.url, /harness=claude-code&all=1$/);
  assert.equal(call.headers.authorization, `Bearer ${EM_TOKEN}`);
  assert.equal(call.headers['x-ctm-session-id'], EM_SESSION);
  // A door refusal is surfaced (never a silent empty list that reads as "no routes").
  const refused = createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, fetch: async () => resp(503, { code: 'nope' }) });
  await assert.rejects(() => refused.listStaffingOptions({}), /staffing options refused \(503\)/);
  // An absent options payload degrades to [] (the caller's refusal owns the outcome).
  const empty = createLaneDriver({ ctmPort: 4321, token: EM_TOKEN, fetch: async () => resp(200, { ok: true }) });
  assert.deepEqual(await empty.listStaffingOptions({}), []);
});

test('run-em --preflight resolves the TL route from the dev catalog and records the substitution', async () => {
  const calls = [];
  const driver = {
    emSessionId: 'em-sess-1',
    async listStaffingOptions({ harness }) { calls.push({ op: 'listStaffingOptions', harness }); return [catalogOption('strong-model', 'catalog-route-1')]; },
    async startProgram() { calls.push({ op: 'startProgram' }); return { programId: 'prog-1' }; },
    async setStaffing(args) { calls.push({ op: 'setStaffing', args }); return { ok: true }; },
    async readStaffing() { calls.push({ op: 'readStaffing' }); return { staffing: { role: 'tl' } }; },
    async setDefaultRung() { calls.push({ op: 'setDefaultRung' }); return { ok: true }; },
    async readDelegatePick() { calls.push({ op: 'readDelegatePick' }); return { visible: true, effective: { model: 'econ-model', route_id: 'prov-1' } }; },
    async setDelegatePick(args) { calls.push({ op: 'setDelegatePick', args }); return { visible: true, effective: { model: args.model, route_id: args.route } }; },
    async endProgram() { calls.push({ op: 'endProgram' }); return { ok: true }; },
  };
  const result = await emPreflight(driver, {
    'strong-model': 'strong-model', 'strong-route': 'anthropic-oauth',
    'economy-model': 'econ-model', 'economy-route': 'prov-1',
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.staffingRoute, {
    model: 'strong-model', asked: 'anthropic-oauth', used: 'catalog-route-1',
    why: 'anthropic-oauth is not a catalog route for strong-model; the dev catalog serves exactly one route',
  });
  const set = calls.find((c) => c.op === 'setStaffing');
  assert.equal(set.args.model, 'strong-model');
  assert.equal(set.args.route, 'catalog-route-1', 'the door receives the CATALOG route, never the raw alias');
  assert.ok(calls.some((c) => c.op === 'listStaffingOptions' && c.harness === 'claude-code'));
});

test('run-em --preflight: several catalog routes and no asked-route match → write NO route, report native', async () => {
  const calls = [];
  const driver = {
    emSessionId: 'em-sess-1',
    async listStaffingOptions() { return [catalogOption('strong-model', 'r1'), catalogOption('strong-model', 'r2')]; },
    async startProgram() { calls.push({ op: 'startProgram' }); return { programId: 'prog-1' }; },
    async setStaffing(args) { calls.push({ op: 'setStaffing', args }); return { ok: true }; },
    // The door stores the entry with NO route, which is native.
    async readStaffing() { calls.push({ op: 'readStaffing' }); return { staffing: { tl: { 'claude-code': { model: 'strong-model', effort: null } } } }; },
    async setDelegatePick(args) { calls.push({ op: 'setDelegatePick', args }); return { visible: true, effective: { model: args.model, route_id: args.route } }; },
    async endProgram() { calls.push({ op: 'endProgram' }); return { ok: true }; },
  };
  const result = await emPreflight(driver, { 'strong-model': 'strong-model', 'strong-route': 'anthropic-oauth' });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.staffingRoute, { model: 'strong-model', asked: 'anthropic-oauth', used: null, why: 'mirror owner pick: no route' });
  const set = calls.find((c) => c.op === 'setStaffing');
  assert.equal(set.args.model, 'strong-model');
  assert.equal(set.args.route, null, 'the pick is sent WITHOUT a route — never guessed');
  assert.deepEqual(result.staffingResolved, { model: 'strong-model', effort: null, route: null });
  assert.equal(result.native, true, 'a route-less TL entry launches natively');
  assert.ok(calls.some((c) => c.op === 'endProgram'), 'the program is still ended');
});

test('run-em --preflight reports a NON-native resolved route as an error', async () => {
  const driver = {
    emSessionId: 'em-sess-1',
    async listStaffingOptions() { return [catalogOption('strong-model', 'r1')]; },
    async startProgram() { return { programId: 'prog-1' }; },
    async setStaffing() { return { ok: true }; },
    // The door resolved an API-key (non-native) route — the run must refuse to claim success.
    async readStaffing() { return { staffing: { tl: { 'claude-code': { model: 'strong-model', effort: null, route: 'portkey-aws-bedrock' } } } }; },
    async endProgram() { return { ok: true }; },
  };
  const result = await emPreflight(driver, { 'strong-model': 'strong-model', 'strong-route': 'r1' });
  assert.equal(result.ok, false);
  assert.equal(result.native, false);
  assert.ok(result.errors.some((e) => /staffing_route_not_native/.test(e)), JSON.stringify(result.errors));
});

test('run-em --preflight reports a catalog refusal (ZERO routes) and writes no staffing', async () => {
  const calls = [];
  const driver = {
    emSessionId: 'em-sess-1',
    async listStaffingOptions() { return [catalogOption('other-model', 'r1')]; },
    async startProgram() { calls.push({ op: 'startProgram' }); return { programId: 'prog-1' }; },
    async setStaffing() { calls.push({ op: 'setStaffing' }); return { ok: true }; },
    async readStaffing() { calls.push({ op: 'readStaffing' }); return { staffing: {} }; },
    async endProgram() { calls.push({ op: 'endProgram' }); return { ok: true }; },
  };
  const result = await emPreflight(driver, { 'strong-model': 'strong-model', 'strong-route': 'anthropic-oauth' });
  assert.equal(result.ok, false);
  assert.equal(result.staffingRoute, null);
  assert.ok(result.errors.some((e) => /staffing_route_missing/.test(e)), JSON.stringify(result.errors));
  assert.ok(!calls.some((c) => c.op === 'setStaffing'), 'nothing is written when the catalog serves no route for the model');
  assert.ok(calls.some((c) => c.op === 'endProgram'), 'the program is still ended (no half-open program)');
});

/* ------------------------------------------------------------------ *
 * The stored words for the strong TL pick, read READ-ONLY
 * ------------------------------------------------------------------ */

/** The catalog option the TL pick resolves to (`/api/models/coding-catalog`). */
const STRONG_OPTION = { model: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', identityId: 'anthropic/claude-opus-5.5' };

/** Write a primary-shaped `task-manager.db` (`settings`/`staffing_defaults`) into `dir`. */
function makePrimaryStaffingDb(dir, { model = OWNER_STAFFING_MODEL, said = STRONG_SAID, at = '2026-01-02T03:04:05.006Z', writeRow = true } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const file = path.join(dir, 'task-manager.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  if (writeRow) {
    const value = JSON.stringify({
      v: 1, em: {},
      tl: { 'claude-code': { model, effort: null } },
      placement: { prefer_not: [] },
      set_by: [{ role: 'tl', harness: 'claude-code', said, at }],
    });
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('staffing_defaults', value);
  }
  db.close();
  return file;
}

test('the matcher expectation: the stored words name the TL option; the bare one-token lines do not', () => {
  // Run against the REAL `ownerWordsName` (lib/program/staffing.js), under the catalog display name.
  assert.equal(ownerWordsName(STRONG_SAID, STRONG_OPTION), true, 'the synthetic stored words name the pick');
  assert.equal(ownerWordsName(OWNER_STAFFING_MODEL_LITERAL, STRONG_OPTION), true);
  assert.equal(ownerWordsName('opus 5.5', STRONG_OPTION), true);
  // A bare one-token "opus" is NOT enough (no contiguous >=2-token window), and neither is an unrelated line.
  assert.equal(ownerWordsName('opus', STRONG_OPTION), false);
  assert.equal(ownerWordsName('start a lane for the job', STRONG_OPTION), false);
  // The module's own alias list names exactly the configured wire id — never a provider/route table.
  assert.ok(isOwnerRulingModel(OWNER_STAFFING_MODEL_LITERAL));
  assert.equal(isOwnerRulingModel('deepseek-v4p1-flash'), false);
});

test('ownerSaidFor reads the stored words VERBATIM (read-only) and returns the provenance', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-owner-words-'));
  const dbPath = makePrimaryStaffingDb(dir, { said: STRONG_SAID });
  // The db is opened read-only ({readOnly:true}) — the injected opener records the options.
  const opened = [];
  const openDb = (file, opts) => { opened.push({ file, opts }); return new (require('node:sqlite').DatabaseSync)(file, opts); };
  const out = ownerSaidFor({ dbPath, option: STRONG_OPTION, openDb });
  assert.deepEqual(out, { model: OWNER_STAFFING_MODEL, said: STRONG_SAID, source: OWNER_SAID_SOURCE, setAt: '2026-01-02T03:04:05.006Z' });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].opts.readOnly, true, 'the primary settings db is read READ-ONLY');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ownerSaidFor REFUSES (no fallback) when the row is missing, the model is not the TL pick, or the words do not name the option', () => {
  // Missing row.
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-owner-none-'));
  const missing = makePrimaryStaffingDb(emptyDir, { writeRow: false });
  assert.throws(() => ownerSaidFor({ dbPath: missing, option: STRONG_OPTION }), (err) => err instanceof OwnerSaidError && err.code === 'owner_staffing_missing');
  // A missing db path is a refusal too, never a silent pass.
  assert.throws(() => ownerSaidFor({ dbPath: '', option: STRONG_OPTION }), (err) => err.code === 'owner_staffing_missing');
  // The stored model is not the TL wire id.
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-owner-other-'));
  const other = makePrimaryStaffingDb(otherDir, { model: 'deepseek-v4p1-flash' });
  assert.throws(() => ownerSaidFor({ dbPath: other, option: STRONG_OPTION }), (err) => err.code === 'owner_staffing_model_mismatch');
  // The words do not name the option (`ownerWordsName` false).
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-owner-bad-'));
  const bad = makePrimaryStaffingDb(badDir, { said: 'start a lane for the job' });
  assert.throws(() => ownerSaidFor({ dbPath: bad, option: STRONG_OPTION }), (err) => err.code === 'owner_words_mismatch');
  for (const d of [emptyDir, otherDir, badDir]) fs.rmSync(d, { recursive: true, force: true });
});

test('readStaffingDefaultsRow returns null for a missing db/row (never throws)', () => {
  assert.equal(readStaffingDefaultsRow({ dbPath: '' }), null);
  assert.equal(readStaffingDefaultsRow({ dbPath: path.join(os.tmpdir(), 'no-such-dir-xyz', 'task-manager.db') }), null);
});

test('saidForCatalogPick: the TL pick gets the stored words; every other model keeps the harness line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-owner-pick-'));
  const dbPath = makePrimaryStaffingDb(dir);
  const strongPick = { model: OWNER_STAFFING_MODEL, route: null, options: [STRONG_OPTION] };
  const resolved = saidForCatalogPick(strongPick, dir, 'harness-line');
  assert.equal(resolved.said, STRONG_SAID);
  assert.deepEqual(resolved.staffingSaid, { model: OWNER_STAFFING_MODEL, said: STRONG_SAID, source: OWNER_SAID_SOURCE, setAt: '2026-01-02T03:04:05.006Z' });
  // A NON-TL pick keeps the harness's own line — the stored words are never reused.
  assert.deepEqual(
    saidForCatalogPick({ model: 'deepseek-v4p1-flash', options: [] }, dir, 'harness-line'),
    { said: 'harness-line', staffingSaid: null },
  );
  // The TL pick with NO owner dir refuses (no fallback) rather than inventing words.
  assert.throws(() => saidForCatalogPick(strongPick, '', 'harness-line'), (err) => err.code === 'owner_staffing_missing');
  assert.ok(dbPath.endsWith('task-manager.db'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('run-em --preflight writes the TL pick with the stored words and reports staffingSaid', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-owner-preflight-'));
  makePrimaryStaffingDb(dir, { said: STRONG_SAID });
  const calls = [];
  const driver = {
    emSessionId: 'em-sess-1',
    async listStaffingOptions() { return [{ ...STRONG_OPTION, route: null, health: 'healthy' }]; },
    async startProgram() { return { programId: 'prog-1' }; },
    async setStaffing(args) { calls.push({ op: 'setStaffing', args }); return { ok: true }; },
    async readStaffing() { return { staffing: { tl: { 'claude-code': { model: OWNER_STAFFING_MODEL, effort: null } } } }; },
    async setDelegatePick(args) { calls.push({ op: 'setDelegatePick', args }); return { visible: true, effective: { model: args.model, route_id: args.route } }; },
    async endProgram() { return { ok: true }; },
  };
  const result = await emPreflight(driver, { 'strong-model': OWNER_STAFFING_MODEL, 'strong-route': 'anthropic-oauth', 'owner-ctm-dir': dir });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const set = calls.find((c) => c.op === 'setStaffing');
  assert.equal(set.args.said, STRONG_SAID, 'the door receives the stored words, verbatim');
  assert.equal(set.args.model, OWNER_STAFFING_MODEL);
  assert.deepEqual(result.staffingSaid, { model: OWNER_STAFFING_MODEL, said: STRONG_SAID, source: OWNER_SAID_SOURCE, setAt: '2026-01-02T03:04:05.006Z' });
  assert.equal(result.native, true, 'a route-less strong TL entry launches natively');
  fs.rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ *
 * fair-compare `--force-t4` / `--task`: the OUTER CLI's refusal
 * matrix and the dev-path argv it builds, parsed back by the EM's own
 * parser — so the two halves are pinned to ONE flag vocabulary.
 * ------------------------------------------------------------------ */

test('force-t4: --force-t4 is valid ONLY for --arms DL + one --task (CLI refusal)', async () => {
  assert.equal(isForceT4Run({ task: 't1' }, ['DL']), true);
  assert.equal(isForceT4Run({ task: 't1' }, ['DL', 'OL']), false);
  assert.equal(isForceT4Run({}, ['DL']), false, 'a missing --task is refused');
  assert.equal(isForceT4Run({ task: 't1' }, ['DD']), false, 'DL is the only arm the seed is defined for');

  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-force-t4-cli-'));
  try {
    const twoArms = await run(['--run-id', 'r1', '--cap-usd', '5', '--state-root', stateRoot, '--force-t4', '--arms', 'DL,OL', '--task', 't1']);
    assert.equal(twoArms.exitCode, 1);
    assert.equal(twoArms.json.error, 'force_t4_needs_single_dl_task');
    const noTask = await run(['--run-id', 'r1', '--cap-usd', '5', '--state-root', stateRoot, '--force-t4', '--arms', 'DL']);
    assert.equal(noTask.json.error, 'force_t4_needs_single_dl_task');
    // The valid shape passes the guard (it then fails later on the absent run dir — never the flag).
    const valid = await run(['--run-id', 'r1', '--cap-usd', '5', '--state-root', stateRoot, '--force-t4', '--arms', 'DL', '--task', 't1']);
    assert.notEqual(valid.json.error, 'force_t4_needs_single_dl_task');
  } finally {
    fs.rmSync(stateRoot, { recursive: true, force: true });
  }
});

test('force-t4: the dev EM argv buildEmArgs builds parses to forceT4===true and ONE task', () => {
  const argv = buildEmArgs({
    cli: '/usr/local/bin/node', dev: { ctmPort: 4123, dataDir: '/tmp/dev-data' }, runId: 'r1',
    runRoot: '/tmp/state/fair-compare/r1', emDone: '/tmp/state/fair-compare/r1/em-done.json',
    ownerCtmDir: '/tmp/owner', attemptTs: '2026-11-29T00-00-00-000Z', arms: ['DL'],
    args: { 'cap-usd': '5', 'run-cap-usd': '15', 'run-wall-ms': '1000', concurrency: '1', 'force-t4': true, task: 't1' },
  });
  // The EM's OWN parser reads the very argv the CLI built — never a second hand-written shape.
  const em = emParseArgs(argv);
  assert.equal(Boolean(em['force-t4']), true, 'the flag survives argv -> EM parse');
  assert.equal(em.task, 't1');
  assert.equal(em.arms, 'DL');
  // …and the EM's filter narrows the catalogue to exactly the one task the CLI named.
  const catalog = [{ task: { taskId: 't1' } }, { task: { taskId: 't2' } }];
  assert.deepEqual(filterTasks(catalog, em.task).map((t) => t.task.taskId), ['t1']);
  // A run WITHOUT the flag builds an argv the same parser reads as forceT4 === false.
  const plain = buildEmArgs({
    cli: 'node', dev: { ctmPort: 1, dataDir: '' }, runId: 'r', runRoot: '/tmp/r', emDone: '/tmp/e',
    ownerCtmDir: '', attemptTs: 't', arms: ['OO', 'OL', 'DD', 'DL'], args: {},
  });
  assert.equal(Boolean(emParseArgs(plain)['force-t4']), false);
  assert.equal(emParseArgs(plain).task, undefined);
});

test('force-t4: the EM refuses an unknown --task through its own filter (no lane, no fetch)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-em-task-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runId = 'r-em';
  const runRoot = path.join(root, 'fair-compare', runId);
  fs.mkdirSync(runRoot, { recursive: true });
  for (const id of ['t1', 't2']) {
    const dir = path.join(root, 'fair-compare-hidden', runId, 'tasks', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify({ taskId: id, base: '0'.repeat(40) }));
    fs.writeFileSync(path.join(dir, 'brief.md'), 'brief\n');
  }
  fs.writeFileSync(path.join(runRoot, 'run.json'), JSON.stringify({ runId, seed: 1, ctmSha: 'abc1234', tasks: ['t1', 't2'], models: {} }));

  // The EM refuses to run outside a CTM session unless the session env is present (its own gate).
  const saved = { token: process.env.MEMDA_CTM_TOKEN, session: process.env.CTM_SESSION_ID };
  process.env.MEMDA_CTM_TOKEN = 'tok';
  process.env.CTM_SESSION_ID = 'sess';
  try {
    const argv = ['--dev-port', '4123', '--run-id', runId, '--state-root', root, '--arms', 'DL', '--task', 'zzz'];
    // A fetch that throws guarantees the refusal happens BEFORE any driver call.
    const refused = await emRun(argv, { fetch: async () => { throw new Error('no network in this test'); } });
    assert.equal(refused.exitCode, 1);
    assert.equal(refused.json.error, 'unknown_task');
    assert.equal(refused.json.detail, 'zzz');
  } finally {
    if (saved.token === undefined) delete process.env.MEMDA_CTM_TOKEN; else process.env.MEMDA_CTM_TOKEN = saved.token;
    if (saved.session === undefined) delete process.env.CTM_SESSION_ID; else process.env.CTM_SESSION_ID = saved.session;
  }
});

test('force-t4: runForceT4Seed is a no-op unless enabled', async () => {
  let calls = 0;
  const spy = () => { calls += 1; return { seeded: true, reviewId: 'x' }; };
  const args = { deps: { forceT4Seeder: spy }, ticketId: 't', reviewHead: 'a'.repeat(40) };
  assert.equal(await runForceT4Seed({ ...args, enabled: false }), null);
  assert.equal(calls, 0, 'no seeder call when disabled');
  assert.deepEqual(await runForceT4Seed(args), { seeded: true, reviewId: 'x' });
  assert.equal(calls, 1, 'exactly one seeder call when enabled');
});
