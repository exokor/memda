'use strict';

// The synthetic fixture for
// bin/delegation-outcome-census.js. It builds four throw-away SQLite files and a landing jobs
// directory under a caller-owned temp root -- never a real CTM data dir, never `~/.memda/data`,
// never a bare db.initDb(). Everything is hand-computed: EXPECTED below is the arithmetic the test
// asserts, spelled out so a change in the census that moves a number fails loudly.
//
// The schema statements are the real published DDL (packages/ctm/db.js
// _ensureWorkerSessionsTable, packages/ctm/lib/usage-ledger/schema.js createV1/createV6,
// packages/shared/usage-reporting-schema.js, and the delegate_route_decisions table), copied
// verbatim but for the columns this fixture needs. No real transcript line is copied, no real
// database is opened, and the CLI is spawned with HOME pointed at the temp tree.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SINCE = '2026-10-01T00:00:00Z';
const UNTIL = '2026-10-08T00:00:00Z';
const W0 = Date.parse(SINCE);

const CLAUDE_LEAD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CODEX_LEAD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
// The sentinels: a prompt preview, and an absolute transcript path. Neither may reach
// stdout or the JSON, in any form.
const PROMPT_SENTINEL = 'PROMPT-SENTINEL-9f';
const PATH_SENTINEL = '/home/example/.memda/data/transcripts/fixture.jsonl';

const ROUTE_CLAUDE_DEEPSEEK = 'portkey-int-claude-deepseek';
const ROUTE_CLAUDE_GLM = 'portkey-int-claude-glm';
const ROUTE_CODEX_DEEPSEEK = 'portkey-int-codex-deepseek';
const ROUTE_DSH_GLM = 'portkey-int-dsh-glm';
const DEEPSEEK = 'deepseek-v4p1-flash';
const GLM = 'glm-5-3';

// Every call in the fixture carries the same token shape, so the T2 context column is a single
// hand-computable number: input 100,000 + output 1,000.
const CTX_PER_CALL = 101000;

