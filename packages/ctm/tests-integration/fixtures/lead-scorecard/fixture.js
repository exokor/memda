'use strict';

// The synthetic fixture for
// bin/lead-scorecard.js. It builds three throw-away SQLite files (core.db, usage.db, brain.db) and a
// landing jobs directory under a caller-owned temp root -- never a real CTM data dir, never
// `~/.memda/data`, never a bare db.initDb(). Everything is hand-computed: EXPECTED below is the
// arithmetic the test asserts, spelled out so a change in the scorecard that moves a number fails
// loudly.
//
// The schema statements mirror the real published DDL (packages/ctm/lib/usage-ledger/schema.js
// createV4/createV6/createV7, packages/ctm/db.js worker_sessions, lib/migrations/v1-schema-split.js
// agent_sessions, packages/ctm/db.js sessions, packages/agent/brain/helper-rules-schema.js), reduced to
// the columns this fixture needs. No real transcript line is copied, no real database is opened, and
// the CLI is spawned with HOME pointed at the temp tree.
//
// The three leads this fixture names:
//   * CLAUDE_LEAD -- 2 tasks, 3 workers: W1 gen1, W2 gen2 (a RESUME), W3 gen1 with an OVERRIDE route
//     decision. W1/W2 sit in task C1, W3 in task C2.
//   * CODEX_LEAD  -- 1 task, one ACCEPTED delegation (W4) plus a REFUSED attempt (an attempt row with
//     no usage_delegations row for the same (session_id, call_id)).
//   * SOLO_LEAD   -- 1 task, no delegation at all.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SINCE = '2026-10-01T00:00:00Z';
const UNTIL = '2026-10-15T00:00:00Z';
const W0 = Date.parse(SINCE);
const HOUR = 3600e3;

const CLAUDE_LEAD = 'c1000000-0000-4000-8000-000000000001';
const CLAUDE_MODEL = 'claude-opus-5-5';
const CODEX_LEAD = 'c2000000-0000-4000-8000-000000000002';
const CODEX_THREAD = 'codex-thread-0002';
const CODEX_MODEL = 'gpt-5-codex';
const SOLO_LEAD = 'c3000000-0000-4000-8000-000000000003';
const SOLO_MODEL = 'claude-sonnet-5-5';
// The refix job's submitting session: deliberately NOT one of the three leads, so its own landing
// can never be counted as a task's `landed` while its PATH overlap still proves `refixed`.
const REFIX_SESSION = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

// The sentinels: a prompt/turn text, and an absolute transcript path. Neither may reach stdout
// or the JSON, in any form.
const PROMPT_SENTINEL = 'PROMPT-SENTINEL-9f';
const PATH_SENTINEL = '/home/example-memda/.memda/data/transcripts/fixture.jsonl';

const W1 = 'e1000000-0000-4000-8000-000000000001';
const W2 = 'e2000000-0000-4000-8000-000000000002';
const W3 = 'e3000000-0000-4000-8000-000000000003';
const W4 = 'e4000000-0000-4000-8000-000000000004';
const W4_THREAD = 'codex-thread-w4';

// One row per worker_sessions row. `taskClass` is launch_json.task.class (the task card),
// `routeSource` is launch_json.routeDecision.source, and `basis` / `champion` are the
// routeDecision.basis and routeDecision.champion.model. A missing `basis` stays missing on the
// launch — that is the "no reason recorded" case the scorecard counts, never the empty string.
const WORKERS = [
  { id: W1, lead: CLAUDE_LEAD, agent: 'claude', model: 'deepseek-v4p1-flash', taskClass: 'implement', routeSource: 'champion', champion: 'deepseek-v4p1-flash', generation: 1, terminalStatus: 'report_ready', thread: null },
  { id: W2, lead: CLAUDE_LEAD, agent: 'claude', model: 'deepseek-v4p1-flash', taskClass: 'implement', routeSource: 'champion', champion: 'deepseek-v4p1-flash', generation: 2, terminalStatus: 'report_ready', thread: null },
  { id: W3, lead: CLAUDE_LEAD, agent: 'claude', model: 'glm-5-3', taskClass: 'review', routeSource: 'override', basis: 'owner_words', champion: 'deepseek-v4p1-flash', generation: 1, terminalStatus: 'report_ready', thread: null },
  { id: W4, lead: CODEX_LEAD, agent: 'codex', model: 'deepseek-v4p1-flash', taskClass: 'debug', routeSource: 'champion', champion: 'deepseek-v4p1-flash', generation: 1, terminalStatus: 'report_ready', thread: W4_THREAD },
];

