'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { buildLiveGolden } = require('../bin/generate-ws-client-live-golden');
const { dispatchLiveMemda, LIVE_MEMDA_TYPES } = require('../public/js/ws/live-dispatch');

const INDEX_PATH = path.join(__dirname, '..', 'public', 'index.html');
const GOLDEN_PATH = path.join(__dirname, '..', 'lint', 'ws-client-live-golden.json');

test('live WS inventory is deterministic and preserves every current dispatch type', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const first = buildLiveGolden(source);
  const second = buildLiveGolden(source);
  assert.deepEqual(first, second);
  assert.equal(first.context, 'live');
  assert.equal(first.unknownBehavior, 'fallthrough');
  assert.equal(first.replayPolicy, 'immediate');
  assert.equal(first.union.length, 117,
    'live dispatch includes the bootstrap flush-completion proof, create-accepted, screen-probe-request and relay-link-state');
  assert.ok(first.union.includes('create-accepted'), 'create-accepted is dispatched');
  assert.ok(first.union.includes('relay-link-state'),
    'the hub\'s relay-link-state frame is dispatched to the composer banner');
  assert.ok(first.union.includes('terminal-bootstrap-flush-complete'));
  // V2 activation/history and delta-ring replies are absent from both dispatch owners.
  assert.equal(first.switch.length + first.module.length, first.union.length);
  assert.equal(first.module.length, 16);
  assert.deepEqual(first.overlap, []);
  assert.equal(new Set(first.union).size, first.union.length);
  for (const type of ['memda-user', 'memda-progress', 'memda-response', 'memda-turn-terminal', 'memda-error']) {
    assert.equal(first.union.includes(type), true, `live inventory must include ${type}`);
  }
});

test('checked-in live WS golden matches the generated dispatcher inventory', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const checkedIn = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
  // `union` and `overlap` are the generator's SORTED sets. The OSS export renames `memda-*` types to
  // its own brand inside both the source and this golden, which moves them in the sort order but not
  // in the checked-in text -- so the two sets are compared as sorted sets; `switch`/`module` keep
  // their source order and are compared exactly. The generator's own determinism is pinned above.
  const sortSets = (golden) => ({ ...golden, union: [...golden.union].sort(), overlap: [...golden.overlap].sort() });
  assert.deepEqual(sortSets(buildLiveGolden(source)), sortSets(checkedIn));
});

test('live WS generator reports module/switch overlap instead of hiding dual dispatch', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const golden = buildLiveGolden(source, { moduleTypes: ['hello'] });
  assert.deepEqual(golden.overlap, ['hello']);
});

test('sanctioned golden wrapper owns live regeneration', () => {
  const script = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'tools', 'regen-golden.sh'), 'utf8');
  assert.match(script, /ws-client-live-golden/);
  assert.match(script, /generate-ws-client-live-golden\.js/);
  assert.match(script, /ws-client-live-golden\.json/);
});

test('live dispatcher preserves prompt/progress/terminal/error side effects and falls through unknown types', () => {
  const calls = [];
  const ctx = {
    callMemda: (method, msg) => calls.push(['memda', method, msg.type]),
    callMemdaOptional: (method, msg) => calls.push(['optional', method, msg.type]),
    handlePromptSubmission: (msg) => calls.push(['submission', msg.type]),
    showResumeContextDowngraded: (msg) => calls.push(['resume-context', msg.type]),
    handleLeadModelRequest: (msg) => calls.push(['lead-model', msg.type]),
    handleDelegatePrefChanged: (msg) => calls.push(['delegate-pref', msg.type]),
  };
  assert.equal(dispatchLiveMemda(ctx, { type: 'memda-user' }), true);
  assert.equal(dispatchLiveMemda(ctx, { type: 'memda-progress' }), true);
  assert.equal(dispatchLiveMemda(ctx, { type: 'memda-turn-terminal' }), true);
  const error = { type: 'memda-error', error: 'missing ANTHROPIC_API_KEY' };
  assert.equal(dispatchLiveMemda(ctx, error), true);
  assert.match(error.error, /Settings/);
  assert.equal(dispatchLiveMemda(ctx, { type: 'model-change-result' }), true);
  assert.equal(dispatchLiveMemda(ctx, { type: 'lead-model-request', request: { ctm_session_id: 's1' } }), true);
  assert.equal(dispatchLiveMemda(ctx, { type: 'delegate-pref-changed' }), true);
  assert.equal(dispatchLiveMemda(ctx, { type: 'not-memda' }), false);
  assert.deepEqual(calls, [
    ['submission', 'memda-user'],
    ['memda', 'handleUser', 'memda-user'],
    ['memda', 'handleProgress', 'memda-progress'],
    ['memda', 'handleMemdaTurnTerminal', 'memda-turn-terminal'],
    ['memda', 'handleError', 'memda-error'],
    ['optional', 'handleModelChangeResult', 'model-change-result'],
    ['lead-model', 'lead-model-request'],
    ['delegate-pref', 'delegate-pref-changed'],
  ]);
  assert.equal(LIVE_MEMDA_TYPES.length, 16);
});

