'use strict';
const S = require('../state');
const makeTmp = require('../parts/01-make-tmp');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BetterSqlite = require('better-sqlite3');


S.describe('worker-profile-calibrate CLI', () => {
  const http = require('node:http');
  const Database = BetterSqlite;
  let dir;
  const dbs = [];
  const calibrate = require('../../../bin/worker-profile-calibrate');

  function makeDb(rows) {
    const file = path.join(dir, `core-${dbs.length}.db`);
    dbs.push(file);
    const db = new Database(file);
    try {
      db.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT NOT NULL DEFAULT \'\', parent_input TEXT NOT NULL DEFAULT \'\', agent TEXT NOT NULL, route_alias TEXT NOT NULL, model TEXT NOT NULL DEFAULT \'\', report_path TEXT NOT NULL DEFAULT \'\', created_at TEXT NOT NULL, terminal_at TEXT NOT NULL DEFAULT \'\', terminal_status TEXT NOT NULL DEFAULT \'\', failure_json TEXT NOT NULL DEFAULT \'\', consumed_at TEXT NOT NULL DEFAULT \'\', acknowledged_at TEXT NOT NULL DEFAULT \'\', hidden_at TEXT NOT NULL DEFAULT \'\', launch_json TEXT NOT NULL DEFAULT \'\', runtime_json TEXT NOT NULL DEFAULT \'\', generation INTEGER NOT NULL DEFAULT 1)');
      const ins = db.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, route_alias, model, created_at, terminal_at, terminal_status, failure_json, launch_json, runtime_json) VALUES (?,?,?,?,?,?,?,?,?,?)');
      rows.forEach((r, i) => ins.run(`w-${i}`, 'claude', 'zai', 'zai/glm-5.3', '2026-10-01T00:00:00.000Z', '2026-10-01T00:10:00.000Z', r.status,
        r.code ? JSON.stringify({ code: r.code }) : '', JSON.stringify({ model: 'zai/glm-5.3', harness: 'claude-code' }),
        JSON.stringify({ turns: r.turns, exitCode: r.exit ?? 0, requestBudget: { requestCount: r.turns + 1, knownOutputTokens: 1000, requestDurationP50Ms: 1500 } })));
    } finally { db.close(); }
    return file;
  }
  const NINE = [
    ...[6, 14, 14, 25].map((turns) => ({ status: 'report_ready', turns })),
    ...[130, 130].map((turns) => ({ status: 'failed', turns, code: 'error_max_turns', exit: 1 })),
    ...[3, 4, 5].map((turns) => ({ status: 'exited', turns, exit: 1 })),
  ];
  const run = async (argv, extra = {}) => {
    const lines = [];
    const code = await calibrate.main(argv, { out: (s) => lines.push(s), ...extra });
    return { code, text: lines.join('\n') };
  };


  S.beforeAllCal(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-calibrate-')); });
  S.afterAllCal(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  S.test("9 rows -> 6 tasks in the curve (2 censored, 3 excluded), p90 undefined -> 2x the 128-request base", async () => {
    const db = makeDb(NINE);
    const json = path.join(dir, 'a.json');
    const { code, text } = await run(['--db', db, '--data-dir', dir, '--json', json, '--apply', '--memda-url', 'http://127.0.0.1:1']);
    assert.equal(code, 0);
    assert.match(text, /n_tasks 9, n_censored 2, n_excluded 3 \(other_failure 3\)/);
    assert.match(text, /identity unknown/);
    const report = JSON.parse(fs.readFileSync(json, 'utf8'));
    assert.equal(report.rule, "R''");
    assert.equal(report.tool_version, 3);
    assert.ok(!('headroom' in report));
    assert.equal(report.groups[0].proposal.max_provider_requests, 256);
    assert.equal(report.groups[0].proposal.max_turns, 60);
    assert.equal(report.groups[0].evidence.unit, 'request');
    assert.equal(report.groups[0].request_duration_ms, 1500);
    const lean = await run(['--db', db, '--data-dir', dir, '--min-success', '7']);
    assert.match(lean.text, /uncalibrated \(6 tasks < 7\)/);
    assert.equal((await run(['--db', db, '--data-dir', dir, '--quantile', '1'])).code, 2);
  });

  S.test('fifth success proposes; --apply refuses :3457 without a network call, else one PUT per group', async () => {
    const db = makeDb([...NINE, { status: 'report_ready', turns: 30 }]);
    let fetched = 0;
    const refused = await run(['--db', db, '--data-dir', dir, '--apply', '--memda-url', 'http://127.0.0.1:3457'], { fetchImpl: async () => { fetched += 1; } });
    assert.equal(refused.code, 2);
    assert.equal(fetched, 0);

    const puts = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { puts.push({ method: req.method, url: req.url, body: JSON.parse(body) }); res.statusCode = 200; res.end('{}'); });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { code, text } = await run(['--db', db, '--data-dir', dir, '--identity', 'zai/glm-5.3=ident-1', '--apply', '--memda-url', `http://127.0.0.1:${server.address().port}`], { fetchImpl: globalThis.fetch });
      assert.equal(code, 0);
      assert.match(text, /"max_turns":60,"max_provider_requests":256/);
      assert.equal(puts.length, 1);
      assert.equal(puts[0].method, 'PUT');
      assert.equal(puts[0].url, '/api/models/exec-profiles/ident-1/claude-code');
      assert.equal(puts[0].body.source, 'calibrated');
      assert.equal(puts[0].body.evidence.n, 7);
      assert.equal(puts[0].body.evidence.n_censored, 2);
      assert.equal(puts[0].body.evidence.n_excluded, 3);
      assert.equal(puts[0].body.evidence.reason, 'quantile_undefined_censored');
      assert.ok(Array.isArray(puts[0].body.evidence.km) && puts[0].body.evidence.km.length === 5);
      assert.equal(puts[0].body.evidence.tool_version, 3);
      assert.equal(puts[0].body.max_provider_requests, 256);
      assert.equal(puts[0].body.evidence.unit, 'request');
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });

  // Synthetic rows + journals: three generations per task where resumed.
  function journalLine(generation, type, over = {}) {
    return JSON.stringify(type === 'terminal'
      ? { v: 1, type, generation, at: 1, unit: 'turn', turns: 10, providerRequests: 11, outputTokens: 10, durationMs: 1000, status: 'report_ready', failureClass: '', terminalCode: '', extension: 1, ...over }
      : { v: 1, type, requestId: '1-1', generation, at: 1, status: 200, stop: 'end_turn', outputTokens: 1, completedToolCalls: 0, visibleTextBytes: 1, streamIntegrity: 'complete', durationMs: 700, ...over });
  }
  const BUDGET = (turns, code) => ({ turns, status: 'failed', failureClass: 'budget', terminalCode: code });
  const TASKS = [
    { id: 'a', gens: [BUDGET(60, 'error_max_turns')] },
    { id: 'b', gens: [BUDGET(60, 'error_max_turns')] },
    { id: 'c', gens: [BUDGET(60, 'error_max_turns'), { turns: 26 }] },
    { id: 'd', gens: [BUDGET(40, 'worker_no_verified_write_action'), BUDGET(60, 'error_max_turns'), { turns: 8 }] },
    { id: 'e', gens: [BUDGET(40, 'worker_no_verified_write_action')] },
    { id: 'f', gens: [{ turns: 6 }] },
    { id: 'q', gens: [{ turns: 5, status: 'failed', failureClass: 'quota', terminalCode: 'quota_exhausted' }] },
  ];

  function makeJournalWorld() {
    const world = fs.mkdtempSync(path.join(dir, 'world-'));
    const file = path.join(world, 'core.db');
    const db = new Database(file);
    try {
      db.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_alias TEXT NOT NULL, model TEXT NOT NULL DEFAULT \'\', created_at TEXT NOT NULL, terminal_at TEXT NOT NULL DEFAULT \'\', terminal_status TEXT NOT NULL DEFAULT \'\', failure_json TEXT NOT NULL DEFAULT \'\', launch_json TEXT NOT NULL DEFAULT \'\', runtime_json TEXT NOT NULL DEFAULT \'\', generation INTEGER NOT NULL DEFAULT 1)');
      const ins = db.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, route_alias, model, created_at, terminal_at, terminal_status, launch_json, runtime_json, generation) VALUES (?,?,?,?,?,?,?,?,?,?)');
      fs.mkdirSync(path.join(world, 'worker-request-budgets'));
      for (const t of TASKS) {
        const last = t.gens[t.gens.length - 1];
        ins.run(`w-${t.id}`, 'claude', 'zai', 'zai/glm-5.3', '2026-10-01T00:00:00.000Z', '2026-10-01T00:10:00.000Z', last.status || 'report_ready',
          JSON.stringify({ model: 'zai/glm-5.3', harness: 'claude-code' }), JSON.stringify({ turns: last.turns }), t.gens.length);
        t.gens.forEach((g0, i) => {
          const g = { providerRequests: g0.turns, ...g0 };
          const lines = [journalLine(i + 1, 'complete'), journalLine(i + 1, 'terminal', g)];
          if (t.id === 'd' && i === 2) lines.push(journalLine(3, 'complete', { durationMs: 999999 }));
          fs.writeFileSync(path.join(world, 'worker-request-budgets', `w-${t.id}.${i + 1}.jsonl`), `${lines.join('\n')}\n`);
        });
      }
    } finally { db.close(); }
    return { world, file };
  }
  const snapshot = (world) => {
    const out = {};
    const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); const st = fs.statSync(f); if (st.isDirectory()) walk(f); else out[f] = `${st.size}:${st.mtimeMs}`; } };
    walk(world);
    return out;
  };

  S.test("e2e / 4c / 4e: three-generation journals -> n 5, 2 censored, p90 108 requests, base 128; no-verified-write stop and quota excluded and listed; data dir untouched", async () => {
    const { world, file } = makeJournalWorld();
    const before = snapshot(world);
    const json = path.join(dir, 'e2e.json');
    const { code, text } = await run(['--db', file, '--data-dir', world, '--json', json]);
    assert.equal(code, 0);
    assert.match(text, /n_tasks 7, n_censored 2, n_excluded 2 \(other_failure 1, quota 1\), reconstructed 0/);
    assert.match(text, /excluded w-e: other_failure/);
    assert.match(text, /excluded w-q: quota/);
    assert.match(text, /p50 86, p90 108/);
    const g = JSON.parse(fs.readFileSync(json, 'utf8')).groups[0];
    assert.equal(g.proposal.max_provider_requests, 128, 'ceil(108 / 2) = 54 floors at 128');
    assert.equal(g.proposal.max_turns, 60);
    assert.equal(g.evidence.reason, 'quantile');
    assert.equal(g.evidence.n, 5);
    assert.equal(g.evidence.km.find((r) => r.t === 108).S, 0);
    assert.equal(g.request_duration_ms, 700, 'the late complete record after the terminal is not evidence');
    assert.deepEqual(snapshot(world), before);
  });

  S.test('--apply refuses :3457 (exit 2); a dev URL PUTs source calibrated with evidence.km', async () => {
    const { world, file } = makeJournalWorld();
    const refused = await run(['--db', file, '--data-dir', world, '--identity', 'zai/glm-5.3=i1', '--apply', '--memda-url', 'http://127.0.0.1:3457'], { fetchImpl: async () => { throw new Error('must not fetch'); } });
    assert.equal(refused.code, 2);
    const puts = [];
    const ok = await run(['--db', file, '--data-dir', world, '--identity', 'zai/glm-5.3=i1', '--apply', '--memda-url', 'http://127.0.0.1:9'], {
      fetchImpl: async (url, init) => { puts.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; },
    });
    assert.equal(ok.code, 0);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].init.method, 'PUT');
    assert.equal(puts[0].body.source, 'calibrated');
    assert.equal(puts[0].body.max_provider_requests, 128);
    assert.equal(puts[0].body.max_turns, 60);
    assert.ok(Array.isArray(puts[0].body.evidence.km));
    assert.equal(puts[0].body.evidence.rule, "R''");
  });

  S.test('undefined p90 doubles the 128-request base; max_turns (store CHECK only) keeps the newest row\'s CURRENT cap (executionProfile.base.maxTurns), else the 60 baseline', async () => {
    const mk = (withProfile) => {
      const file = path.join(dir, `cur-${dbs.length}.db`);
      dbs.push(file);
      const d = new Database(file);
      try {
        d.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_alias TEXT NOT NULL, model TEXT NOT NULL DEFAULT \'\', created_at TEXT NOT NULL, terminal_at TEXT NOT NULL DEFAULT \'\', terminal_status TEXT NOT NULL DEFAULT \'\', failure_json TEXT NOT NULL DEFAULT \'\', launch_json TEXT NOT NULL DEFAULT \'\', runtime_json TEXT NOT NULL DEFAULT \'\', generation INTEGER NOT NULL DEFAULT 1)');
        const ins = d.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, route_alias, model, created_at, terminal_at, terminal_status, failure_json, launch_json, runtime_json) VALUES (?,?,?,?,?,?,?,?,?,?)');
        [[40, 1], [50, 1], [130, 0], [130, 0], [130, 0]].forEach(([turns, ok], i) => {
          const launch = { model: 'zai/glm-5.3', harness: 'claude-code' };
          if (withProfile && i === 4) launch.executionProfile = { base: { maxTurns: 120 }, values: { maxTurns: 240 }, extension: 2 };
          ins.run(`c-${i}`, 'claude', 'zai', 'zai/glm-5.3', `2026-10-01T00:0${i}:00.000Z`, '2026-10-01T01:00:00.000Z', ok ? 'report_ready' : 'failed',
            ok ? '' : JSON.stringify({ class: 'budget', code: 'error_max_turns' }), JSON.stringify(launch), JSON.stringify({ turns }));
        });
      } finally { d.close(); }
      return file;
    };
    const json = path.join(dir, 'cur.json');
    await run(['--db', mk(true), '--data-dir', dir, '--json', json]);
    let g = JSON.parse(fs.readFileSync(json, 'utf8')).groups[0];
    assert.equal(g.current_max_turns, 120);
    assert.equal(g.current_max_turns_row, 'c-4');
    assert.equal(g.proposal.max_provider_requests, 256);
    assert.equal(g.proposal.max_turns, 120);
    assert.equal(g.evidence.current_max_turns, 120);
    const { text } = await run(['--db', mk(false), '--data-dir', dir, '--json', json]);
    g = JSON.parse(fs.readFileSync(json, 'utf8')).groups[0];
    assert.equal(g.proposal.max_provider_requests, 256);
    assert.equal(g.proposal.max_turns, 60);
    assert.match(text, /current_max_turns 60 \(baseline\)/);
  });

  S.test('live-data shapes: a cap stop written with class terminal is censored; a row without turns uses failure.budget.used / limit', async () => {
    const file = path.join(dir, `shape-${dbs.length}.db`);
    dbs.push(file);
    const d = new Database(file);
    try {
      d.exec('CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, route_alias TEXT NOT NULL, model TEXT NOT NULL DEFAULT \'\', created_at TEXT NOT NULL, terminal_at TEXT NOT NULL DEFAULT \'\', terminal_status TEXT NOT NULL DEFAULT \'\', failure_json TEXT NOT NULL DEFAULT \'\', launch_json TEXT NOT NULL DEFAULT \'\', runtime_json TEXT NOT NULL DEFAULT \'\', generation INTEGER NOT NULL DEFAULT 1)');
      const ins = d.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, route_alias, model, created_at, terminal_at, terminal_status, failure_json, launch_json, runtime_json) VALUES (?,?,?,?,?,?,?,?,?,?)');
      const launch = JSON.stringify({ model: 'zai/glm-5.3', harness: 'claude-code' });
      const rows = [
        ['s-class', { class: 'terminal', code: 'error_max_turns' }, { turns: 60 }],
        ['s-used', { class: 'budget', code: 'provider_request_budget', budget: { kind: 'provider_request_budget', limit: 128, used: 47 } }, {}],
        ['s-cap', { class: 'terminal', code: 'error_max_turns' }, {}, { maxTurns: 60 }],
        ['s-quota0', { class: 'quota', code: '1308' }, {}],
        ['s-limit', { class: 'budget', code: 'error_max_turns', budget: { kind: 'error_max_turns', limit: 60, used: null } }, {}],
      ];
      rows.forEach(([id, failure, runtime, extra], i) => ins.run(id, 'claude', 'zai', 'zai/glm-5.3', `2026-10-01T00:0${i}:00.000Z`, '2026-10-01T01:00:00.000Z', 'failed', JSON.stringify(failure), extra ? JSON.stringify({ ...JSON.parse(launch), ...extra }) : launch, JSON.stringify(runtime)));
    } finally { d.close(); }
    const json = path.join(dir, 'shape.json');
    await run(['--db', file, '--data-dir', dir, '--min-tasks', '1', '--json', json]);
    const g = JSON.parse(fs.readFileSync(json, 'utf8')).groups[0];
    assert.deepEqual(g.excluded, [{ id: 's-quota0', reason: 'quota' }], 'a quota stop with 0 turns is quota, not no_evidence');
    assert.equal(g.n_censored, 4);
    assert.deepEqual(g.km.map((r) => r.t), [47, 60]);
    assert.equal(g.km.find((r) => r.t === 60).censored, 3, 'the cap stop with no budget object uses the launch recipe cap');
    assert.equal(g.n_reconstructed, 5);
  });

  S.test('a codex terminal record with a stale request snapshot loses to the journal complete lines (T 90, output tokens summed)', () => {
    const row = {
      ctm_session_id: 'cx-1', created_at: '2026-10-01T00:00:00.000Z', generation: 1,
      launch_json: JSON.stringify({ model: 'openai/gpt-5', harness: 'codex-cli' }), runtime_json: '{}', failure_json: '',
    };
    const records = [];
    for (let i = 0; i < 90; i += 1) records.push(JSON.parse(journalLine(1, 'complete', { requestId: `1-${i}`, outputTokens: 2 })));
    records.push(JSON.parse(journalLine(1, 'terminal', { unit: 'request', providerRequests: 10, outputTokens: 20, status: 'report_ready' })));
    const task = calibrate.describeTask(row, { 1: records });
    assert.equal(task.unit, 'request');
    assert.equal(task.generations[0].providerRequests, 90);
    assert.equal(task.generations[0].outputTokens, 180);
    assert.equal(task.T, 90);
    // A terminal record that saw MORE than the journal (journal trimmed) keeps its own count.
    const fresh = calibrate.describeTask(row, { 1: [JSON.parse(journalLine(1, 'complete')), JSON.parse(journalLine(1, 'terminal', { providerRequests: 12, outputTokens: 50 }))] });
    assert.equal(fresh.generations[0].providerRequests, 12);
    assert.equal(fresh.generations[0].outputTokens, 50);
  });

  S.test('--apply skips a calibrated group whose identity is unknown', async () => {
    const db = makeDb([...NINE, { status: 'report_ready', turns: 30 }]);
    let fetched = 0;
    const { text } = await run(['--db', db, '--data-dir', dir, '--apply', '--memda-url', 'http://127.0.0.1:9'], { fetchImpl: async () => { fetched += 1; } });
    assert.equal(fetched, 0);
    assert.match(text, /identity unknown/);
  });
});