// usage_task_turns rows. `relation` is the COALESCE(user_relation, judge_relation, rule_relation) the
// scorecard uses to split a session's turns into tasks. Assistant rows are present because the
// `questions` column counts assistant turns whose text ends with '?'.
//   C1 = [c-t1, c-t2, c-t3]  (W0+1h .. W0+1h30m)   C2 = [c-t4, c-t5] (W0+5h .. W0+5h20m)
//   X1 = [x-t1, x-t2]        (W0+9h .. W0+9h15m)   N1 = [n-t1]       (W0+4d)
const TURNS = [
  { ctm: CLAUDE_LEAD, key: 'c-t1', position: '00000001', ts: W0 + 1 * HOUR, kind: 'human', relation: 'starts_new_task', text: `${PROMPT_SENTINEL} do the thing` },
  { ctm: CLAUDE_LEAD, key: 'c-t2', position: '00000002', ts: W0 + 1 * HOUR + 600e3, kind: 'assistant', relation: 'continues_current_task', text: `${PROMPT_SENTINEL} should I proceed?` },
  { ctm: CLAUDE_LEAD, key: 'c-t3', position: '00000003', ts: W0 + 1 * HOUR + 1800e3, kind: 'human', relation: 'continues_current_task', text: 'yes, and check the second file' },
  { ctm: CLAUDE_LEAD, key: 'c-t4', position: '00000004', ts: W0 + 5 * HOUR, kind: 'human', relation: 'starts_new_task', text: 'second task please' },
  { ctm: CLAUDE_LEAD, key: 'c-t5', position: '00000005', ts: W0 + 5 * HOUR + 1200e3, kind: 'assistant', relation: 'continues_current_task', text: 'Anything else?' },
  { ctm: CODEX_LEAD, key: 'x-t1', position: '00000001', ts: W0 + 9 * HOUR, kind: 'human', relation: 'starts_new_task', text: 'codex task' },
  { ctm: CODEX_LEAD, key: 'x-t2', position: '00000002', ts: W0 + 9 * HOUR + 900e3, kind: 'assistant', relation: 'continues_current_task', text: 'Proceed?' },
  { ctm: SOLO_LEAD, key: 'n-t1', position: '00000001', ts: W0 + 96 * HOUR, kind: 'human', relation: 'starts_new_task', text: 'solo work, no delegation' },
];

