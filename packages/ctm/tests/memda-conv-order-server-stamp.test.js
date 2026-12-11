'use strict';

// The server stamps every
// emitted row. server.js can't be require()'d directly (it's a monolith that boots a
// listener), so the pure stamping helpers are vm-sliced out of the source text — same
// pattern as tests/ack-stall-autoheal-wiring.test.js / tests/activation-wedge-clock.test.js
// — and the frozen-function emit sites (_handleMemdaMessageWithTranscriptLease cannot grow
// per lint/file-size.config.json) are pinned with static source assertions that the helper
// is actually called at each site, not just defined.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'memda-history-serve.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/").replace(/require\('\.\.\/public\//g, "require('./public/") /* shard S8: moved Memda history serve cluster */;
const { messageRowToObject, _v2RowToMessage } = require('../lib/session-messages-page');


// Loads _nextMemdaLiveOrderSeq + _memdaLiveFrameOrderStamp into a sandbox with the flag
// const injected directly (avoids re-deriving process.env parsing logic in the test).
function loadLiveStampHelpers(enabled) {
  const seqFnSrc = extractFunctionSource(serverSource, '_nextMemdaLiveOrderSeq', { kind: 'function' }).text;
  const stampFnSrc = extractFunctionSource(serverSource, '_memdaLiveFrameOrderStamp', { kind: 'function' }).text;
  // _memdaLiveFrameOrderStamp now calls the real
  // memdaRecordLiveFrameWithoutTurn (lib/memda-turn-id-stamp.js) when turnId is
  // falsy; recordSessionDiagnostic is stubbed here (server.js's real diagnostics
  // pipeline is not sliced into this sandbox) since these tests only assert on
  // the returned stamp shape, not on diagnostic side effects.
  const { memdaRecordLiveFrameWithoutTurn } = require('../lib/memda-turn-id-stamp');
  const sandbox = {
    CTM_CONV_ORDER_AUTHORITY_ENABLED: enabled, Number, String, Date, module: {},
    memdaRecordLiveFrameWithoutTurn, recordSessionDiagnostic: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(`${seqFnSrc}\n${stampFnSrc}\nmodule.exports = { _nextMemdaLiveOrderSeq, _memdaLiveFrameOrderStamp };`, sandbox);
  return sandbox.module.exports;
}

function loadKeyRangeHelper() {
  const fnSrc = extractFunctionSource(serverSource, '_memdaHistoryKeyRange', { kind: 'function' }).text;
  const sandbox = { Array, module: {} };
  vm.createContext(sandbox);
  vm.runInContext(`${fnSrc}\nmodule.exports = { _memdaHistoryKeyRange };`, sandbox);
  return sandbox.module.exports._memdaHistoryKeyRange;
}

// ---------------------------------------------------------------------------
// Live-frame contract (narrowest testable seam — the stamp helper itself)
// ---------------------------------------------------------------------------

test('live-frame stamp: carries turnId + a 1:-bucket orderKey, provisional flagged', () => {
  const { _memdaLiveFrameOrderStamp } = loadLiveStampHelpers(true);
  const session = {};
  const stamp = _memdaLiveFrameOrderStamp(session, 'prompt-uuid-1');
  assert.ok(stamp, 'stamp must be produced when the flag is on');
  assert.equal(stamp.turnId, 'prompt-uuid-1');
  assert.equal(stamp.orderKeyProvisional, true);
  assert.match(stamp.orderKey, /^1:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z:live:\d{12}$/);
});

test('live-frame stamp: omits turnId (rather than inventing one) when none is available', () => {
  const { _memdaLiveFrameOrderStamp } = loadLiveStampHelpers(true);
  const stamp = _memdaLiveFrameOrderStamp({}, '');
  assert.ok(stamp);
  assert.equal(stamp.turnId, undefined);
  assert.equal(JSON.parse(JSON.stringify(stamp)).turnId, undefined, 'JSON.stringify drops the undefined field entirely');
});

test('live-frame stamp: two frames on ONE session get strictly increasing seqs', () => {
  const { _memdaLiveFrameOrderStamp } = loadLiveStampHelpers(true);
  const session = {};
  const a = _memdaLiveFrameOrderStamp(session, 'turn-a');
  const b = _memdaLiveFrameOrderStamp(session, 'turn-a');
  assert.ok(a.orderKey < b.orderKey, `expected ${a.orderKey} < ${b.orderKey}`);
  assert.equal(session._convLiveOrderSeq, 2, 'the counter lives on the session object');
});

test('live-frame stamp: the counter is per-SESSION, not per-call-site — two sessions never share it', () => {
  const { _memdaLiveFrameOrderStamp } = loadLiveStampHelpers(true);
  const sessionA = {};
  const sessionB = {};
  _memdaLiveFrameOrderStamp(sessionA, 't1');
  const first = _memdaLiveFrameOrderStamp(sessionB, 't1');
  assert.match(first.orderKey, /:live:000000000001$/, 'a fresh session starts its own sequence at 1');
});

test('live-frame stamp: flag OFF returns null (spread as a no-op — byte-shape unchanged frame)', () => {
  const { _memdaLiveFrameOrderStamp } = loadLiveStampHelpers(false);
  assert.equal(_memdaLiveFrameOrderStamp({}, 'turn-a'), null);
  const frame = { type: 'memda-response', content: 'hi', ..._memdaLiveFrameOrderStamp({}, 'turn-a') };
  assert.deepEqual(Object.keys(frame), ['type', 'content']);
});

test('live-frame stamp: no session yields null even with the flag on (never throws)', () => {
  const { _memdaLiveFrameOrderStamp } = loadLiveStampHelpers(true);
  assert.equal(_memdaLiveFrameOrderStamp(null, 'turn-a'), null);
});

// ---------------------------------------------------------------------------
// Wiring pins: every named emit site in actually calls the stamp helper. Frozen function
// (_handleMemdaMessageWithTranscriptLease, lint/file-size.config.json) cannot grow its own
// body meaningfully, so growth must live in the helper — these assertions prove the frozen
// body still only carries ONE call per site.
// ---------------------------------------------------------------------------

function sliceFrozenTurnHandler() {
  // The frozen handler moved verbatim from server.js to
  // lib/memda/turn.js (and the file-size freeze followed it — see
  // lint/file-size.config.json). It runs to the end of that module, so the
  // slice is simply "from the signature onwards".
  const turnSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'memda', 'turn.js')));
  const start = turnSource.indexOf('async function handleMemdaMessageWithTranscriptLease(');
  assert.ok(start >= 0);
  return turnSource.slice(start);
}