// storage-fence contract: pins the INTERNAL
// helper contract db.updateWorkerSession(id, patch, options). `options === undefined` (or omitted)
// is the unchanged legacy two-argument call; a PROVIDED options object must carry EXACTLY
// { expectedGeneration: <positive safe integer> } and is validated with a TypeError BEFORE any DB
// access or mutation, so a present-but-invalid guard is never a silent unfenced write. A valid
// guard appends a bound generation predicate, returns the same boolean the legacy helper always
// returned, and still never writes the generation it matched. Real cloned SQLite from this file's
// before() template, the real writer and real column reads -- no mocked UPDATE implementation.
S.test('updateWorkerSession honours an expectedGeneration predicate and refuses a malformed guard before mutating', async () => {
  const { dir: cwd, briefPath } = makeTmp.makeTmpProject();
  const sessions = new Map();
  const deps = makeTmp.makeRealDeps(sessions);
  sessions.set('lead-live-b1', { id: 'lead-live-b1', cwd });
  S.delegateWorker.configure(deps);
  const created = await S.delegateWorker.createWorkerSession({
    briefPath, cwd, route: 'test-route', model: 'test-model', agent: 'claude', parentAgentSessionId: 'lead-live-b1',
  });
  const id = created.ctm_session_id;
  const legacyKeys = Object.keys(S.db.getWorkerSession(id)).sort();
  assert.equal(S.db.getWorkerSession(id).generation, 1, 'a freshly created worker row starts at generation 1');

  // (a) A matching predicate behaves exactly like the legacy call: true, same fields, same row.
  const firstAt = '2026-10-27T00:00:00.000Z';
  assert.equal(
    S.db.updateWorkerSession(id, { terminal_at: firstAt, terminal_status: 'failed' }, { expectedGeneration: 1 }),
    true,
    'a matching generation updates its row',
  );
  const stamped = S.db.getWorkerSession(id);
  assert.equal(stamped.terminal_at, firstAt);
  assert.equal(stamped.terminal_status, 'failed');
  assert.equal(stamped.generation, 1, 'the predicate never writes the generation it matched');
  // Installed-driver behavior (better-sqlite3 12.x / SQLite changes()): an UPDATE whose new values
  // equal the old ones still matches and therefore still reports true.
  assert.equal(
    S.db.updateWorkerSession(id, { terminal_at: firstAt, terminal_status: 'failed' }, { expectedGeneration: 1 }),
    true,
    'a repeated identical matching update still reports a matched row',
  );
  assert.deepEqual({ ...S.db.getWorkerSession(id) }, { ...stamped }, 'a no-op update changes no field');

  // (b) Legacy callers keep their two-argument behavior, including the generation advance.
  const runtimeGen2 = JSON.stringify({ generation: 2, turns: 3 });
  assert.equal(S.db.updateWorkerSession(id, { runtime_json: runtimeGen2, generation: 2 }), true, 'the legacy two-argument call is unchanged');
  assert.equal(S.db.updateWorkerSession(id, { acknowledged_at: '2026-10-27T00:00:02.000Z' }, undefined), true, 'an explicit undefined options argument is still the legacy unfenced path');
  const successor = S.db.getWorkerSession(id);
  assert.equal(successor.generation, 2);
  assert.equal(JSON.parse(successor.runtime_json).turns, 3);
  const successorSnapshot = { ...successor };

  // A stale predicate matches no row: refused, and EVERY successor field survives untouched.
  assert.equal(
    S.db.updateWorkerSession(id, { terminal_at: '2026-10-27T00:00:09.000Z', terminal_status: 'exited', failure_json: '{"stale":true}' }, { expectedGeneration: 1 }),
    false,
    'a stale generation matches no row',
  );
  assert.deepEqual({ ...S.db.getWorkerSession(id) }, successorSnapshot, 'a refused update leaves every successor field untouched');

  // The current generation still updates through the same helper.
  assert.equal(S.db.updateWorkerSession(id, { terminal_status: 'exited' }, { expectedGeneration: 2 }), true, 'the current generation still updates');
  assert.equal(S.db.getWorkerSession(id).terminal_status, 'exited');

  // A missing row is false, guarded or not.
  assert.equal(S.db.updateWorkerSession('ctm-b1-missing', { terminal_status: 'exited' }, { expectedGeneration: 1 }), false, 'a missing row matches nothing');
  assert.equal(S.db.getWorkerSession('ctm-b1-missing'), null);

  // (6) The guard is a bound predicate, never a patch/row column and never schema.
  assert.deepEqual(Object.keys(S.db.getWorkerSession(id)).sort(), legacyKeys, 'the row keeps exactly its schema columns');
  const guardColumns = S.db.getDomainDb('core').prepare('PRAGMA table_info(worker_sessions)').all().map((c) => c.name);
  assert.equal(guardColumns.includes('expectedGeneration'), false, 'the guard adds no worker_sessions column');

  // (c) A PROVIDED guard that is not exactly { expectedGeneration: <positive safe integer> } is a
  // programming error: TypeError before any DB access or mutation. Only undefined/omitted options
  // is legacy -- an object with an absent or invalid generation is not a silent unfenced mode.
  const malformed = [
    ['null options', null],
    ['false options', false],
    ['empty object', {}],
    ['array options', []],
    ['unknown key only', { expected_generation: 1 }],
    ['valid key plus an extra key', { expectedGeneration: 1, force: true }],
    ['present undefined generation', { expectedGeneration: undefined }],
    ['null generation', { expectedGeneration: null }],
    ['zero generation', { expectedGeneration: 0 }],
    ['negative generation', { expectedGeneration: -1 }],
    ['fractional generation', { expectedGeneration: 1.5 }],
    ['string generation', { expectedGeneration: '1' }],
    ['NaN generation', { expectedGeneration: NaN }],
    ['Infinity generation', { expectedGeneration: Infinity }],
    ['unsafe-integer generation', { expectedGeneration: Number.MAX_SAFE_INTEGER + 2 }],
  ];
  // Each case gets its OWN row, so one expected RED can never leave another case a mutated world.
  malformed.forEach(([label, options], i) => {
    const guardId = `ctm-b1-guard-${i}`;
    S.db.insertWorkerSession({
      ctm_session_id: guardId, parent_ctm_session_id: 'lead-live-b1', parent_input: 'b1 malformed-guard fixture',
      agent: 'claude', route_alias: 'test-route', model: 'test-model',
      report_path: path.join(cwd, `${guardId}.md`), created_at: '2026-10-27T00:00:00.000Z',
      launch_json: '{}', runtime_json: JSON.stringify({ generation: 1 }), generation: 1,
    });
    const before = { ...S.db.getWorkerSession(guardId) };
    assert.throws(
      () => S.db.updateWorkerSession(guardId, { terminal_at: '2026-10-27T00:00:01.000Z' }, options),
      TypeError,
      `${label}: a provided malformed guard must throw TypeError`,
    );
    assert.deepEqual({ ...S.db.getWorkerSession(guardId) }, before, `${label}: the guard is validated before any mutation`);
  });
});