// usage_calls rows: lead calls (agent_id '') and worker calls. `session` is the LEADER's provider
// session id (a ctm id for Claude, the Codex thread id for Codex) or a worker's provider session id.
const CALLS = [
  { key: 'lc1', provider: 'claude', session: CLAUDE_LEAD, prompt: 'p1', ts: W0 + 1 * HOUR, model: CLAUDE_MODEL, micros: 2_000_000 },
  { key: 'lc2', provider: 'claude', session: CLAUDE_LEAD, prompt: 'p1', ts: W0 + 1 * HOUR + 300e3, model: CLAUDE_MODEL, micros: 1_000_000 },
  { key: 'lc3', provider: 'claude', session: CLAUDE_LEAD, prompt: 'p2', ts: W0 + 5 * HOUR, model: CLAUDE_MODEL, micros: 500_000 },
  { key: 'lc4', provider: 'codex', session: CODEX_THREAD, prompt: 'x1', ts: W0 + 9 * HOUR, model: CODEX_MODEL, micros: 4_000_000 },
  { key: 'wc1', provider: 'claude', session: W1, prompt: null, ts: W0 + 1 * HOUR + 60e3, model: 'deepseek-v4p1-flash', micros: 200_000 },
  { key: 'wc2', provider: 'claude', session: W1, prompt: null, ts: W0 + 1 * HOUR + 120e3, model: 'deepseek-v4p1-flash', micros: 100_000 },
  { key: 'wc3', provider: 'claude', session: W2, prompt: null, ts: W0 + 1 * HOUR + 660e3, model: 'deepseek-v4p1-flash', micros: 400_000 },
  { key: 'wc4', provider: 'claude', session: W3, prompt: null, ts: W0 + 5 * HOUR + 60e3, model: 'glm-5-3', micros: 100_000 },
  { key: 'wc5', provider: 'codex', session: W4_THREAD, prompt: null, ts: W0 + 9 * HOUR + 60e3, model: 'deepseek-v4p1-flash', micros: 300_000 },
];

// usage_delegations rows (the ACCEPTED launch edges), keyed by the lead's own provider session.
const DELEGATIONS = [
  { session: CLAUDE_LEAD, call: 'd1', prompt: 'p1', worker: W1, generation: 1, tool: 'delegate', ts: W0 + 1 * HOUR },
  { session: CLAUDE_LEAD, call: 'd2', prompt: 'p1', worker: W2, generation: 2, tool: 'resume', ts: W0 + 1 * HOUR + 600e3 },
  { session: CLAUDE_LEAD, call: 'd3', prompt: 'p2', worker: W3, generation: 1, tool: 'delegate', ts: W0 + 5 * HOUR },
  { session: CODEX_THREAD, call: 'd4', prompt: 'x1', worker: W4, generation: 1, tool: 'delegate', ts: W0 + 9 * HOUR },
];

// usage_delegation_attempts rows (every launch call the lead MADE). `att-refused` has no matching
// usage_delegations row for (session_id, call_id): that is the refusal the X1 task must count.
const ATTEMPTS = [
  { session: CLAUDE_LEAD, call: 'd1', tool: 'delegate', arg: 'k1', ts: W0 + 1 * HOUR },
  { session: CLAUDE_LEAD, call: 'd2', tool: 'resume', arg: 'k2', ts: W0 + 1 * HOUR + 600e3 },
  { session: CLAUDE_LEAD, call: 'd3', tool: 'delegate', arg: 'k3', ts: W0 + 5 * HOUR },
  { session: CODEX_THREAD, call: 'd4', tool: 'delegate', arg: 'k4', ts: W0 + 9 * HOUR },
  { session: CODEX_THREAD, call: 'att-refused', tool: 'delegate', arg: 'k5', ts: W0 + 9 * HOUR + 300e3 },
];

// helper_outcomes rows (kind 'delegate') the brain DB carries. Only the W2 row is NOT accepted.
const HELPER_OUTCOMES = [
  { id: 'h1', worker: W1, decision: 'accepted', label: null },
  { id: 'h2', worker: W2, decision: 'fallback', label: null },
  { id: 'h3', worker: W3, decision: null, label: 'accepted' },
  { id: 'h4', worker: W4, decision: 'accepted', label: null },
];

