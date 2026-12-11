'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');


function tmpDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-blind-${tag}-`));
  S.cleanups.push(dir);
  return dir;
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}
function readJsonl(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}
function collector() {
  let text = '';
  return { write: (chunk) => { text += chunk; }, get: () => text };
}

// ── --build packet schema + blindness (synthetic temp brain fixture) ──────────────────────

function buildFixture() {
  const dir = tmpDir('build');
  const db = S.cloneDb(dir, { name: 'brain.db' });
  const RECEIPT_A = 'rcpt-fixture-alpha';
  const RECEIPT_B = 'rcpt-fixture-beta';
  const NOTE_A = 'note-fixture-alpha';
  const NOTE_B = 'note-fixture-beta';
  const insert = db.prepare(
    'INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed, status, valid_from, extraction_method, metadata_json) '
    + 'VALUES (@id,@category,@subject,@predicate,@object,@first_seen,@last_confirmed,@status,@valid_from,@extraction_method,@metadata_json)',
  );
  // A canonical owner assertion (`body` present) is what `_projection` renders as the delivered record,
  // so the packet's `note` exercises the SAME text the judge card shows — header id included.
  const note = (id, type, body) => ({
    id, category: 'agent_memory', subject: 'subj', predicate: 'pred', object: 'obj',
    first_seen: '2026-11-27T00:00:00Z', last_confirmed: '2026-11-27T00:00:00Z',
    status: 'active', valid_from: '2026-11-27T00:00:00Z', extraction_method: 'llm',
    metadata_json: JSON.stringify({ agent_memory: { type, summary: `${type} summary`, body } }),
  });
  insert.run(note(NOTE_A, 'project_log', 'Alpha delivered body'));
  insert.run(note(NOTE_B, 'preference', 'Beta delivered body'));
  const judge = db.prepare(
    'INSERT INTO memory_judgments (receipt_id, note_id, judge, relevance, arm, rubric_version, session_id, prompt_id, injected_at_ms, judged_at, pool_source) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  );
  judge.run(RECEIPT_A, NOTE_A, 'model', 'relevant', 'inject', S.RUBRIC, 'sess-1', 'p1', Date.parse('2026-11-27T01:00:00Z'), '2026-11-27T01:00:00Z', 'ledger');
  judge.run(RECEIPT_B, NOTE_B, 'model', 'irrelevant', 'inject', S.RUBRIC, 'sess-1', 'p2', Date.parse('2026-11-27T02:00:00Z'), '2026-11-27T02:00:00Z', 'ledger');
  const brain = {
    getDb: () => db,
    getKnowledge: (id) => db.prepare('SELECT * FROM knowledge WHERE id = ?').get(String(id)) || null,
  };
  // A turn reader with NEUTRAL text: the fixture's ids must appear nowhere in the packet, so the turn
  // text carries none either (the schema test below asserts exactly that).
  const client = {
    async getInjectionTurn() {
      return { prompt_text: 'PROMPT TEXT', reply_text: 'REPLY TEXT', next_prompt_text: 'NEXT PROMPT TEXT' };
    },
  };
  return { dir, db, brain, client, ids: [RECEIPT_A, RECEIPT_B, NOTE_A, NOTE_B] };
}
function snapshotEnv(keys) {
  return new Map(keys.map((key) => [key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined]));
}
function restoreEnv(saved) {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// A seeded brain fixture copied into a live-data-shaped directory, so the guard's own
// `<home>/.memda/live-data` target resolves to it. Built in two steps on purpose: `cloneDb` runs
// `brain.initDb` (the migrating open), which the guard refuses inside a live-data dir — so the
// fixture is seeded outside it and the finished, WAL-checkpointed file (no `-wal` to carry) is
// copied in.
function liveDataFixture() {
  const seed = buildFixture();
  seed.db.close();
  const home = tmpDir('live-home');
  const liveDataDir = path.join(home, '.memda', 'live-data');
  fs.mkdirSync(liveDataDir, { recursive: true });
  const brainPath = path.join(liveDataDir, 'memda-brain.db');
  fs.copyFileSync(path.join(seed.dir, 'brain.db'), brainPath);
  return { home, liveDataDir, brainPath, client: seed.client, ids: seed.ids };
}

// ── Exit 3 when the target reader fails the check, exit 0 otherwise ─────────────────────────────

function scoreViaMain(keyRows, labelFiles) {
  const dir = tmpDir('score');
  writeJsonl(path.join(dir, 'eval', 'run', 'key.jsonl'), keyRows);
  const labelPaths = labelFiles.map((rows, index) => {
    const file = path.join(dir, `labels-${index}.jsonl`);
    writeJsonl(file, rows);
    return file;
  });
  const out = collector();
  const err = collector();
  const argv = ['--score', '--out', path.join(dir, 'eval', 'run')];
  for (const file of labelPaths) argv.push('--labels', file);
  return S.cli.main(argv, { dataDir: dir, output: out, err }).then((code) => ({ code, out: out.get(), err: err.get() }));
}

// ── usage errors (exit 2) ────────────────────────────────────────────────────────────────────────

async function runMain(argv, deps = {}) {
  const out = collector();
  const err = collector();
  const code = await S.cli.main(argv, { output: out, err, ...deps });
  return { code, out: out.get(), err: err.get() };
}

// ── Calibration ────────────────────────────────────────────────────────
//
// The cross judge is stubbed at the `deps.complete` seam (the SAME seam the go/no-go and `--cross`
// share), so "zero requests" is a real count of model calls. The brain is a cloned temp brain; nothing
// here touches live data, a network or a sleep.

function calibrationFixture() {
  const dir = tmpDir('calib');
  const db = S.cloneDb(dir, { name: 'brain.db' });
  const insertNote = db.prepare(
    'INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed, status, valid_from, extraction_method, metadata_json) '
    + 'VALUES (@id,@category,@subject,@predicate,@object,@first_seen,@last_confirmed,@status,@valid_from,@extraction_method,@metadata_json)',
  );
  const note = (id, body) => ({
    id, category: 'agent_memory', subject: 'subj', predicate: 'pred', object: 'obj',
    first_seen: '2026-11-27T00:00:00Z', last_confirmed: '2026-11-27T00:00:00Z', status: 'active',
    valid_from: '2026-11-27T00:00:00Z', extraction_method: 'llm',
    metadata_json: JSON.stringify({ agent_memory: { type: 'project_log', summary: 's', body } }),
  });
  insertNote.run(note('calib-note-a', 'Alpha body'));
  insertNote.run(note('calib-note-b', 'Beta body'));

  const insertJudgment = db.prepare(
    'INSERT INTO memory_judgments (receipt_id,note_id,judge,relevance,needed,needed_first,arm,judge_model,rubric_version,session_id,prompt_id,injected_at_ms,judged_at,pool_source) '
    + 'VALUES (@receipt_id,@note_id,@judge,@relevance,@needed,@needed_first,@arm,@judge_model,@rubric_version,@session_id,@prompt_id,@injected_at_ms,@judged_at,@pool_source)',
  );
  const row = (o) => ({
    judge: 'model', relevance: null, needed: null, needed_first: null, arm: 'inject', judge_model: 'primary-x',
    rubric_version: S.RUBRIC, session_id: 'sess-c', prompt_id: 'p', injected_at_ms: Date.parse('2026-11-27T01:00:00Z'),
    judged_at: '2026-11-27T01:00:00Z', pool_source: 'ledger', ...o,
  });
  // Two inject note rows (relevance_inject) …
  insertJudgment.run(row({ receipt_id: 'rcpt-a', note_id: 'calib-note-a', relevance: 'relevant', prompt_id: 'p1', injected_at_ms: Date.parse('2026-11-27T01:00:00Z') }));
  insertJudgment.run(row({ receipt_id: 'rcpt-b', note_id: 'calib-note-b', relevance: 'irrelevant', prompt_id: 'p2', injected_at_ms: Date.parse('2026-11-27T02:00:00Z') }));
  // … and two turn-level need label rows (needed and needed_first).
  insertJudgment.run(row({ receipt_id: 'rcpt-n1', note_id: '', needed: 'yes', needed_first: 'yes', prompt_id: 'pn1', injected_at_ms: Date.parse('2026-11-27T03:00:00Z') }));
  insertJudgment.run(row({ receipt_id: 'rcpt-n2', note_id: '', needed: 'no', needed_first: 'no', prompt_id: 'pn2', injected_at_ms: Date.parse('2026-11-27T04:00:00Z') }));

  const at = (receiptId, promptId) => ({ receipt_id: receiptId, note_ids: [], ranks: [], scores: [], arm: 'inject', session_id: 'sess-c', prompt_id: promptId, at_ms: Date.parse('2026-11-27T01:00:00Z') });
  const ledgerRows = [
    { ...at('rcpt-a', 'p1'), note_ids: ['calib-note-a'], ranks: [1], scores: [1] },
    { ...at('rcpt-b', 'p2'), note_ids: ['calib-note-b'], ranks: [1], scores: [1] },
    at('rcpt-n1', 'pn1'),
    at('rcpt-n2', 'pn2'),
  ];
  const brain = {
    getDb: () => db,
    getKnowledge: (id) => db.prepare('SELECT * FROM knowledge WHERE id = ?').get(String(id)) || null,
  };
  // The turn text carries a per-receipt marker, so the stub can answer per receipt without leaking ids.
  const client = {
    async getInjectionTurn({ receiptId }) {
      return { prompt_text: `PROMPT ${receiptId}`, reply_text: 'REPLY TEXT', next_prompt_text: 'NEXT PROMPT TEXT' };
    },
  };
  return { dir, db, brain, ledgerRows, client };
}

/**
 * A `deps.complete` stub: `decider.need(card)` answers the note-free need card, `decider.relevance(card, id)`
 * the per-note relevance card, and `decider.pooled(card)` the pooled-card `needed` field (default `no`).
 * `.calls` counts the calls, so a test can prove zero requests.
 */
function stubComplete(decider) {
  const calls = [];
  const complete = (args) => {
    calls.push(args);
    const card = args.messages[0] ? args.messages[0].content : '';
    if (args.system === S.judge.NEED_RUBRIC) return JSON.stringify({ needed: decider.need(card) });
    const id = (card.match(/^- id=(\S+)/m) || [])[1];
    const notes = id ? [{ id, relevance: decider.relevance(card, id), usage: 'ignored' }] : [];
    return JSON.stringify({ needed: decider.pooled ? decider.pooled(card) : 'no', notes });
  };
  complete.calls = calls;
  return complete;
}

async function runCalibration(argv, deps) {
  const out = collector();
  const err = collector();
  const code = await S.cli.main(argv, { output: out, err, ...deps });
  return { code, out: out.get(), err: err.get() };
}
function calibDeps(fx, complete, extra = {}) {
  return {
    brain: fx.brain, client: fx.client, ledgerRows: fx.ledgerRows, complete,
    crossResolved: { model: 'cross-x', skipped: null }, dataDir: fx.dir, now: S.CALIB_NOW, ...extra,
  };
}

/**
 * Register one provider + model row on a fixture db, so `--cross-model <provider>:<model>`
 * resolves to an ENABLED registry row. The registry id is the compound `${provider}:${model}` the
 * store itself builds (`brain/models.js`) — no real provider or model id is ever used.
 */
function registerModel(db, providerId, modelId, { providerEnabled = true, modelEnabled = true } = {}) {
  db.prepare('INSERT OR REPLACE INTO model_providers (id, name, type, enabled) VALUES (?, ?, ?, ?)')
    .run(providerId, `Provider ${providerId}`, 'openai-compatible', providerEnabled ? 1 : 0);
  db.prepare('INSERT OR REPLACE INTO model_registry (id, provider_id, model_id, display_name, enabled) VALUES (?, ?, ?, ?, ?)')
    .run(`${providerId}:${modelId}`, providerId, modelId, `${providerId} ${modelId}`, modelEnabled ? 1 : 0);
}

/** A thrown provider error carrying an HTTP status the ONE classifier reads (`err.status`). */
function providerError(status, message = 'provider failure') {
  return Object.assign(new Error(message), { status });
}

// ── --cross-model / --max-per-label / pricing + hard cap / unparsed ───────────────────────
//
// A representative run: a bounded item count per label, a spend cap, and Claude Opus as the cross judge. The
// cross judge is stubbed at the same `deps.complete` seam `--cross` shares, so request counts and
// spend are real counts, never sleeps and never a network call.

/** A fixture whose relevance label has `rows` (one note row per spec), and returns the sampled items. */
function pricingFixture(rows) {
  const dir = tmpDir('calib-price');
  const db = S.cloneDb(dir, { name: 'brain.db' });
  const insertNote = db.prepare(
    'INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed, status, valid_from, extraction_method, metadata_json) '
    + 'VALUES (@id,@category,@subject,@predicate,@object,@first_seen,@last_confirmed,@status,@valid_from,@extraction_method,@metadata_json)',
  );
  const insertJudgment = db.prepare(
    'INSERT INTO memory_judgments (receipt_id,note_id,judge,relevance,needed,needed_first,arm,judge_model,rubric_version,session_id,prompt_id,injected_at_ms,judged_at,pool_source) '
    + 'VALUES (@receipt_id,@note_id,@judge,@relevance,@needed,@needed_first,@arm,@judge_model,@rubric_version,@session_id,@prompt_id,@injected_at_ms,@judged_at,@pool_source)',
  );
  const ledgerRows = [];
  rows.forEach((rowSpec, index) => {
    insertNote.run({
      id: rowSpec.note_id, category: 'agent_memory', subject: 'subj', predicate: 'pred', object: 'obj',
      first_seen: '2026-11-27T00:00:00Z', last_confirmed: '2026-11-27T00:00:00Z', status: 'active',
      valid_from: '2026-11-27T00:00:00Z', extraction_method: 'llm',
      metadata_json: JSON.stringify({ agent_memory: { type: 'project_log', summary: 's', body: `${rowSpec.note_id} body` } }),
    });
    const atMs = Date.parse('2026-11-27T01:00:00Z') + index * 60000;
    insertJudgment.run({
      receipt_id: rowSpec.receipt_id, note_id: rowSpec.note_id, judge: 'model', relevance: rowSpec.relevance,
      needed: null, needed_first: null, arm: 'inject', judge_model: 'primary-x', rubric_version: S.RUBRIC,
      session_id: 'sess-p', prompt_id: `pp${index}`, injected_at_ms: atMs, judged_at: '2026-11-27T01:00:00Z', pool_source: 'ledger',
    });
    ledgerRows.push({
      receipt_id: rowSpec.receipt_id, note_ids: [rowSpec.note_id], ranks: [1], scores: [1],
      arm: 'inject', session_id: 'sess-p', prompt_id: `pp${index}`, at_ms: atMs,
    });
  });
  const brain = {
    getDb: () => db,
    getKnowledge: (id) => db.prepare('SELECT * FROM knowledge WHERE id = ?').get(String(id)) || null,
  };
  const client = {
    async getInjectionTurn({ receiptId }) {
      return { prompt_text: `PROMPT ${receiptId}`, reply_text: 'REPLY TEXT', next_prompt_text: 'NEXT PROMPT TEXT' };
    },
  };
  return { dir, db, brain, ledgerRows, client, items: rows.map((row) => ({ receipt_id: row.receipt_id, note_id: row.note_id })) };
}

/** A `deps.complete` stub that answers like `stubComplete` but reports a `{content, usage}` response. */
function stubCompleteWithUsage(decider, usage) {
  const calls = [];
  const complete = (args) => {
    calls.push(args);
    const card = args.messages[0] ? args.messages[0].content : '';
    const id = (card.match(/^- id=(\S+)/m) || [])[1];
    const body = args.system === S.judge.NEED_RUBRIC
      ? { needed: decider.need(card) }
      : { needed: 'no', notes: id ? [{ id, relevance: decider.relevance(card, id), usage: 'ignored' }] : [] };
    return { content: JSON.stringify(body), usage: { input: usage.input, output: usage.output }, stopReason: 'end_turn' };
  };
  complete.calls = calls;
  return complete;
}

// ── crash-safe checkpoint, per-request deadline, provider probe ───────────────────────────
//
// The checklist is a JSONL file: line 1 is the run's header, one counts-only line per FINISHED item
// follows. The cross judge is stubbed at the same `deps.complete` seam, so every count here is a real
// stub call. Nothing sleeps: the per-request deadline is driven by an INJECTED timer, and the kill is
// a stub that throws — never a real process kill.

/** A `needed_first` fixture with `count` turn rows and a per-receipt marker in the turn text. */
function neededFirstFixture(count) {
  const dir = tmpDir('calib-need');
  const db = S.cloneDb(dir, { name: 'brain.db' });
  const insert = db.prepare(
    'INSERT INTO memory_judgments (receipt_id,note_id,judge,relevance,needed,needed_first,arm,judge_model,rubric_version,session_id,prompt_id,injected_at_ms,judged_at,pool_source) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const ledgerRows = [];
  for (let index = 0; index < count; index += 1) {
    const receipt = `rcpt-need-${index}`;
    const atMs = Date.parse('2026-11-27T01:00:00Z') + index * 60000;
    const stored = index % 2 === 0 ? 'yes' : 'no';
    insert.run(receipt, '', 'model', null, stored, stored, 'inject', 'primary-x', S.RUBRIC, 'sess-n', `pn${index}`, atMs, '2026-11-27T01:00:00Z', 'ledger');
    ledgerRows.push({ receipt_id: receipt, note_ids: [], ranks: [], scores: [], arm: 'inject', session_id: 'sess-n', prompt_id: `pn${index}`, at_ms: atMs });
  }
  const brain = { getDb: () => db, getKnowledge: () => null };
  const client = {
    async getInjectionTurn({ receiptId }) {
      return { prompt_text: `PROMPT ${receiptId}`, reply_text: 'REPLY TEXT', next_prompt_text: 'NEXT PROMPT TEXT' };
    },
  };
  return { dir, db, brain, ledgerRows, client };
}

/** A need decider answering `yes` exactly for the receipts whose turn text it names. */
function needDecider(yesReceipts) {
  return { need: (card) => (yesReceipts.some((receipt) => card.includes(receipt)) ? 'yes' : 'no') };
}

/** The `--calibrate` argv for the `needed_first` fixture, plus any extra flags. */
function needArgv(extra = []) {
  return ['--calibrate', '--labels', 'needed_first', '--sample-rate', '0.15', '--min-per-label', '4', ...extra, '--json'];
}
exports.tmpDir = tmpDir;
exports.writeJsonl = writeJsonl;
exports.readJsonl = readJsonl;
exports.collector = collector;
exports.buildFixture = buildFixture;
exports.snapshotEnv = snapshotEnv;
exports.restoreEnv = restoreEnv;
exports.liveDataFixture = liveDataFixture;
exports.scoreViaMain = scoreViaMain;
exports.runMain = runMain;
exports.calibrationFixture = calibrationFixture;
exports.stubComplete = stubComplete;
exports.runCalibration = runCalibration;
exports.calibDeps = calibDeps;
exports.registerModel = registerModel;
exports.providerError = providerError;
exports.pricingFixture = pricingFixture;
exports.stubCompleteWithUsage = stubCompleteWithUsage;
exports.neededFirstFixture = neededFirstFixture;
exports.needDecider = needDecider;
exports.needArgv = needArgv;