test('live dispatcher routes the hub-bridge ask frames to whichever page publishes CtmHubBridgeAccess', () => {
  // A box session's gated op was refused (hub-bridge-pending) and its ask
  // was answered (hub-bridge-pending-cleared). They are NOT Memda frames, so — like lead-model-request
  // and delegate-pref-changed — they ride this dispatcher and are consumed here. The page that owns the
  // banner publishes itself as globalThis.CtmHubBridgeAccess; the frames never reach index.html's switch,
  // which is why index.html stays net zero lines for this workstream.
  const ctx = {
    callMemda: () => { throw new Error('a hub-bridge frame must not reach a Memda handler'); },
    callMemdaOptional: () => { throw new Error('a hub-bridge frame must not reach a Memda handler'); },
    handlePromptSubmission: () => { throw new Error('unexpected'); },
  };
  const seen = [];
  const previous = globalThis.CtmHubBridgeAccess;
  try {
    // No page loaded: still consumed, never leaked to the legacy switch below.
    delete globalThis.CtmHubBridgeAccess;
    assert.equal(dispatchLiveMemda(ctx, { type: 'hub-bridge-pending', pending: { id: 'ask-1' } }), true);
    assert.equal(dispatchLiveMemda(ctx, { type: 'hub-bridge-pending-cleared', ids: ['ask-1'] }), true);

    // A page is loaded: both frames land on its one entry point, with the frame as-is.
    globalThis.CtmHubBridgeAccess = { onFrame: (msg) => { seen.push(msg.type); } };
    const pending = { type: 'hub-bridge-pending', pending: { id: 'ask-2', callerSessionId: 's9', tier: 'exec' } };
    const cleared = { type: 'hub-bridge-pending-cleared', ids: ['ask-2'] };
    assert.equal(dispatchLiveMemda(ctx, pending), true);
    assert.equal(dispatchLiveMemda(ctx, cleared), true);
    assert.deepEqual(seen, ['hub-bridge-pending', 'hub-bridge-pending-cleared']);
  } finally {
    if (previous === undefined) delete globalThis.CtmHubBridgeAccess;
    else globalThis.CtmHubBridgeAccess = previous;
  }
});

test('the hub-bridge frames are deliberately NOT in LIVE_MEMDA_TYPES, so the golden stays byte-identical', () => {
  // The registry feeds bin/generate-ws-client-live-golden.js; adding to it would change
  // lint/ws-client-live-golden.json (regenerable only through bash tools/regen-golden.sh). They are
  // routed by the switch alone until the lead decides to register them.
  assert.equal(LIVE_MEMDA_TYPES.includes('hub-bridge-pending'), false);
  assert.equal(LIVE_MEMDA_TYPES.includes('hub-bridge-pending-cleared'), false);
});

test('index loads and invokes the live dispatcher before legacy fallthrough', () => {
  const source = fs.readFileSync(INDEX_PATH, 'utf8');
  const sharedAt = source.indexOf('js/ws/shared-memda-handlers.js');
  const liveAt = source.indexOf('js/ws/live-dispatch.js');
  const wakeAt = source.indexOf('js/ws/wake-digest-dispatch.js');
  assert.ok(sharedAt >= 0 && sharedAt < liveAt && liveAt < wakeAt);
  assert.match(source, /CtmWsLiveDispatch\.dispatchLiveMemda\(_liveMemdaDispatchContext, msg\)/);
});