// The landing jobs. `changedPaths` is the changed-paths list `refixed` needs; job 4 is a
// LATER landed job that touches the same path but sits past the 7-day window, so it must NOT count.
const JOBS = [
  { id: 'job-c1', job: { id: 'job-c1', state: 'landed', submittedBy: { session: CLAUDE_LEAD, pid: 1, cwd: '/home/example-memda/repo' }, tip: 'deadbeef', timestamps: { queued: iso(W0 + 2 * HOUR), started: iso(W0 + 2.5 * HOUR), landed: iso(W0 + 3 * HOUR) }, changedPaths: ['src/a.js', 'src/b.js'] } },
  { id: 'job-c1-refix', job: { id: 'job-c1-refix', state: 'landed', submittedBy: { session: REFIX_SESSION, pid: 2, cwd: '/home/example-memda/repo' }, tip: 'deadbeef', timestamps: { queued: iso(W0 + 50 * HOUR), started: iso(W0 + 50.5 * HOUR), landed: iso(W0 + 51 * HOUR) }, changedPaths: ['src/b.js'] } },
  { id: 'job-failed', job: { id: 'job-failed', state: 'failed', submittedBy: { session: CLAUDE_LEAD, pid: 3, cwd: '/home/example-memda/repo' }, tip: 'deadbeef', timestamps: { queued: iso(W0 + 4 * HOUR), started: iso(W0 + 4.5 * HOUR), failed: iso(W0 + 5 * HOUR) } } },
  { id: 'job-c1-late', job: { id: 'job-c1-late', state: 'landed', submittedBy: { session: REFIX_SESSION, pid: 4, cwd: '/home/example-memda/repo' }, tip: 'deadbeef', timestamps: { queued: iso(W0 + 242 * HOUR), started: iso(W0 + 242.5 * HOUR), landed: iso(W0 + 243 * HOUR) }, changedPaths: ['src/b.js'] } },
];

const USAGE_SCHEMA = `
  CREATE TABLE usage_files (
    file_id INTEGER PRIMARY KEY, source_path TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
    session_id TEXT, agent_id TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE usage_task_turns (
    ctm_session_id TEXT NOT NULL, turn_key TEXT NOT NULL, position_key TEXT NOT NULL, ts INTEGER,
    kind TEXT NOT NULL, text TEXT,
    rule_relation TEXT CHECK(rule_relation IN ('starts_new_task','continues_current_task')),
    judge_relation TEXT CHECK(judge_relation IN ('starts_new_task','continues_current_task')),
    user_relation TEXT CHECK(user_relation IN ('starts_new_task','continues_current_task')),
    PRIMARY KEY(ctm_session_id,turn_key)
  );
  CREATE TABLE usage_calls (
    call_key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '',
    prompt_id TEXT, ts INTEGER NOT NULL, model TEXT, cost_micros INTEGER
  );
  CREATE TABLE usage_prompts (
    session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, ts INTEGER NOT NULL, preview TEXT,
    PRIMARY KEY(session_id, prompt_id)
  );
  CREATE TABLE usage_delegations (
    session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT, worker_ctm_session_id TEXT NOT NULL,
    generation INTEGER NOT NULL, tool TEXT NOT NULL, ts INTEGER NOT NULL,
    PRIMARY KEY(session_id, call_id)
  );
  CREATE TABLE usage_delegation_attempts (
    session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT, tool TEXT NOT NULL, arg_key TEXT,
    ts INTEGER NOT NULL, PRIMARY KEY(session_id, call_id)
  );
`;

const CORE_SCHEMA = `
  CREATE TABLE worker_sessions (
    ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL,
    route_alias TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT '',
    terminal_at TEXT NOT NULL DEFAULT '', terminal_status TEXT NOT NULL DEFAULT '',
    launch_json TEXT NOT NULL DEFAULT '', runtime_json TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT DEFAULT 'claude',
    parent_agent_session_id TEXT DEFAULT '', model TEXT DEFAULT '', model_selected TEXT DEFAULT ''
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, agent_session_id TEXT DEFAULT '', provider TEXT DEFAULT 'claude', model TEXT DEFAULT ''
  );
`;