S.test('guard shape includes non-enumerable and symbol own keys and captures its value once', () => {
  const id = 'ctm-b1-own-guard-shape';
  S.db.insertWorkerSession({ ctm_session_id: id, agent: 'claude', runtime_json: '{}', generation: 1 });
  const before = { ...S.db.getWorkerSession(id) };
  const malformed = [
    Object.defineProperty({ expectedGeneration: 1 }, 'extra', { value: true }),
    { expectedGeneration: 1, [Symbol('extra')]: true },
  ];
  for (const guard of malformed) {
    assert.throws(() => S.db.updateWorkerSession(id, { terminal_status: 'failed' }, guard), TypeError,
      'an extra own key cannot disappear merely because it is hidden or a symbol');
    assert.deepEqual({ ...S.db.getWorkerSession(id) }, before);
  }
  const nonEnumerableGuard = Object.defineProperty({}, 'expectedGeneration', { value: 1 });
  assert.equal(S.db.updateWorkerSession(id, { terminal_status: 'exited' }, nonEnumerableGuard), true,
    'one valid own guard remains valid when non-enumerable');
  let reads = 0;
  const accessorGuard = { get expectedGeneration() { reads += 1; return reads === 1 ? 1 : 2; } };
  assert.equal(S.db.updateWorkerSession(id, { terminal_status: 'exited' }, accessorGuard), true);
  assert.equal(reads, 1, 'the validated value is the same captured value bound into SQL');
});

