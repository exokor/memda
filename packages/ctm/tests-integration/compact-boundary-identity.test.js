'use strict';

// ONE real context compaction used to be recorded HUNDREDS of times: the token-summary
// writer minted a NEW `context_compacted` row per transcript file signature, stamped `Date.now()`, so a
// later append looked like "a compaction landed just now".
//
// The boundary must therefore carry its OWN identity (the transcript record's uuid, else a hash of its
// time + pre/post tokens — never the file signature) and its OWN time, so the existing idempotency key
// dedups a replay.
//
// Which real code runs here:
//   - lib/claude-usage-scan.js's scanner (the boundary object it accumulates),
//   - lib/session-token-usage.js's codex summary (the codex boundary),
//   - `_recordRuntimeTokenSummaryForSession` sliced out of the logical server source and run against
//     the REAL lib/runtime-context-truth.js and a real (isolated) telemetry DB.
//
// The DB is built with an isolated CTM_DATA_DIR + db.initDb() rather than tests/helpers/temp-db.js's
// cloneDb(): at HEAD that helper cannot publish its template (tools/test-template-cache.js's `valid()`
// counts the `backups/` directory the migration ladder now creates beside a test DB, so
// `actual.length !== names.size`), which fails every cloneDb caller with
// `template manifest validation failed`. Filed separately; it is not this change's subject.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const contextTruth = require('../lib/runtime-context-truth');
const { scanChunk, newAccumulator } = require('../lib/claude-usage-scan');
const { computeSessionTokenUsage, _resetCacheForTests } = require('../lib/session-token-usage');
const { readLogicalSource } = require('../tests/helpers/source-slice');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The layout's own name for this project, never a literal spelling of it (layout-literal-lint).
const SERVER_LOGICAL_ENTRY = path.join(projectDirs().ctm, 'server.js');

const BOUNDARY_TS = '2026-11-15T09:00:00.000Z';
const BOUNDARY_MS = Date.parse(BOUNDARY_TS);
const SECOND_TS = '2026-11-15T09:30:00.000Z';
const SECOND_MS = Date.parse(SECOND_TS);

// --- isolated real-schema telemetry DB ----------------------------------------

function openIsolatedDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-compact-identity-'));
  const previous = { dataDir: process.env.CTM_DATA_DIR, dev: process.env.CTM_DEV_INSTANCE };
  process.env.CTM_DATA_DIR = dir;
  process.env.CTM_DEV_INSTANCE = '1';
  delete require.cache[require.resolve('../db')];
  const dbModule = require('../db');
  dbModule.initDb(path.join(dir, 'task-manager.db'));
  t.after(() => {
    try { dbModule.closeDb(); } catch { /* best-effort: the temp dir is removed either way */ }
    delete require.cache[require.resolve('../db')];
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
    if (previous.dataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = previous.dataDir;
    if (previous.dev === undefined) delete process.env.CTM_DEV_INSTANCE; else process.env.CTM_DEV_INSTANCE = previous.dev;
  });
  return dbModule;
}

function compactRows(dbModule, sessionId) {
  return dbModule.listRuntimeEvents(sessionId, { limit: 50 }).filter((event) => event.type === 'context_compacted');
}