test('wiring: the main-turn memda-response frame (final answer) is stamped with the prompt uuid', () => {
  const body = sliceFrozenTurnHandler();
  const responseSiteStart = body.indexOf("type: 'memda-response', id: session.id,");
  assert.ok(responseSiteStart >= 0, 'could not find the main-turn memda-response broadcast');
  const responseSiteEnd = body.indexOf('\n    });', responseSiteStart);
  const site = body.slice(responseSiteStart, responseSiteEnd);
  assert.match(site, /_memdaLiveFrameOrderStamp\(session, turnAnchor\.uuid\)/);
});

test('wiring: the actionAudit nested frame gets its OWN stamp call (a second, distinct row)', () => {
  const body = sliceFrozenTurnHandler();
  const auditStart = body.indexOf('actionAudit: externalActionAuditAppend ? {');
  assert.ok(auditStart >= 0);
  const auditEnd = body.indexOf('} : null,', auditStart);
  const site = body.slice(auditStart, auditEnd);
  assert.match(site, /_memdaLiveFrameOrderStamp\(session, turnAnchor\.uuid\)/);
});

test('wiring: the user echo (memda-user) frame is stamped with its own prompt uuid', () => {
  const body = sliceFrozenTurnHandler();
  const echoStart = body.indexOf("type: 'memda-user',");
  assert.ok(echoStart >= 0);
  const echoEnd = body.indexOf('});', echoStart);
  const site = body.slice(echoStart, echoEnd);
  assert.match(site, /_memdaLiveFrameOrderStamp\(session, turnAnchor && turnAnchor\.uuid\)/);
});