// 12 launches: claude/codex/dsh x implementation/review x deepseek/glm, 2 resumed (generation >= 2:
// W02, W07), 2 failed (W03 'stopped', W06 'budget'). W12 carries NO core parent at all -- its lead
// edge exists only in usage_delegations, which is how a Codex lead's launch is joined.
const WORKERS = [
  { id: '10000000-0000-4000-8000-000000000001', agent: 'claude', route: ROUTE_CLAUDE_DEEPSEEK, model: DEEPSEEK, profile: 'implementation', generation: 1, terminalStatus: 'report_ready', failureClass: '', parent: CLAUDE_LEAD, thread: null, calls: [200000, 300000] },
  { id: '10000000-0000-4000-8000-000000000002', agent: 'claude', route: ROUTE_CLAUDE_DEEPSEEK, model: DEEPSEEK, profile: 'implementation', generation: 2, terminalStatus: 'report_ready', failureClass: '', parent: CLAUDE_LEAD, thread: null, calls: [100000, 100000, 100000] },
  { id: '10000000-0000-4000-8000-000000000003', agent: 'claude', route: ROUTE_CLAUDE_GLM, model: GLM, profile: 'implementation', generation: 1, terminalStatus: 'failed', failureClass: 'stopped', parent: CLAUDE_LEAD, thread: null, calls: [400000] },
  { id: '10000000-0000-4000-8000-000000000004', agent: 'claude', route: ROUTE_CLAUDE_DEEPSEEK, model: DEEPSEEK, profile: 'review', generation: 1, terminalStatus: 'exited', failureClass: '', parent: CLAUDE_LEAD, thread: null, calls: [120000, 130000] },
  { id: '10000000-0000-4000-8000-000000000005', agent: 'codex', route: ROUTE_CODEX_DEEPSEEK, model: DEEPSEEK, profile: 'implementation', generation: 1, terminalStatus: 'report_ready', failureClass: '', parent: CODEX_LEAD, thread: '01a00000-0000-7000-8000-000000000005', calls: [100000, 200000, 300000, 400000] },
  { id: '10000000-0000-4000-8000-000000000006', agent: 'codex', route: ROUTE_CODEX_DEEPSEEK, model: DEEPSEEK, profile: 'implementation', generation: 1, terminalStatus: 'failed', failureClass: 'budget', parent: CODEX_LEAD, thread: '01a00000-0000-7000-8000-000000000006', calls: [150000, 150000] },
  { id: '10000000-0000-4000-8000-000000000007', agent: 'codex', route: ROUTE_CODEX_DEEPSEEK, model: DEEPSEEK, profile: 'implementation', generation: 2, terminalStatus: 'report_ready', failureClass: '', parent: CODEX_LEAD, thread: '01a00000-0000-7000-8000-000000000007', calls: [100000, 100000, 100000] },
  { id: '10000000-0000-4000-8000-000000000008', agent: 'codex', route: ROUTE_CODEX_DEEPSEEK, model: DEEPSEEK, profile: 'review', generation: 1, terminalStatus: 'exited', failureClass: '', parent: CODEX_LEAD, thread: '01a00000-0000-7000-8000-000000000008', calls: [80000, 90000] },
  { id: '10000000-0000-4000-8000-000000000009', agent: 'codex', route: ROUTE_CODEX_DEEPSEEK, model: DEEPSEEK, profile: 'review', generation: 1, terminalStatus: 'report_ready', failureClass: '', parent: CODEX_LEAD, thread: '01a00000-0000-7000-8000-000000000009', calls: [250000, 250000] },
  { id: '10000000-0000-4000-8000-000000000010', agent: 'dsh', route: ROUTE_DSH_GLM, model: GLM, profile: 'implementation', generation: 1, terminalStatus: 'report_ready', failureClass: '', parent: CLAUDE_LEAD, thread: null, calls: [300000] },
  { id: '10000000-0000-4000-8000-000000000011', agent: 'dsh', route: ROUTE_DSH_GLM, model: GLM, profile: 'review', generation: 1, terminalStatus: 'exited', failureClass: '', parent: CLAUDE_LEAD, thread: null, calls: [50000, 60000] },
  // No core parent: joined to its Codex lead only through usage_delegations.
  { id: '10000000-0000-4000-8000-000000000012', agent: 'dsh', route: ROUTE_DSH_GLM, model: GLM, profile: 'review', generation: 1, terminalStatus: 'report_ready', failureClass: '', parent: '', thread: null, calls: [70000] },
];

// The delegating prompts: claude 4 (workers 1,2,1,2), codex 3 (workers 3,2,1). Lead $ per prompt is
// the sum of the lead's own calls under it.
const PROMPTS = [
  { lead: CLAUDE_LEAD, provider: 'claude', promptId: 'c1', offsetHours: 1, leadMicros: 1000000, workers: ['10000000-0000-4000-8000-000000000001'], sentinel: true },
  { lead: CLAUDE_LEAD, provider: 'claude', promptId: 'c2', offsetHours: 3, leadMicros: 2000000, workers: ['10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000003'] },
  { lead: CLAUDE_LEAD, provider: 'claude', promptId: 'c3', offsetHours: 5, leadMicros: 3000000, workers: ['10000000-0000-4000-8000-000000000004'] },
  { lead: CLAUDE_LEAD, provider: 'claude', promptId: 'c4', offsetHours: 7, leadMicros: 10000000, workers: ['10000000-0000-4000-8000-000000000010', '10000000-0000-4000-8000-000000000011'] },
  { lead: CODEX_LEAD, provider: 'codex', promptId: 'x1', offsetHours: 9, leadMicros: 1000000, workers: ['10000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000006', '10000000-0000-4000-8000-000000000007'] },
  { lead: CODEX_LEAD, provider: 'codex', promptId: 'x2', offsetHours: 11, leadMicros: 2000000, workers: ['10000000-0000-4000-8000-000000000008', '10000000-0000-4000-8000-000000000009'] },
  { lead: CODEX_LEAD, provider: 'codex', promptId: 'x3', offsetHours: 13, leadMicros: 3000000, workers: ['10000000-0000-4000-8000-000000000012'] },
];