S.test('queue origin: atomic private birth survives ordinary upsert and rejects stale generation', async () => {
  const core = S.db.getDomainDb('core');
  assert.ok(core.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_queue_origin'").get(),
    'the canonical cloned schema includes durable queue-origin authority');
  const queuePolicy = require('../../../lib/queue-session-policy');
  const id = 'queue-origin-private-birth';
  const { generation } = S.db.reserveCodingSessionGeneration(id, 0);
  const payload = { sessionId: id, label: 'Queue fixture', cmd: 'claude', args: [], cwd: S.dbDir,
    sessionData: { provider: 'claude', cwd: S.dbDir, title: 'Queue fixture' } };
  await queuePolicy.runAutomaticRoot({ sessionId: id, agent: 'claude' }, async () => {
    const receipt = await queuePolicy.prepareAttempt({ sessionId: id, generation, attempt: {}, db: S.db });
    const certificate = queuePolicy.certificateForCreate(receipt, id, generation);
    S.db.createSessionWithStartupTask({ ...payload, queueOriginCertificate: certificate });
  });
  const original = S.db.getSessionQueueOrigin(id);
  assert.equal(original.root_ctm_session_id, id);
  assert.equal(original.parent_ctm_session_id, '');
  assert.equal(original.birth_generation, generation);
  assert.equal(original.source_kind, 'automatic');
  S.db.upsertSession(id, { title: 'Renamed fixture', queueOrigin: { rootId: 'forged-root' } });
  assert.deepEqual(S.db.getSessionQueueOrigin(id), original, 'ordinary upsert cannot rewrite origin');
  assert.equal(typeof S.db.setSessionQueueOrigin, 'undefined', 'no public origin setter exists');
  const refused = 'queue-origin-stale-birth';
  const { generation: reserved } = S.db.reserveCodingSessionGeneration(refused, 0);
  const before = core.prepare('SELECT COUNT(*) AS n FROM session_queue_origin').get().n;
  await queuePolicy.runAutomaticRoot({ sessionId: refused, agent: 'claude' }, async () => {
    const receipt = await queuePolicy.prepareAttempt({ sessionId: refused, generation: reserved + 1, attempt: {}, db: S.db });
    const certificate = queuePolicy.certificateForCreate(receipt, refused, reserved + 1);
    assert.throws(() => S.db.createSessionWithStartupTask({ ...payload, sessionId: refused,
      queueOriginCertificate: certificate }), (error) => error.code === 'queue_origin_generation_invalid');
  });
  assert.equal(core.prepare('SELECT COUNT(*) AS n FROM session_queue_origin').get().n, before);
  assert.equal(core.prepare('SELECT 1 FROM ctm_sessions WHERE id=?').get(refused), undefined,
    'origin refusal rolls the entire session transaction back');
  const manual = 'queue-origin-unmarked-owner';
  S.db.createSessionWithStartupTask({ ...payload, sessionId: manual,
    sessionData: { provider: 'claude', queueOrigin: { rootId: id } } });
  assert.equal(S.db.getSessionQueueOrigin(manual), null, 'an ordinary payload cannot confer origin');
  const store = require('../../../lib/storage/session-queue-origin-store').createSessionQueueOriginStore({
    getCoreDb: () => core, getOwnerInstanceId: () => S.db.getCurrentHostedInstanceId() });
  const invented = { sessionId: manual, rootId: manual, parentId: '', generation: 0,
    sourceKind: 'retained', evidenceSha256: 'a'.repeat(64) };
  assert.throws(() => store.backfill([invented]), { code: 'queue_origin_evidence_invalid' },
    'raw root certificates are not resolver evidence');
});