test('wiring: emitMemdaProgress stamps only cancelled/turn_terminal, leaving other progress events untouched', () => {
  const body = sliceFrozenTurnHandler();
  const emitStart = body.indexOf('const emitMemdaProgress = (event) => {');
  assert.ok(emitStart >= 0);
  const emitEnd = body.indexOf("broadcastToSession({ type: 'memda-progress', id: session.id, event });", emitStart);
  const site = body.slice(emitStart, emitEnd);
  assert.match(site, /event\.type === 'cancelled' \|\| event\.type === 'turn_terminal'/);
  assert.match(site, /Object\.assign\(event, _memdaLiveFrameOrderStamp\(session, runtimeTurnId\)\)/);
});

test('wiring: the turn-failure memda-error frame is stamped with the same turn identity', () => {
  const body = sliceFrozenTurnHandler();
  const errorStart = body.indexOf('error: errorMessage,');
  assert.ok(errorStart >= 0, 'could not find the catch-block memda-error broadcast');
  const errorEnd = body.indexOf('});', errorStart);
  const site = body.slice(errorStart, errorEnd);
  assert.match(site, /_memdaLiveFrameOrderStamp\(session, turnAnchor\.uuid\)/);
});

test('wiring: the module-level turn_terminal broadcaster (_appendMemdaTurnTerminal) stamps with its own turnId param', () => {
  const start = serverSource.indexOf('function _appendMemdaTurnTerminal(');
  const end = serverSource.indexOf('\nfunction ', start + 10);
  const site = serverSource.slice(start, end);
  assert.match(site, /_memdaLiveFrameOrderStamp\(session, turnId\)/);
});

test('wiring: the smart-routing-manager reply is stamped with the prompt (userAppend) uuid', () => {
  const start = serverSource.indexOf('async function _handleMemdaSmartRoutingManagerTurn(');
  const end = serverSource.indexOf('\nasync function _readStoredMemdaSubmissionDecision(');
  const site = serverSource.slice(start, end);
  assert.match(site, /_memdaLiveFrameOrderStamp\(session, userAppend && userAppend\.uuid\)/);
});

// ---------------------------------------------------------------------------
// History page rows expose orderKey/turnId (both authorities) + envelope keyRange
// ---------------------------------------------------------------------------

test('legacy page rows: orderKey is exposed (pre-existing) and turnId mirrors metadata.turnId when known', () => {
  const rowWithTurn = {
    ctm_session_id: 's1', message_index: 3, message_uuid: 'u-3',
    order_key: '0:2026-08-22T00:00:00.000Z:0000000003',
    role: 'assistant', text: 'hi', timestamp: '2026-08-22T00:00:00.000Z',
    meta: JSON.stringify({ role: 'assistant', text: 'hi', metadata: { turnId: 'prompt-uuid-9' } }),
  };
  const message = messageRowToObject(rowWithTurn, { includeRowMetadata: true });
  assert.equal(message.orderKey, '0:2026-08-22T00:00:00.000Z:0000000003');
  assert.equal(message.turnId, 'prompt-uuid-9');
});

test('legacy page rows: turnId is OMITTED (not invented) when the writer never stamped metadata.turnId', () => {
  const rowNoTurn = {
    ctm_session_id: 's1', message_index: 1, message_uuid: 'u-1',
    order_key: '0:2026-08-22T00:00:00.000Z:0000000001',
    role: 'user', text: 'hello', timestamp: '2026-08-22T00:00:00.000Z',
    meta: JSON.stringify({ role: 'user', text: 'hello' }),
  };
  const message = messageRowToObject(rowNoTurn, { includeRowMetadata: true });
  assert.equal(message.orderKey, '0:2026-08-22T00:00:00.000Z:0000000001');
  assert.equal('turnId' in message, false);
});

