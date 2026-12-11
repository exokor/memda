'use strict';

// CTM must not write a metadata.terminal record for
// a TRANSPORT failure (losing the HTTP/SSE link to Memda), only for a genuine
// turn failure. server.js is a ~3MB monolith with no module.exports and is unsafe
// to `require()` in a test (it boots the whole server), so this check may verify the ownership rule by
// SOURCE INSPECTION when a live
// test is impractical — that is what this file does. Per the repo's grep/regex
// ground rules for this file, all scanning below uses indexOf + slice, never a
// bounded backtracking regex over the whole file.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const SERVER_JS_PATH = path.join(__dirname, '..', 'server.js');
const MEMDA_TURN_PATH = path.join(__dirname, '..', 'lib', 'memda', 'turn.js');
// Seam 1: the memda-turn catch block this file inspects moved
// verbatim out of server.js into lib/memda/turn.js, while the helpers and
// consts it also pins (_isMemdaTransportFailure, MEMDA_TRANSPORT_LOST_SUMMARY)
// stayed behind. The ownership rule spans both files now, so scan both. Every
// marker below is unique across the pair, and each slice searches forward from
// its own start marker, so concatenating cannot cross-match.
const src = `${require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')}\n${require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(MEMDA_TURN_PATH))}`;

function sliceBetween(startMarker, endMarker, fromIndex = 0) {
  const start = src.indexOf(startMarker, fromIndex);
  assert.ok(start !== -1, `could not find start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1 && end > start, `could not find end marker: ${endMarker}`);
  return { text: src.slice(start, end), start, end };
}

test('the transport-failure branch never calls _appendMemdaTurnTerminal', () => {
  // Isolate the `isTransportFailure` if/else added by this change inside the memda-turn
  // catch block, then isolate just the `if (isTransportFailure) { ... }` arm.
  const catchBlock = sliceBetween(
    'const isTransportFailure = !infraAbort && _isMemdaTransportFailure(err);',
    "\n    }\n  } finally {",
  ).text;
  const ifStart = catchBlock.indexOf('if (isTransportFailure) {');
  const elseStart = catchBlock.indexOf('} else {', ifStart);
  assert.ok(ifStart !== -1 && elseStart !== -1 && elseStart > ifStart);
  const ifArm = catchBlock.slice(ifStart, elseStart);
  const elseArm = catchBlock.slice(elseStart);

  // Check for the actual CALL (with an opening paren), not just any mention —
  // the branch legitimately explains itself with a comment that names the
  // function it is deliberately NOT calling.
  assert.ok(!ifArm.includes('_appendMemdaTurnTerminal('), 'transport-failure branch must never write metadata.terminal via _appendMemdaTurnTerminal');
  assert.ok(!ifArm.includes('memdaTerminalWritten = true'), 'transport-failure branch must not claim a terminal was written');
  assert.ok(ifArm.includes('_appendMemdaTransportNotice('), 'transport-failure branch must record a transport notice instead');
  assert.ok(elseArm.includes('_appendMemdaTurnTerminal('), 'the genuine-failure branch must still write its terminal record exactly as before');
  assert.ok(elseArm.includes('memdaTerminalWritten = true'), 'the genuine-failure branch must still mark the terminal as written exactly as before');
});

test('the transport notice write is anchored to a non-empty parentUuid', () => {
  const fn = sliceBetween(
    'function _appendMemdaTransportNotice(session, userParentUuid, errorMessage, effectiveError) {',
    '\n}',
  ).text;
  assert.ok(
    fn.includes('const parentUuid = userParentUuid || session._memdaLastTranscriptUuid || null;'),
    'transport notice must fall back through userParentUuid -> _memdaLastTranscriptUuid, never write with no anchor at all',
  );
  assert.ok(
    /_appendMemdaPart\(session, 'error', \{[\s\S]*?\}, parentUuid\)/.test(fn),
    'transport notice must pass the resolved parentUuid explicitly to _appendMemdaPart',
  );
});

test('_appendMemdaPart supports an explicit parentUuid override (backward compatible default unchanged)', () => {
  const fn = sliceBetween(
    'function _appendMemdaPart(session, partType, data, parentUuidOverride) {',
    '\n}',
  ).text;
  assert.ok(fn.includes("parentUuidOverride !== undefined"), 'override must be opt-in — omitted callers keep the original default');
  assert.ok(fn.includes('session._memdaLastTranscriptUuid || null'), 'default behavior for existing callers must be unchanged');
});

test('MEMDA_TRANSPORT_FAILURE_CODES is a closed, transport-only set (never a provider/internal-guard code)', () => {
  const setSrc = sliceBetween('const MEMDA_TRANSPORT_FAILURE_CODES = new Set([', ']);').text;
  const codes = Array.from(setSrc.matchAll(/'([A-Z_]+)'/g)).map((m) => m[1]);
  assert.ok(codes.includes('MEMDA_SSE_IDLE'));
  assert.ok(codes.includes('MEMDA_SSE_FRAME_TOO_LARGE'));
  assert.ok(codes.includes('ECONNRESET'));
  // None of these are provider-origin codes (AI_PROVIDER_*, ANTHROPIC_*, OPENAI_*,
  // GOOGLE_*, PROVIDER_*) or the MEMDA_FOREGROUND_*/CTM_* internal-guard codes
  // lib/memda-turn-terminal.js already special-cases — a transport code must never
  // collide with those families.
  const forbiddenPrefixes = ['AI_PROVIDER_', 'PROVIDER_', 'ANTHROPIC_', 'OPENAI_', 'GOOGLE_', 'MEMDA_FOREGROUND_', 'CTM_DB_OWNER_', 'CTM_LOAD_PRESSURE_'];
  for (const code of codes) {
    for (const prefix of forbiddenPrefixes) {
      assert.ok(!code.startsWith(prefix), `${code} must not overlap a provider/internal-guard code family (${prefix})`);
    }
  }
});

test('_isMemdaTransportFailure treats a providerError-carrying error as NOT transport, regardless of code', () => {
  const fn = sliceBetween(
    'function _isMemdaTransportFailure(err) {',
    '\n}',
  ).text;
  assert.ok(
    fn.indexOf('if (err.providerError) return false;') !== -1
    && fn.indexOf('if (err.providerError) return false;') < fn.indexOf('MEMDA_TRANSPORT_FAILURE_CODES.has'),
    'the providerError guard must run before the code-set check, so a genuine provider failure can never be misclassified as transport',
  );
});

test('the transport-failure branch still broadcasts memda-error and completes the runtime turn', () => {
  const catchBlock = sliceBetween(
    'const isTransportFailure = !infraAbort && _isMemdaTransportFailure(err);',
    "\n    }\n  } finally {",
  ).text;
  const beforeIf = catchBlock.slice(0, catchBlock.indexOf('if (isTransportFailure) {'));
  assert.ok(beforeIf.includes('completeRuntimeTurn(runtimeCompletion.status'), 'runtime-turn bookkeeping must still run for a transport failure');
  assert.ok(beforeIf.includes("type: 'memda-error'"), 'the live memda-error broadcast must still fire for a transport failure');
});

// The durable half of this change refuses to call a lost connection a failed turn, but
// the LIVE work state said 'failed' anyway — so the work bar contradicted the
// transport notice rendered directly beneath it. These pin the two halves together.
test('a transport failure completes the runtime turn as stopped, never failed', () => {
  const catchBlock = sliceBetween(
    'const isTransportFailure = !infraAbort && _isMemdaTransportFailure(err);',
    "\n    }\n  } finally {",
  ).text;
  const decision = catchBlock.slice(
    catchBlock.indexOf('const runtimeCompletion = isTransportFailure'),
    catchBlock.indexOf('completeRuntimeTurn(runtimeCompletion.status'),
  );
  assert.ok(decision.length > 0, 'the completion status must be decided by isTransportFailure');
  const transportArm = decision.slice(0, decision.indexOf(': {'));
  assert.ok(transportArm.includes("status: 'stopped'"), 'a lost connection must not complete the turn as failed');
  assert.ok(
    transportArm.includes('MEMDA_TRANSPORT_LOST_SUMMARY'),
    'the work-bar summary must reuse the same string as the transcript notice, so the two surfaces cannot drift',
  );
  assert.ok(decision.slice(decision.indexOf(': {')).includes("status: 'failed'"), 'a genuine turn failure must still complete as failed');
});

test('the shared lost-connection summary says the turn may still be running', () => {
  const start = src.indexOf('const MEMDA_TRANSPORT_LOST_SUMMARY =');
  assert.ok(start !== -1, 'the shared summary constant must exist');
  const line = src.slice(start, src.indexOf(';', start));
  assert.ok(/lost connection/i.test(line), 'must name what CTM actually observed — a lost connection');
  assert.ok(/may still be running/i.test(line), 'must not assert the turn is over; CTM does not know that');
  // The notice must reuse the constant rather than restating the sentence.
  const fn = sliceBetween(
    'function _appendMemdaTransportNotice(session, userParentUuid, errorMessage, effectiveError) {',
    '\n}',
  ).text;
  assert.ok(fn.includes('const explanation = MEMDA_TRANSPORT_LOST_SUMMARY;'), 'the transcript notice must reuse the shared constant');
});

test('a transport drop after Memda started producing records the input as delivered, not rejected', () => {
  const catchBlock = sliceBetween(
    'const isTransportFailure = !infraAbort && _isMemdaTransportFailure(err);',
    "\n    }\n  } finally {",
  ).text;
  const ifStart = catchBlock.indexOf('if (isTransportFailure) {');
  const ifArm = catchBlock.slice(ifStart, catchBlock.indexOf('} else {', ifStart));
  assert.ok(
    ifArm.includes('const promptReachedMemda = Number(session._memdaLastPartAt || 0) > 0;'),
    'delivery must be decided by evidence the turn produced parts, not assumed',
  );
  assert.ok(
    ifArm.indexOf('const promptReachedMemda') < ifArm.indexOf('_appendMemdaTransportNotice('),
    'the evidence must be read BEFORE the notice append, which bumps _memdaLastPartAt itself',
  );
  assert.ok(
    ifArm.includes("promptReachedMemda ? 'delivered' : 'rejected'"),
    "a prompt Memda demonstrably received must not be recorded 'rejected' — submission-ack turns that into a false failed ACK",
  );
});