const CORE_SCHEMA = `
  CREATE TABLE worker_sessions (
    ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT NOT NULL DEFAULT '', parent_input TEXT NOT NULL DEFAULT '',
    agent TEXT NOT NULL, route_alias TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', report_path TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, terminal_at TEXT NOT NULL DEFAULT '', terminal_status TEXT NOT NULL DEFAULT '',
    failure_json TEXT NOT NULL DEFAULT '', consumed_at TEXT NOT NULL DEFAULT '', acknowledged_at TEXT NOT NULL DEFAULT '',
    hidden_at TEXT NOT NULL DEFAULT '', launch_json TEXT NOT NULL DEFAULT '', runtime_json TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT, parent_agent_session_id TEXT DEFAULT ''
  );
`;

const USAGE_SCHEMA = `
  CREATE TABLE usage_files (
    file_id INTEGER PRIMARY KEY, source_path TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
    session_id TEXT, agent_id TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE usage_calls (
    call_key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '',
    prompt_id TEXT, ts INTEGER NOT NULL, model TEXT, input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
    cache_read INTEGER NOT NULL DEFAULT 0, cache_write_5m INTEGER NOT NULL DEFAULT 0, cache_write_1h INTEGER NOT NULL DEFAULT 0,
    reasoning INTEGER NOT NULL DEFAULT 0, output_final INTEGER NOT NULL DEFAULT 0, basis TEXT NOT NULL DEFAULT 'record',
    cost_micros INTEGER, price_version TEXT, source_file_id INTEGER NOT NULL DEFAULT 1, line_offset INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE usage_prompts (
    session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, ts INTEGER NOT NULL, preview TEXT,
    PRIMARY KEY(session_id, prompt_id)
  );
  CREATE TABLE usage_delegations (
    session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT, worker_ctm_session_id TEXT NOT NULL,
    generation INTEGER NOT NULL, tool TEXT NOT NULL, ts INTEGER NOT NULL, source_file_id INTEGER NOT NULL DEFAULT 1,
    line_offset INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session_id, call_id)
  );
  CREATE TABLE usage_delegation_attempts (
    session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT, tool TEXT NOT NULL, arg_key TEXT,
    ts INTEGER NOT NULL, source_file_id INTEGER NOT NULL DEFAULT 1, line_offset INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(session_id, call_id)
  );
  CREATE TABLE usage_spawns (
    session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL, prompt_id TEXT, PRIMARY KEY(session_id, tool_use_id)
  );
`;

const TARIFF_SCHEMA = `
  CREATE TABLE usage_tariff_snapshots (
    owner TEXT NOT NULL, id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
    schema_version INTEGER, provider TEXT, served_model TEXT, route TEXT, currency TEXT, captured_at TEXT,
    validity_kind TEXT, effective_from TEXT, effective_to TEXT, source_version TEXT, PRIMARY KEY(owner,id)
  );
`;

const DECISIONS_SCHEMA = `
  CREATE TABLE delegate_route_decisions (
    id TEXT PRIMARY KEY, worker_id TEXT, task_class TEXT NOT NULL, harness TEXT NOT NULL,
    champion_route TEXT NOT NULL, champion_model TEXT NOT NULL, chosen_route TEXT NOT NULL, chosen_model TEXT NOT NULL,
    source TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', inputs_json TEXT NOT NULL, created_at TEXT NOT NULL
  );
`;

function iso(offsetHours) { return new Date(W0 + offsetHours * 3600e3).toISOString(); }