test('legacy page rows: turnId mirror is gated on includeRowMetadata, same as orderKey', () => {
  const row = {
    ctm_session_id: 's1', message_index: 1, message_uuid: 'u-1', order_key: '0:x',
    role: 'user', text: 'hello', timestamp: '',
    meta: JSON.stringify({ role: 'user', text: 'hello', metadata: { turnId: 'p1' } }),
  };
  const message = messageRowToObject(row, { includeRowMetadata: false });
  assert.equal('orderKey' in message, false);
  assert.equal('turnId' in message, false);
});

test('v2 rows already carry turnId + orderKey (pre-existing _v2RowToMessage/_v2HistoryMessage — regression pin)', () => {
  const start = serverSource.indexOf('function _v2RowToMessage(row) {');
  // pin against server.js is wrong file — this asserts against session-messages-page.js instead.
  assert.equal(start, -1, 'sanity: _v2RowToMessage lives in lib/session-messages-page.js, not server.js');
  const smpSource = fs.readFileSync(path.join(__dirname, '../lib/session-messages-page.js'), 'utf8');
  // The integration round gave _v2RowToMessage a second `sessionOrdinal` parameter;
  // pin on the function name, not its full signature.
  const v2Start = smpSource.indexOf('function _v2RowToMessage(row');
  assert.notEqual(v2Start, -1, 'sanity: _v2RowToMessage still lives in lib/session-messages-page.js');
  const v2End = smpSource.indexOf('\n}', v2Start);
  const v2Site = smpSource.slice(v2Start, v2End);
  assert.match(v2Site, /turnId:\s*row\.turn_id/);
  const histMsgStart = smpSource.indexOf('function _v2HistoryMessage(row');
  assert.notEqual(histMsgStart, -1, 'sanity: _v2HistoryMessage still lives in lib/session-messages-page.js');
  const histMsgEnd = smpSource.indexOf('\n}', histMsgStart);
  const histMsgSite = smpSource.slice(histMsgStart, histMsgEnd);
  assert.match(histMsgSite, /orderKey:\s*String\(row\.position_key\)/);
});

test('keyRange helper: min/max order key over a page, independent of array order', () => {
  const keyRange = loadKeyRangeHelper();
  const messages = [
    { orderKey: '0:2026-08-22T00:00:02.000Z:0000000005' },
    { order_key: '0:2026-08-22T00:00:00.000Z:0000000001' },
    { orderKey: '0:2026-08-22T00:00:01.000Z:0000000003' },
  ];
  const result = keyRange(messages);
  assert.equal(result.first, '0:2026-08-22T00:00:00.000Z:0000000001');
  assert.equal(result.last, '0:2026-08-22T00:00:02.000Z:0000000005');
});

test('keyRange helper: null when no row in the page carries a key (never fabricates a range)', () => {
  const keyRange = loadKeyRangeHelper();
  assert.equal(keyRange([]), null);
  assert.equal(keyRange([{ role: 'user', text: 'hi' }]), null);
});

test('wiring: the envelope (_memdaHistoryPayload) sets keyRange from messages, gated on the flag', () => {
  const start = serverSource.indexOf('function _memdaHistoryPayload(sessionOrId, history, options = {}, extra = {}) {');
  const end = serverSource.indexOf('\n// CHEAP freshness check', start);
  const site = serverSource.slice(start, end);
  assert.match(site, /if \(CTM_CONV_ORDER_AUTHORITY_ENABLED\) payload\.keyRange = _memdaHistoryKeyRange\(messages\);/);
});

// ---------------------------------------------------------------------------
// Degraded page always carries degradedReason, flag-independent
// ---------------------------------------------------------------------------

test('degraded honesty: the flag that used to gate degradedReason is retired (no references remain)', () => {
  assert.doesNotMatch(serverSource, /CTM_MEMDA_HISTORY_DEGRADED_HONESTY_ENABLED/,
    'the honesty gate must be fully removed, not merely bypassed at the call sites');
});