// The store projects `compact_boundary_id` through _opaqueRuntimeIdentity (db/parts/09-parse-runtime.js
// line 91) so no raw provider identity is persisted; this is that projection, used to pin the id the
// writer computed without reading the private column.
function opaqueBoundaryId(id) {
  return `boundary-v2:${crypto.createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

// --- the real token-summary writer, sliced out of the logical server source ---

function loadRuntimeSummaryRecorder() {
  const source = readLogicalSource(SERVER_LOGICAL_ENTRY);
  const start = source.indexOf('function _recordRuntimeTokenSummaryForSession');
  assert.ok(start > 0, 'the logical server source must carry the token-summary writer');
  const end = source.indexOf('\nfunction _scheduleCodexFullScanRecovery', start);
  assert.ok(end > start, 'the writer block must end at the codex full-scan recovery');
  const reasonBlock = source.slice(
    source.indexOf('const _TOKEN_NO_RECORD_GENERIC = new Set('),
    source.indexOf('function _recordRuntimeTokenSummaryForSession('),
  );
  // eslint-disable-next-line no-new-func -- evaluates trusted function source sliced from our own server.
  return new Function(
    'runtimeContextTruth', 'dbModule', 'crypto', 'recordSessionDiagnostic', 'process', 'Date',
    'serverConfig', '_detachOwnerMutation',
    `${reasonBlock}\n${source.slice(start, end)}\nreturn _recordRuntimeTokenSummaryForSession;`,
  )(
    contextTruth, require('../db'), crypto, () => {}, process, Date,
    { CTM_PERSIST_EXACT_SESSION_TOKENS: '0' }, () => {},
  );
}

// --- fixtures -----------------------------------------------------------------

function claudeBoundaryLine({ ts = BOUNDARY_TS, uuid = null, preTokens = 2400000, postTokens = 266412, trigger = 'manual' } = {}) {
  const record = { type: 'system', subtype: 'compact_boundary', timestamp: ts, compactMetadata: { trigger, preTokens, postTokens } };
  if (uuid) record.uuid = uuid;
  return JSON.stringify(record);
}

function claudeAssistantLine(id, input, output) {
  return JSON.stringify({ type: 'assistant', timestamp: BOUNDARY_TS, message: {
    id, role: 'assistant', model: 'claude-opus-4-8',
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } });
}

function claudeTurnDurationLine(ts) {
  return JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: ts });
}

function scanClaudeText(text) {
  const acc = newAccumulator();
  scanChunk(text, acc, null);
  return acc.compactBoundary;
}

function codexTokenCount({ input, output, reasoning, lastTotal, window, ts }) {
  const record = { type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output },
    last_token_usage: lastTotal == null
      ? { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: input + output }
      : { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: lastTotal },
    model_context_window: window,
  } } };
  if (ts) record.timestamp = ts;
  return JSON.stringify(record);
}

// ---------------------------------------------------------------------------------------------
// The boundary's identity and time travel with it, at the scanner level
// ---------------------------------------------------------------------------------------------

test('the Claude scan carries the boundary record uuid and timestamp, and a re-scan keeps them', () => {
  const transcript = [claudeAssistantLine('resp-1', 2400000, 3000), claudeBoundaryLine({ uuid: 'uuid-b1' })].join('\n') + '\n';
  const first = scanClaudeText(transcript);
  assert.equal(first.id, 'uuid-b1', 'the record uuid is the boundary identity');
  assert.equal(first.at, BOUNDARY_MS, 'the boundary carries its own time in ms');
  assert.equal(first.postTokens, 266412, 'the other boundary fields are unchanged');

  // The same transcript read again after an unrelated append: same identity, same time. This is what
  // makes the recorded row idempotent where it used to be a new row per file signature.
  const rescanned = scanClaudeText(`${transcript}${claudeTurnDurationLine('2026-11-15T09:05:00.000Z')}\n`);
  assert.deepEqual(rescanned, first);
});

test('a boundary record without a uuid or a parseable timestamp carries null identity/time', () => {
  const noUuid = scanClaudeText(`${claudeAssistantLine('resp-2', 1000, 10)}\n${claudeBoundaryLine({})}\n`);
  assert.equal(noUuid.id, null, 'no uuid → null (the writer falls back to the token hash)');
  assert.equal(noUuid.at, BOUNDARY_MS, 'the timestamp is still usable without a uuid');

  const noTimestamp = JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 5, postTokens: 7 } });
  const stampFree = scanClaudeText(`${noTimestamp}\n`);
  assert.equal(stampFree.id, null);
  assert.equal(stampFree.at, null, 'no parseable timestamp → null, never an invented time');
});

// ---------------------------------------------------------------------------------------------
// The writer, the telemetry row, and the listener
// ---------------------------------------------------------------------------------------------

test('the same boundary re-summarised at a new file signature records exactly ONE row, at its own time', (t) => {
  const dbModule = openIsolatedDb(t);
  const record = loadRuntimeSummaryRecorder();
  const session = { id: 'ctm-boundary-claude', model_id: 'claude-opus-4-8' };
  const boundary = scanClaudeText(`${claudeBoundaryLine({ uuid: 'uuid-boundary-a' })}\n`);
  const shaped = { ctx: 266412, window: 1000000, cumulativeTotal: 2666412, source: 'claude-token-usage', compactBoundary: boundary };

  record(session, 'claude', shaped, 'file-signature-1');
  record(session, 'claude', shaped, 'file-signature-2');

  const rows = compactRows(dbModule, session.id);
  assert.equal(rows.length, 1, 'one real boundary → one row, however many file signatures it was re-summarised under');
  assert.equal(rows[0].createdAtMs, BOUNDARY_MS, 'created_at_ms is the boundary record timestamp');
  assert.equal(rows[0].payload.compact_boundary_id, opaqueBoundaryId('ctm-boundary-claude:uuid-boundary-a'),
    'the id is the record identity, not the file signature');
});

test('two real boundaries with equal postTokens (different uuid/time) record two rows', (t) => {
  const dbModule = openIsolatedDb(t);
  const record = loadRuntimeSummaryRecorder();
  const session = { id: 'ctm-boundary-equal', model_id: 'claude-opus-4-8' };
  const postTokens = 19841; // recurs across boundaries

  const first = scanClaudeText(`${claudeBoundaryLine({ uuid: 'uuid-equal-1', postTokens })}\n`);
  const second = scanClaudeText(`${claudeBoundaryLine({ ts: SECOND_TS, uuid: 'uuid-equal-2', postTokens })}\n`);
  record(session, 'claude', { ctx: postTokens, window: 1000000, source: 'claude-token-usage', compactBoundary: first }, 'sig-a');
  record(session, 'claude', { ctx: postTokens, window: 1000000, source: 'claude-token-usage', compactBoundary: second }, 'sig-b');
  // and the first boundary again under yet another signature — still the same one row
  record(session, 'claude', { ctx: postTokens, window: 1000000, source: 'claude-token-usage', compactBoundary: first }, 'sig-c');

  const rows = compactRows(dbModule, session.id);
  assert.equal(rows.length, 2, 'uuid/time disambiguate two boundaries that share postTokens');
  assert.deepEqual(rows.map((row) => row.payload.compact_boundary_id).sort(),
    [opaqueBoundaryId('ctm-boundary-equal:uuid-equal-1'), opaqueBoundaryId('ctm-boundary-equal:uuid-equal-2')].sort());
  assert.deepEqual(rows.map((row) => row.createdAtMs).sort(), [BOUNDARY_MS, SECOND_MS].sort());
});

test('fallback: without a uuid, the boundary time separates two boundaries with equal postTokens', (t) => {
  const dbModule = openIsolatedDb(t);
  const record = loadRuntimeSummaryRecorder();
  const session = { id: 'ctm-boundary-hash', model_id: 'claude-opus-4-8' };
  const postTokens = 19841;
  const first = scanClaudeText(`${claudeBoundaryLine({ postTokens })}\n`);
  const second = scanClaudeText(`${claudeBoundaryLine({ ts: SECOND_TS, postTokens })}\n`);
  assert.equal(first.id, null);
  const shaped = (boundary) => ({ ctx: postTokens, window: 1000000, source: 'claude-token-usage', compactBoundary: boundary });

  record(session, 'claude', shaped(first), 'sig-1');
  record(session, 'claude', shaped(second), 'sig-2');
  record(session, 'claude', shaped(first), 'sig-3');

  assert.equal(compactRows(dbModule, session.id).length, 2, 'the hash uses the boundary time, so equal-token boundaries stay distinct');
});

test('the compact listener sees the boundary time, and a replay never moves it', (t) => {
  const dbModule = openIsolatedDb(t);
  const record = loadRuntimeSummaryRecorder();
  const session = { id: 'ctm-boundary-listener', model_id: 'claude-opus-4-8' };
  const boundary = scanClaudeText(`${claudeBoundaryLine({ uuid: 'uuid-boundary-d' })}\n`);
  const shaped = { ctx: 266412, window: 1000000, source: 'claude-token-usage', compactBoundary: boundary };

  const seen = [];
  const off = contextTruth.onCompactBoundary((payload) => seen.push(payload));
  try {
    record(session, 'claude', shaped, 'sig-first');
    assert.equal(seen.length, 1, 'the first record notifies');
    assert.equal(seen[0].at, BOUNDARY_MS, 'the listener receives the boundary time, not the write time');
    record(session, 'claude', shaped, 'sig-replay');
  } finally {
    off();
  }
  assert.ok(seen.length <= 2, 'a replay may notify at most once more');
  for (const payload of seen) {
    assert.equal(payload.at, BOUNDARY_MS, 'a replay carries the SAME at, so park.noteCompaction ignores it');
  }
  assert.equal(compactRows(dbModule, session.id).length, 1);
});

// ---------------------------------------------------------------------------------------------
// The codex post-compact boundary
// ---------------------------------------------------------------------------------------------

test('a codex post-compact boundary carries the token_count event time and records once per event', (t) => {
  const dbModule = openIsolatedDb(t);
  const record = loadRuntimeSummaryRecorder();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boundary-codex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rollout = path.join(dir, 'rollout.jsonl');
  const session = { id: 'ctm-boundary-codex', model_id: 'gpt-test' };

  fs.writeFileSync(rollout, [
    codexTokenCount({ input: 60, output: 100, reasoning: 40, lastTotal: null, window: 200000 }),
    codexTokenCount({ input: 120, output: 130, reasoning: 50, lastTotal: 41000, window: 200000, ts: BOUNDARY_TS }),
  ].join('\n') + '\n');
  _resetCacheForTests();
  const first = computeSessionTokenUsage({ provider: 'codex', jsonlPath: rollout, model: 'gpt-test' });
  assert.ok(first.compactBoundary, 'the post-compact token_count event is a boundary');
  assert.equal(first.compactBoundary.at, BOUNDARY_MS, 'at = the token_count event\'s own timestamp (summary.lastUsageAt)');
  assert.equal(first.compactBoundary.id, null, 'codex has no boundary uuid');

  record(session, 'codex', first, 'sig-codex-1');
  // A later, unrelated append changes the file signature but not the boundary record.
  fs.appendFileSync(rollout, `${claudeTurnDurationLine('2026-11-15T09:10:00.000Z')}\n`);
  _resetCacheForTests();
  const second = computeSessionTokenUsage({ provider: 'codex', jsonlPath: rollout, model: 'gpt-test' });
  record(session, 'codex', second, 'sig-codex-2');

  const rows = compactRows(dbModule, session.id);
  assert.equal(rows.length, 1, 'one post-compact event → one row across file signatures');
  assert.equal(rows[0].createdAtMs, BOUNDARY_MS);
});

test('fallback: with no event time the codex hash is stable across file changes', (t) => {
  const dbModule = openIsolatedDb(t);
  const record = loadRuntimeSummaryRecorder();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boundary-codex-stampfree-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rollout = path.join(dir, 'rollout.jsonl');
  const session = { id: 'ctm-boundary-codex-hash', model_id: 'gpt-test' };

  fs.writeFileSync(rollout, `${codexTokenCount({ input: 120, output: 130, reasoning: 50, lastTotal: 41000, window: 200000 })}\n`);
  _resetCacheForTests();
  const summary = computeSessionTokenUsage({ provider: 'codex', jsonlPath: rollout, model: 'gpt-test' });
  assert.equal(summary.compactBoundary.at, null, 'a timestamp-free fixture yields null, never an invented time');

  record(session, 'codex', summary, 'sig-a');
  // The same paired-write assertion token-compact-freeze.test.js pins: with no in-band event time the
  // boundary keeps the write's own createdAtMs, so the token and compact rows of one write agree.
  assert.equal(
    dbModule.latestRuntimeEventOfTypes(session.id, ['context_compacted']).createdAtMs,
    dbModule.latestRuntimeEventOfTypes(session.id, ['context_token_usage']).createdAtMs,
    'a timestamp-free codex boundary keeps the paired write timestamp',
  );
  fs.appendFileSync(rollout, `${claudeTurnDurationLine('2026-11-15T09:20:00.000Z')}\n`);
  record(session, 'codex', summary, 'sig-b');

  assert.equal(compactRows(dbModule, session.id).length, 1, 'the fallback hash is per boundary, not per file signature');
});