const BRAIN_SCHEMA = `
  CREATE TABLE helper_outcomes (
    id TEXT PRIMARY KEY, worker_id TEXT, kind TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
    label TEXT, decision TEXT, task_class TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

function iso(ms) { return new Date(ms).toISOString(); }

function buildUsageDb(file) {
  const db = new DatabaseSync(file);
  db.exec(USAGE_SCHEMA);
  // The transcript path is the path sentinel: the scorecard must never print it.
  db.prepare('INSERT INTO usage_files (file_id, source_path, provider, session_id, agent_id) VALUES (?, ?, ?, ?, ?)')
    .run(1, PATH_SENTINEL, 'claude', CLAUDE_LEAD, '');

  const insertTurn = db.prepare(`INSERT INTO usage_task_turns
    (ctm_session_id, turn_key, position_key, ts, kind, text, rule_relation) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const turn of TURNS) insertTurn.run(turn.ctm, turn.key, turn.position, turn.ts, turn.kind, turn.text, turn.relation);

  const insertCall = db.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, prompt_id, ts, model, cost_micros) VALUES (?, ?, ?, '', ?, ?, ?, ?)`);
  for (const call of CALLS) insertCall.run(call.key, call.provider, call.session, call.prompt, call.ts, call.model, call.micros);

  const insertPrompt = db.prepare('INSERT INTO usage_prompts (session_id, prompt_id, ts, preview) VALUES (?, ?, ?, ?)');
  insertPrompt.run(CLAUDE_LEAD, 'p1', W0 + 1 * HOUR, `${PROMPT_SENTINEL} do the thing`);
  insertPrompt.run(CLAUDE_LEAD, 'p2', W0 + 5 * HOUR, 'second task please');
  insertPrompt.run(CODEX_THREAD, 'x1', W0 + 9 * HOUR, 'codex task');

  const insertDelegation = db.prepare(`INSERT INTO usage_delegations
    (session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const edge of DELEGATIONS) insertDelegation.run(edge.session, edge.call, edge.prompt, edge.worker, edge.generation, edge.tool, edge.ts);

  const insertAttempt = db.prepare(`INSERT INTO usage_delegation_attempts
    (session_id, call_id, prompt_id, tool, arg_key, ts) VALUES (?, ?, NULL, ?, ?, ?)`);
  for (const attempt of ATTEMPTS) insertAttempt.run(attempt.session, attempt.call, attempt.tool, attempt.arg, attempt.ts);
  db.close();
}