test('degraded honesty: the stale-lane rows_behind reply and the source_unavailable branch set degraded/degradedReason', () => {
  // (final review): the stale lane's degraded/degradedReason stamping is no longer
  // UNCONDITIONAL -- an expiry on that lane ('s third lane, not a fault) ships
  // `degraded: !staleExpired` and omits degradedReason when expired, so the live
  // degraded-rate metric is not blind to expiries that land on this lane.
  const staleLaneStart = serverSource.indexOf("readiness: { reason: staleExpired ? 'cursor_expired' : 'rows_behind' },");
  const staleLaneEnd = serverSource.indexOf('responseMode: requestedMode,', staleLaneStart);
  const staleLaneSite = serverSource.slice(staleLaneStart, staleLaneEnd);
  assert.match(staleLaneSite, /degraded:\s*!staleExpired,/);
  assert.match(staleLaneSite, /staleExpired \? \{\} : \{ degradedReason: reason \}/);

  const sourceUnavailStart = serverSource.indexOf("readiness: { reason: 'source_unavailable' },");
  const sourceUnavailEnd = serverSource.indexOf("responseMode: 'replace',", sourceUnavailStart);
  const sourceUnavailSite = serverSource.slice(sourceUnavailStart, sourceUnavailEnd);
  assert.match(sourceUnavailSite, /degraded:\s*true,/);
  assert.match(sourceUnavailSite, /degradedReason:\s*reason,/);
});

// ---------------------------------------------------------------------------
// Flag-off contract (CTM_CONV_ORDER_AUTHORITY='0')
// ---------------------------------------------------------------------------

test('flag: CTM_CONV_ORDER_AUTHORITY_ENABLED reads the house !== \'0\' convention', () => {
  assert.match(serverSource, /const CTM_CONV_ORDER_AUTHORITY_ENABLED = process\.env\.CTM_CONV_ORDER_AUTHORITY !== '0';/);
});

test('flag-off: live frames stay unstamped (byte-shape unchanged) — proven above via null-spread; envelope omits keyRange', () => {
  const { _memdaLiveFrameOrderStamp } = loadLiveStampHelpers(false);
  assert.equal(_memdaLiveFrameOrderStamp({}, 't1'), null);
  // The envelope wiring test above shows keyRange assignment itself is behind the same flag
  // const the live-frame helper reads — a single flag governs both halves of its contract.
  const start = serverSource.indexOf('function _memdaHistoryPayload(sessionOrId, history, options = {}, extra = {}) {');
  const end = serverSource.indexOf('\n// CHEAP freshness check', start);
  const site = serverSource.slice(start, end);
  assert.match(site, /if \(CTM_CONV_ORDER_AUTHORITY_ENABLED\)/);
});

// ---------------------------------------------------------------------------
// V2 user rows expose a
// stable turn identity so the client's turnId-based pairing works on
// this lane too. conversation_text_items_v2 never persists the raw source uuid
// (conversation-store-v2.js hashes it into provider_message_digest by design),
// so turn_id — minted 1:1 from that same uuid via _opaqueTurnId at admission —
// is the closest stable surrogate.
// ---------------------------------------------------------------------------

test('_v2RowToMessage stamps metadata.turnId on every kind, and uuid on user_prompt rows only', () => {
  const userRow = { kind: 'user_prompt', turn_id: 'turn-hash-1', text: 'hi', provenance: 'human', created_at_ms: 0, stable_key: 'sk-1', provider: 'memda', model: null, position_key: '0' };
  const userMsg = _v2RowToMessage(userRow);
  assert.equal(userMsg.uuid, 'turn-hash-1');
  assert.deepEqual(userMsg.metadata, { turnId: 'turn-hash-1' });
  // stableKey (the row's own dedup identity, used by cursor/watermark anchoring
  // elsewhere in this file's contract) is unaffected by the uuid surrogate.
  assert.equal(userMsg.stableKey, 'sk-1');

  const assistantRow = { kind: 'assistant_final', turn_id: 'turn-hash-1', text: 'answer', provenance: '', created_at_ms: 0, stable_key: 'sk-2', provider: 'memda', model: null, position_key: '1' };
  const assistantMsg = _v2RowToMessage(assistantRow);
  assert.equal(assistantMsg.uuid, undefined, 'only user_prompt rows get the uuid surrogate');
  assert.deepEqual(assistantMsg.metadata, { turnId: 'turn-hash-1' });
});