/** The ledger session id a worker's calls are stored under (Codex uses its thread id). */
function providerSessionId(worker) { return worker.thread || worker.id; }

function buildCoreDb(file) {
  const db = new DatabaseSync(file);
  db.exec(CORE_SCHEMA);
  const insertWorker = db.prepare(`INSERT INTO worker_sessions
    (ctm_session_id, parent_ctm_session_id, agent, route_alias, model, report_path, created_at, terminal_at,
     terminal_status, failure_json, launch_json, runtime_json, generation)
    VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`);
  WORKERS.forEach((worker, index) => {
    insertWorker.run(
      worker.id, worker.parent, worker.agent, worker.route, worker.model,
      iso(index * 0.25), iso(index * 0.25 + 1), worker.terminalStatus,
      worker.failureClass ? JSON.stringify({ class: worker.failureClass }) : '',
      JSON.stringify({ workerProfile: worker.profile }),
      worker.thread ? JSON.stringify({ providerThreadId: worker.thread }) : JSON.stringify({}),
      worker.generation,
    );
  });
  const insertAgent = db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, parent_agent_session_id) VALUES (?, ?, ?, ?)');
  insertAgent.run(CLAUDE_LEAD, CLAUDE_LEAD, 'claude', '');
  insertAgent.run(CODEX_LEAD, CODEX_LEAD, 'codex', '');
  db.close();
}

function buildUsageDb(file) {
  const db = new DatabaseSync(file);
  db.exec(USAGE_SCHEMA);
  // The transcript path is the path sentinel: the census must never print it.
  db.prepare('INSERT INTO usage_files (file_id, source_path, provider, session_id, agent_id) VALUES (?, ?, ?, ?, ?)')
    .run(1, PATH_SENTINEL, 'codex', CODEX_LEAD, '');
  const insertPrompt = db.prepare('INSERT INTO usage_prompts (session_id, prompt_id, ts, preview) VALUES (?, ?, ?, ?)');
  const insertCall = db.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, prompt_id, ts, model, input, output, cost_micros)
    VALUES (?, ?, ?, '', ?, ?, ?, 100000, 1000, ?)`);
  const insertDelegation = db.prepare(`INSERT INTO usage_delegations
    (session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  let callSeq = 0;
  for (const prompt of PROMPTS) {
    const ts = W0 + prompt.offsetHours * 3600e3;
    insertPrompt.run(prompt.lead, prompt.promptId, ts, prompt.sentinel ? `${PROMPT_SENTINEL} do the thing` : null);
    callSeq += 1;
    insertCall.run(`lead-${callSeq}`, prompt.provider, prompt.lead, prompt.promptId, ts, DEEPSEEK, prompt.leadMicros);
    for (const workerId of prompt.workers) {
      const worker = WORKERS.find((candidate) => candidate.id === workerId);
      insertDelegation.run(prompt.lead, `${prompt.promptId}-${workerId}`, prompt.promptId, worker.id, worker.generation, worker.generation > 1 ? 'resume' : 'delegate', ts);
    }
  }
  for (const worker of WORKERS) {
    const provider = worker.agent === 'claude' ? 'claude' : worker.agent;
    worker.calls.forEach((micros, index) => {
      callSeq += 1;
      insertCall.run(`worker-${worker.id}-${index}`, provider, providerSessionId(worker), null, W0 + 24 * 3600e3 + callSeq * 1000, worker.model, micros);
    });
  }
  db.close();
}

function buildTelemetryDb(file) {
  const db = new DatabaseSync(file);
  db.exec(TARIFF_SCHEMA);
  // deepseek-v4p1-flash HAS a rate; glm-5-3 does not (T7 must list exactly the missing one).
  db.prepare(`INSERT INTO usage_tariff_snapshots (owner, id, payload_json, created_at, schema_version, provider, served_model, route, currency, validity_kind)
    VALUES ('ctm', 't-deepseek', '{}', ?, 2, 'deepseek', ?, ?, 'USD', 'observed')`)
    .run(iso(0), DEEPSEEK, ROUTE_CLAUDE_DEEPSEEK);
  db.close();
}