function buildCoreDb(file) {
  const db = new DatabaseSync(file);
  db.exec(CORE_SCHEMA);
  const insertWorker = db.prepare(`INSERT INTO worker_sessions
    (ctm_session_id, parent_ctm_session_id, agent, route_alias, model, created_at, terminal_at, terminal_status, launch_json, runtime_json, generation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const worker of WORKERS) {
    const launch = {
      workerProfile: 'implementation',
      task: { class: worker.taskClass },
      routeDecision: {
        source: worker.routeSource,
        ...(worker.basis ? { basis: worker.basis } : {}),
        ...(worker.champion ? { champion: { route: '', model: worker.champion } } : {}),
      },
    };
    insertWorker.run(
      worker.id, worker.lead, worker.agent, `portkey-int-${worker.agent}-deepseek`, worker.model,
      iso(W0 + 1 * HOUR), iso(W0 + 2 * HOUR), worker.terminalStatus,
      JSON.stringify(launch),
      worker.thread ? JSON.stringify({ providerThreadId: worker.thread }) : JSON.stringify({}),
      worker.generation,
    );
  }
  const insertAgent = db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, parent_agent_session_id, model, model_selected) VALUES (?, ?, ?, \'\', ?, ?)');
  insertAgent.run(CLAUDE_LEAD, CLAUDE_LEAD, 'claude', 'claude-opus-5-4', CLAUDE_MODEL);
  insertAgent.run(CODEX_THREAD, CODEX_LEAD, 'codex', 'gpt-5-codex-preview', CODEX_MODEL);
  insertAgent.run(SOLO_LEAD, SOLO_LEAD, 'claude', 'claude-sonnet-5-4', SOLO_MODEL);
  db.close();
}

function buildBrainDb(file) {
  const db = new DatabaseSync(file);
  db.exec(BRAIN_SCHEMA);
  const insert = db.prepare('INSERT INTO helper_outcomes (id, worker_id, kind, seq, label, decision, task_class, created_at) VALUES (?, ?, \'delegate\', ?, ?, ?, ?, ?)');
  HELPER_OUTCOMES.forEach((row, index) => {
    const worker = WORKERS.find((candidate) => candidate.id === row.worker);
    insert.run(row.id, row.worker, index + 1, row.label, row.decision, worker.taskClass, iso(W0 + (index + 1) * HOUR));
  });
  db.close();
}

function buildLandingJobs(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const entry of JOBS) fs.writeFileSync(path.join(dir, `${entry.id}.json`), `${JSON.stringify(entry.job, null, 2)}\n`);
}

/** Builds the whole fixture under `root` (a caller-owned mkdtemp dir) and returns the paths. */
function buildFixture(root) {
  const dataDir = path.join(root, 'data');
  const landingDir = path.join(root, 'landing', 'jobs');
  fs.mkdirSync(dataDir, { recursive: true });
  buildCoreDb(path.join(dataDir, 'core.db'));
  buildUsageDb(path.join(dataDir, 'usage.db'));
  buildBrainDb(path.join(dataDir, 'brain.db'));
  buildLandingJobs(landingDir);
  return { root, dataDir, landingDir, brainDb: path.join(dataDir, 'brain.db') };
}

// The hand-computed expectations, in the scorecard's own row shape. Medians use the shared
// `percentile(sorted, 0.5) === sorted[floor(0.5 * (n - 1))]` the scorecard reuses from
// lead-wait-census.js, so an even-sized group takes the LOWER neighbour.
//
// A task tuple is
//   [lead_harness, lead_model, task_class, landed, refixed, user_corrections,
//    usd_lead, usd_worker, usd_total, launches, first_try_accepted_share, override_share,
//    refusals, worker_class_share, wall_s, user_turns, questions]
const EXPECTED = Object.freeze({
  tasks: [
    ['claude', CLAUDE_MODEL, 'implement', 1, 1, null, 3, 0.7, 3.7, 2, 0.5, 0, 0, null, 1800, 2, 1],
    ['claude', CLAUDE_MODEL, 'review', 0, 0, null, 0.5, 0.1, 0.6, 1, 1, 1, 0, null, 1200, 1, 1],
    ['codex', CODEX_MODEL, 'debug', 0, 0, null, 4, 0.3, 4.3, 1, 1, 0, 1, null, 900, 1, 1],
    ['claude', SOLO_MODEL, 'none', 0, 0, null, 0, 0, 0, 0, null, null, 0, null, 0, 1, 0],
  ],
  // --by lead_model: n tasks per key plus the median of every numeric column.
  byLeadModel: [
    ['claude-opus-5-5', 2, { usd_lead: 0.5, usd_worker: 0.1, usd_total: 0.6, launches: 1, first_try_accepted_share: 0.5, override_share: 0, refusals: 0, wall_s: 1200, user_turns: 1, questions: 1, landed: 0, refixed: 0 }],
    ['gpt-5-codex', 1, { usd_lead: 4, usd_worker: 0.3, usd_total: 4.3, launches: 1, first_try_accepted_share: 1, override_share: 0, refusals: 1, wall_s: 900, user_turns: 1, questions: 1, landed: 0, refixed: 0 }],
    ['claude-sonnet-5-5', 1, { usd_lead: 0, usd_worker: 0, usd_total: 0, launches: 0, first_try_accepted_share: null, override_share: null, refusals: 0, wall_s: 0, user_turns: 1, questions: 0, landed: 0, refixed: 0 }],
  ],
  // --by harness.
  byHarness: [
    ['claude', 3, { usd_lead: 0.5, usd_worker: 0.1, usd_total: 0.6, launches: 1, first_try_accepted_share: 0.5, override_share: 0, refusals: 0, wall_s: 1200, user_turns: 1, questions: 1, landed: 0, refixed: 0 }],
    ['codex', 1, { usd_lead: 4, usd_worker: 0.3, usd_total: 4.3, launches: 1, first_try_accepted_share: 1, override_share: 0, refusals: 1, wall_s: 900, user_turns: 1, questions: 1, landed: 0, refixed: 0 }],
  ],
  // --by task_class.
  byTaskClass: [
    ['implement', 1, { usd_lead: 3, usd_worker: 0.7, usd_total: 3.7, launches: 2, first_try_accepted_share: 0.5, override_share: 0, refusals: 0, wall_s: 1800, user_turns: 2, questions: 1, landed: 1, refixed: 1 }],
    ['review', 1, { usd_lead: 0.5, usd_worker: 0.1, usd_total: 0.6, launches: 1, first_try_accepted_share: 1, override_share: 1, refusals: 0, wall_s: 1200, user_turns: 1, questions: 1, landed: 0, refixed: 0 }],
    ['debug', 1, { usd_lead: 4, usd_worker: 0.3, usd_total: 4.3, launches: 1, first_try_accepted_share: 1, override_share: 0, refusals: 1, wall_s: 900, user_turns: 1, questions: 1, landed: 0, refixed: 0 }],
    ['none', 1, { usd_lead: 0, usd_worker: 0, usd_total: 0, launches: 0, first_try_accepted_share: null, override_share: null, refusals: 0, wall_s: 0, user_turns: 1, questions: 0, landed: 0, refixed: 0 }],
  ],
  taskCount: 4,
  landedJobsSeen: 3,
});

/* ------------------------------------------------------------------ *
 * The OVERRIDE fixture
 * ------------------------------------------------------------------ */

// One lead, one task, ONE delegation edge per override bucket. Deliberately SEPARATE from the
// fixture above: the buckets are a property of a single edge, and adding seven workers to the
// fixture would move every hand-computed number in EXPECTED (launches, override_share, the medians)
// for no extra coverage. Same schema strings, its own caller-owned temp root, no brain DB.
const OVERRIDE_LEAD = 'c4000000-0000-4000-8000-000000000004';
const OVERRIDE_MODEL = 'claude-opus-5-5';
const OVERRIDE_TS = W0 + 1 * HOUR;
const overrideWorkerId = (n) => `e5000000-0000-4000-8000-00000000000${n}`;

// `champion` '' means no pick was recorded at all (a row written before this feature existed): that is the
// `legacy_unknown` bucket, never "same as the pick". `basis` '' means the gate recorded none.
const OVERRIDE_WORKERS = [
  { id: overrideWorkerId(1), model: 'glm-5-3', source: 'override', basis: 'owner_words', champion: 'deepseek-v4p1-flash', reason: 'owner asked for glm' },
  { id: overrideWorkerId(2), model: 'glm-5-3', source: 'override', basis: 'ruling', champion: 'deepseek-v4p1-flash', reason: 'program ruling' },
  { id: overrideWorkerId(3), model: 'glm-5-3', source: 'override', basis: 'champion_unservable', champion: 'deepseek-v4p1-flash', reason: 'the pick was down' },
  { id: overrideWorkerId(4), model: 'glm-5-3', source: 'override', basis: '', champion: 'deepseek-v4p1-flash', reason: 'the lead decided' },
  { id: overrideWorkerId(5), model: 'deepseek-v4p1-flash', source: 'override', basis: '', champion: 'deepseek-v4p1-flash', reason: 'served the pick' },
  { id: overrideWorkerId(6), model: 'glm-5-3', source: 'override', basis: '', champion: '', reason: '' },
  { id: overrideWorkerId(7), model: 'deepseek-v4p1-flash', source: 'champion', basis: '', champion: 'deepseek-v4p1-flash', reason: '' },
];

// Hand-computed: one edge each -- four off-pick (three with a recorded basis, one without), one
// override that served the pick, one override with no pick recorded, and one champion control.
const OVERRIDE_EXPECTED = Object.freeze({ owner_words: 1, ruling: 1, champion_unservable: 1, unbased: 1, same_as_champion: 1, legacy_unknown: 1 });

/** Builds the override fixture under `root` and returns the same paths `buildFixture` does. */
function buildOverrideFixture(root) {
  const dataDir = path.join(root, 'data');
  const landingDir = path.join(root, 'landing', 'jobs');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(landingDir, { recursive: true }); // no job files: `refixed` is n/a, as documented

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(CORE_SCHEMA);
  const insertWorker = core.prepare(`INSERT INTO worker_sessions
    (ctm_session_id, parent_ctm_session_id, agent, route_alias, model, created_at, terminal_at, terminal_status, launch_json, runtime_json, generation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const worker of OVERRIDE_WORKERS) {
    const launch = {
      workerProfile: 'implementation',
      task: { class: 'implement' },
      routeDecision: {
        source: worker.source,
        reason: worker.reason,
        ...(worker.champion ? { champion: { route: '', model: worker.champion } } : {}),
        ...(worker.basis ? { basis: worker.basis, basis_ref: null } : {}),
      },
    };
    insertWorker.run(worker.id, OVERRIDE_LEAD, 'claude', 'portkey-int-claude-deepseek', worker.model, iso(OVERRIDE_TS), iso(OVERRIDE_TS + HOUR), 'report_ready', JSON.stringify(launch), JSON.stringify({}), 1);
  }
  core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, parent_agent_session_id, model, model_selected) VALUES (?, ?, ?, \'\', ?, ?)')
    .run(OVERRIDE_LEAD, OVERRIDE_LEAD, 'claude', 'claude-opus-5-4', OVERRIDE_MODEL);
  core.close();

  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec(USAGE_SCHEMA);
  const insertTurn = usage.prepare(`INSERT INTO usage_task_turns
    (ctm_session_id, turn_key, position_key, ts, kind, text, rule_relation) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insertTurn.run(OVERRIDE_LEAD, 'o-t1', '00000001', OVERRIDE_TS, 'human', 'one task, one edge per bucket', 'starts_new_task');
  insertTurn.run(OVERRIDE_LEAD, 'o-t2', '00000002', OVERRIDE_TS + 1800e3, 'assistant', 'done', 'continues_current_task');
  const insertEdge = usage.prepare(`INSERT INTO usage_delegations
    (session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts) VALUES (?, ?, NULL, ?, 1, 'delegate', ?)`);
  OVERRIDE_WORKERS.forEach((worker, index) => insertEdge.run(OVERRIDE_LEAD, `od${index + 1}`, worker.id, OVERRIDE_TS + index * 1000));
  usage.close();

  return { root, dataDir, landingDir, brainDb: null };
}

module.exports = {
  SINCE, UNTIL, W0, HOUR, EXPECTED, WORKERS, TURNS, CALLS, DELEGATIONS, ATTEMPTS, HELPER_OUTCOMES, JOBS,
  CLAUDE_LEAD, CODEX_LEAD, CODEX_THREAD, SOLO_LEAD, REFIX_SESSION, PROMPT_SENTINEL, PATH_SENTINEL,
  CLAUDE_MODEL, CODEX_MODEL, SOLO_MODEL, buildFixture,
  OVERRIDE_LEAD, OVERRIDE_MODEL, OVERRIDE_TS, OVERRIDE_WORKERS, OVERRIDE_EXPECTED, buildOverrideFixture,
};