// =================================================================================================
// Server read-boundary presentation helpers for
// Memda v2 rows, moved here from their own file (retired) to stay under the repo's
// test-file-count ratchet. Pure functions; no DB, no process.env, nothing to close.
// =================================================================================================

const {
  presentV2Row,
  deriveSetupOwners,
  MEMDA_REDACTED_BODY,
} = require('../lib/memda-v2-row-presentation');

test('presentV2Row: assistant_reasoning with a body strips the label, redacted:false', () => {
  const result = presentV2Row({ kind: 'assistant_reasoning', text: '[Reasoning]\nsome thoughts here' });
  assert.equal(result.text, 'some thoughts here');
  assert.deepEqual(result.metadata, { reasoning: { redacted: false } });
});

test(`presentV2Row: assistant_reasoning whose body is exactly '${MEMDA_REDACTED_BODY}' redacts to empty text`, () => {
  const result = presentV2Row({ kind: 'assistant_reasoning', text: `[Reasoning]\n${MEMDA_REDACTED_BODY}` });
  assert.equal(result.text, '');
  assert.deepEqual(result.metadata, { reasoning: { redacted: true } });
});

test('presentV2Row: assistant_reasoning encrypted label (no body) redacts + flags encrypted', () => {
  const result = presentV2Row({ kind: 'assistant_reasoning', text: '[Reasoning (encrypted)]' });
  assert.equal(result.text, '');
  assert.deepEqual(result.metadata, { reasoning: { redacted: true, encrypted: true } });
});

test('presentV2Row: bare "[Reasoning]" with no body redacts without the encrypted flag', () => {
  const result = presentV2Row({ kind: 'assistant_reasoning', text: '[Reasoning]' });
  assert.equal(result.text, '');
  assert.deepEqual(result.metadata, { reasoning: { redacted: true } });
});

test('presentV2Row: assistant_reasoning text that does not start with the label passes through untouched', () => {
  const result = presentV2Row({ kind: 'assistant_reasoning', text: 'no label here' });
  assert.equal(result.text, 'no label here');
  assert.deepEqual(result.metadata, {});
});

test('presentV2Row: reasoning_hidden always serves empty text, redacted:true', () => {
  const result = presentV2Row({ kind: 'reasoning_hidden', text: '' });
  assert.equal(result.text, '');
  assert.deepEqual(result.metadata, { reasoning: { redacted: true } });
});

test('presentV2Row: assistant_progress_summary terminal notice strips the label into metadata.terminal', () => {
  const result = presentV2Row({
    kind: 'assistant_progress_summary',
    text: '[Memda failed] Brain query service unavailable',
  });
  assert.equal(result.text, 'Brain query service unavailable');
  assert.deepEqual(result.metadata, { terminal: { status: 'failed', message: 'Brain query service unavailable' } });
});

test('presentV2Row: assistant_progress_summary with no detail serves empty message text', () => {
  const result = presentV2Row({ kind: 'assistant_progress_summary', text: '[Memda stopped]' });
  assert.equal(result.text, '');
  assert.deepEqual(result.metadata, { terminal: { status: 'stopped', message: '' } });
});

test('presentV2Row: a non-matching progress summary is left untouched', () => {
  const result = presentV2Row({ kind: 'assistant_progress_summary', text: 'plain status text' });
  assert.equal(result.text, 'plain status text');
  assert.deepEqual(result.metadata, {});
});

test('presentV2Row: an unknown kind passes through untouched', () => {
  const result = presentV2Row({ kind: 'assistant_final', text: 'the answer' });
  assert.equal(result.text, 'the answer');
  assert.deepEqual(result.metadata, {});
});