S.test('queue retained evidence excludes claimed roots, includes hidden children and reports lost history', () => {
  const root = 'retained-queue-root', child = 'retained-hidden-child', claimed = 'retained-owner-claim';
  for (const id of [root, child, claimed]) S.db.upsertSession(id, { provider: 'claude', cwd: S.dbDir });
  S.db.insertWorkerSession({ ctm_session_id: child, agent: 'claude', parent_ctm_session_id: root,
    generation: 1 });
  S.db.updateWorkerSession(child, { hidden_at: 'retained-fixture' });
  const store = require('../../../lib/storage/session-queue-origin-store').createSessionQueueOriginStore({
    getCoreDb: () => S.db.getDomainDb('core'), getOwnerInstanceId: () => S.db.getCurrentHostedInstanceId() });
  const raw = JSON.stringify({ contract: 1, current: { key: 'retained-current', sessionId: root },
    history: [{ key: 'owner-current', sessionId: claimed, owner: 'session:owner' }] });
  const snapshot = { canonicalCommonDir: '/canonical-fixture', raw,
    sha256: require('node:crypto').createHash('sha256').update(raw).digest('hex') };
  const result = store.backfill({ snapshots: [snapshot] });
  assert.deepEqual(result.certified, [root, child]);
  assert.equal(store.get(claimed), null);
  assert.equal(store.get(child).parent_ctm_session_id, root);
  assert.equal(store.get(child).root_ctm_session_id, root);
  assert.equal(result.residual.some(row => row.reason === 'history_outside_retained_window'), true);
  assert.throws(() => store.backfill({ snapshots: [{ ...snapshot, sha256: '0'.repeat(64) }] }),
    { code: 'queue_origin_evidence_invalid' });
  const conflict = { ...snapshot, raw: '{bad-json' };
  conflict.sha256 = require('node:crypto').createHash('sha256').update(conflict.raw).digest('hex');
  const unknown = store.backfill({ snapshots: [conflict] });
  assert.deepEqual(unknown.certified, []);
  assert.equal(unknown.residual[0].code, 'UNCERTIFIED_HISTORY');
  const duplicate = JSON.stringify({ contract: 1, current: { key: 'one', sessionId: claimed },
    history: [{ key: 'other', sessionId: claimed }] });
  const ambiguous = { ...snapshot, raw: duplicate,
    sha256: require('node:crypto').createHash('sha256').update(duplicate).digest('hex') };
  assert.deepEqual(store.backfill({ snapshots: [ambiguous] }).certified, []);
  assert.equal(store.get(claimed), null, 'duplicate root evidence cannot certify one arbitrarily');
});