function buildBrainDb(file) {
  const db = new DatabaseSync(file);
  db.exec(DECISIONS_SCHEMA);
  const insert = db.prepare(`INSERT INTO delegate_route_decisions
    (id, worker_id, task_class, harness, champion_route, champion_model, chosen_route, chosen_model, source, reason, inputs_json, created_at)
    VALUES (?, ?, 'implement', 'codex', ?, ?, ?, ?, ?, '', '{"candidates":[]}', ?)`);
  insert.run('d1', '10000000-0000-4000-8000-000000000005', ROUTE_CODEX_DEEPSEEK, DEEPSEEK, ROUTE_CODEX_DEEPSEEK, DEEPSEEK, 'champion', iso(1));
  insert.run('d2', '10000000-0000-4000-8000-000000000006', ROUTE_CODEX_DEEPSEEK, DEEPSEEK, ROUTE_CODEX_DEEPSEEK, DEEPSEEK, 'champion', iso(2));
  insert.run('d3', '10000000-0000-4000-8000-000000000007', ROUTE_CODEX_DEEPSEEK, DEEPSEEK, ROUTE_CLAUDE_GLM, GLM, 'override', iso(3));
  db.close();
}

function buildLandingJobs(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const jobs = [
    { id: 'job-landed', state: 'landed', submittedBy: { session: CLAUDE_LEAD, pid: 1, cwd: '/home/example/repo' }, tip: 'abc1234', timestamps: { queued: iso(1), started: iso(2), landed: iso(3) } },
    { id: 'job-failed', state: 'failed', submittedBy: { session: CODEX_LEAD, pid: 1, cwd: '/home/example/repo' }, tip: 'abc1234', timestamps: { queued: iso(4), started: iso(5), failed: iso(6) } },
  ];
  for (const job of jobs) fs.writeFileSync(path.join(dir, `${job.id}.json`), `${JSON.stringify(job, null, 2)}\n`);
}

/** Builds the whole fixture under `root` (a caller-owned mkdtemp dir) and returns the paths. */
function buildFixture(root) {
  const dataDir = path.join(root, 'data');
  const landingDir = path.join(root, 'landing', 'jobs');
  fs.mkdirSync(dataDir, { recursive: true });
  buildCoreDb(path.join(dataDir, 'core.db'));
  buildUsageDb(path.join(dataDir, 'usage.db'));
  buildTelemetryDb(path.join(dataDir, 'telemetry.db'));
  buildBrainDb(path.join(dataDir, 'brain.db'));
  buildLandingJobs(landingDir);
  return {
    root,
    dataDir,
    landingDir,
    brainDb: path.join(dataDir, 'brain.db'),
    providerSessionIds: WORKERS.map(providerSessionId),
  };
}