test('presentV2Row: null/undefined text never throws', () => {
  assert.deepEqual(presentV2Row({ kind: 'assistant_reasoning', text: null }), { text: '', metadata: {} });
  assert.deepEqual(presentV2Row({ kind: 'assistant_reasoning', text: undefined }), { text: '', metadata: {} });
  assert.deepEqual(presentV2Row({ kind: 'assistant_progress_summary', text: undefined }), { text: '', metadata: {} });
  assert.doesNotThrow(() => presentV2Row(null));
  assert.doesNotThrow(() => presentV2Row(undefined));
});

test('deriveSetupOwners: a setup row before the first prompt is left untouched', () => {
  const messages = [
    { kind: 'context_note', turnId: 'setup', metadata: { turnId: 'setup' } },
    { kind: 'user_prompt', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
    { kind: 'assistant_final', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
  ];
  deriveSetupOwners(messages);
  assert.equal(messages[0].turnId, 'setup');
  assert.equal(messages[0].metadata.turnIdDerived, undefined);
});

test('deriveSetupOwners: a setup row after a prompt is derived to that prompt\'s turn id', () => {
  const messages = [
    { kind: 'user_prompt', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
    { kind: 'assistant_reasoning', turnId: 'setup', metadata: { turnId: 'setup' } },
    { kind: 'assistant_final', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
  ];
  deriveSetupOwners(messages);
  assert.equal(messages[1].turnId, 'turn-1');
  assert.equal(messages[1].metadata.turnId, 'turn-1');
  assert.equal(messages[1].metadata.turnIdDerived, true);
});

test('deriveSetupOwners: with two prompts, a setup row is owned by the NEAREST preceding prompt', () => {
  const messages = [
    { kind: 'user_prompt', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
    { kind: 'assistant_final', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
    { kind: 'user_prompt', turnId: 'turn-2', metadata: { turnId: 'turn-2' } },
    { kind: 'assistant_reasoning', turnId: 'setup', metadata: { turnId: 'setup' } },
  ];
  deriveSetupOwners(messages);
  assert.equal(messages[3].turnId, 'turn-2');
  assert.equal(messages[3].metadata.turnId, 'turn-2');
  assert.equal(messages[3].metadata.turnIdDerived, true);
});

test('deriveSetupOwners: returns the SAME array reference it was given', () => {
  const messages = [{ kind: 'user_prompt', turnId: 'turn-1', metadata: { turnId: 'turn-1' } }];
  const result = deriveSetupOwners(messages);
  assert.equal(result, messages);
});

test('deriveSetupOwners: non-setup rows are left completely untouched', () => {
  const messages = [
    { kind: 'user_prompt', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
    { kind: 'assistant_final', turnId: 'turn-1', metadata: { turnId: 'turn-1' } },
  ];
  const before = JSON.parse(JSON.stringify(messages));
  deriveSetupOwners(messages);
  assert.deepEqual(messages, before);
});

// Boot-time backfill: db.js can't be
// require()'d as a bare module in a unit test (it boots the whole schema
// ladder), so the one-shot marker block's SOURCE is pinned here instead —
// same source-contract pattern this file already uses for server.js above.
test('db.js runs the setup-owner backfill exactly once behind a settings marker', () => {
  const dbSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '../db.js')));
  assert.ok(dbSource.includes('memda_setup_turn_owner_backfill_at'), 'marker key must be present');
  const callSites = dbSource.match(/backfillSetupTurnOwners\(/g) || [];
  assert.equal(callSites.length, 1, 'backfillSetupTurnOwners( must be called exactly once in db.js');
  const markerBlock = dbSource.slice(
    dbSource.indexOf('memda_setup_turn_owner_backfill_at'),
    dbSource.indexOf('memda_setup_turn_owner_backfill_at') + 1200,
  );
  assert.ok(
    markerBlock.includes('ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
    'the marker must be written via the same ON CONFLICT upsert as the prompts_fts precedent',
  );
});