// The hand-computed expectations, keyed by the census's own row shapes. Percentiles use the
// shared `percentile` (floor((n-1)*p)) the census reuses from lead-wait-census.js.
const EXPECTED = Object.freeze({
  t1: [
    'claude|portkey-int-claude-deepseek|deepseek-v4p1-flash|implementation|implement|2',
    'claude|portkey-int-claude-deepseek|deepseek-v4p1-flash|review|explore|1',
    'claude|portkey-int-claude-glm|glm-5-3|implementation|implement|1',
    'codex|portkey-int-codex-deepseek|deepseek-v4p1-flash|implementation|implement|3',
    'codex|portkey-int-codex-deepseek|deepseek-v4p1-flash|review|explore|2',
    'dsh|portkey-int-dsh-glm|glm-5-3|implementation|implement|1',
    'dsh|portkey-int-dsh-glm|glm-5-3|review|explore|2',
  ],
  t2: [
    ['claude', DEEPSEEK, 'implementation', 2, 800000, 0.3, 0.3, 0.4, 2, CTX_PER_CALL],
    ['claude', DEEPSEEK, 'review', 1, 250000, 0.25, 0.25, 0.25, 2, CTX_PER_CALL],
    ['claude', GLM, 'implementation', 1, 400000, 0.4, 0.4, 0.4, 1, CTX_PER_CALL],
    ['codex', DEEPSEEK, 'implementation', 3, 1600000, 0.3, 0.3, 0.533333, 3, CTX_PER_CALL],
    ['codex', DEEPSEEK, 'review', 2, 670000, 0.17, 0.17, 0.335, 2, CTX_PER_CALL],
    ['dsh', GLM, 'implementation', 1, 300000, 0.3, 0.3, 0.3, 1, CTX_PER_CALL],
    ['dsh', GLM, 'review', 2, 180000, 0.07, 0.07, 0.09, 1, CTX_PER_CALL],
  ],
  t2UsdMicrosTotal: 4200000,
  t2CallCountTotal: 25,
  t3: [
    ['claude', DEEPSEEK, 'implementation', 2, { report_ready: 2 }, {}, { g1: 1, g2: 1 }],
    ['claude', DEEPSEEK, 'review', 1, { exited: 1 }, {}, { g1: 1 }],
    ['claude', GLM, 'implementation', 1, { failed: 1 }, { stopped: 1 }, { g1: 1 }],
    ['codex', DEEPSEEK, 'implementation', 3, { failed: 1, report_ready: 2 }, { budget: 1 }, { g1: 2, g2: 1 }],
    ['codex', DEEPSEEK, 'review', 2, { exited: 1, report_ready: 1 }, {}, { g1: 2 }],
    ['dsh', GLM, 'implementation', 1, { report_ready: 1 }, {}, { g1: 1 }],
    ['dsh', GLM, 'review', 2, { exited: 1, report_ready: 1 }, {}, { g1: 2 }],
  ],
  t4: [
    ['portkey-int-claude-deepseek', DEEPSEEK, 'explore', 1, 0, 0, 0, 0, 1],
    ['portkey-int-claude-deepseek', DEEPSEEK, 'implement', 2, 0, 1, 0, 0, 1],
    ['portkey-int-claude-glm', GLM, 'implement', 1, 0, 0, 0, 1, 0],
    ['portkey-int-codex-deepseek', DEEPSEEK, 'explore', 2, 0, 0, 0, 0, 2],
    ['portkey-int-codex-deepseek', DEEPSEEK, 'implement', 3, 0, 1, 0, 1, 1],
    ['portkey-int-dsh-glm', GLM, 'implement', 1, 0, 0, 0, 0, 1],
    ['portkey-int-dsh-glm', GLM, 'explore', 2, 0, 0, 0, 0, 2],
  ],
  // [lead, delegating_prompts, lead_usd_p50, lead_usd_p90, workers_p50, workers_p90]
  t5: [
    ['claude', 4, 2, 3, 1, 2],
    ['codex', 3, 2, 2, 2, 2],
  ],
  t6: { champion: 2, override: 1 },
  t7: [GLM],
  landing: { landed: 1, jobs: 2 },
  models: [DEEPSEEK, GLM],
});

module.exports = {
  SINCE, UNTIL, W0, EXPECTED, WORKERS, PROMPTS, CTX_PER_CALL,
  CLAUDE_LEAD, CODEX_LEAD, PROMPT_SENTINEL, PATH_SENTINEL,
  DEEPSEEK, GLM, buildFixture, providerSessionId,
  // The 12 ledger session ids the fixture's worker calls are stored under (Codex uses its thread
  // id). Hand-listed here so the independent SUM is genuinely independent of the census.
  providerSessionIds: WORKERS.map(providerSessionId),
};
