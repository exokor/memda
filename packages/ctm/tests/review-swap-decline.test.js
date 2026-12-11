'use strict';

// The pure predicate that
// decides whether a native lead's review-asking subagent swap is declined. Every input is a fact the
// oauth-proxy call site already resolved, so the leaf is testable with no server, no token and no
// network. Each of the six conjoined predicates is falsified in turn here (including `lastLeadModel`,
// which must name a native model the declined request can be served on); the default helpers are the
// real modules, exercised against a real route object.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { shouldDeclineSwapForReview, applyReviewSwapDecline, REVIEW_SWAP_DECLINE_REASON, NATIVE_LEAD_PURPOSE } =
  require('../lib/model-proxy/review-swap-decline');
const routes = require('../lib/model-proxy/routes');

const CHAT_ROUTE = { alias: 'pick-chat', upstreamApis: ['openai-chat'] };
const PASSTHROUGH_ROUTE = { alias: 'pick-native', upstreamApis: ['anthropic-messages'] };

const NATIVE_BINDING = { purpose: 'native-claude-passthrough', ctmSessionId: 'abcdef01-2345-4678-9abc-def012345678' };
const PICK_SWAP = { swapped: true, source: 'pick', alias: 'pick-chat', model: 'picked-model' };
const REVIEW_HEADERS = { 'anthropic-beta': 'oauth-2025-04-20, dangerous-tool-use-2026-09-03' };
const BODY = { model: 'memda-worker', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
const LEAD_MODEL = 'claude-native-model';

// The one call shape that must decline.
const declineBase = (over = {}) => ({
  leadBinding: NATIVE_BINDING,
  workerSwap: PICK_SWAP,
  lastLeadModel: LEAD_MODEL,
  target: CHAT_ROUTE,
  model: 'picked-model',
  body: BODY,
  headers: REVIEW_HEADERS,
  ...over,
});

describe('shouldDeclineSwapForReview — each predicate false in turn', () => {
  it('is TRUE only when every predicate holds', () => {
    assert.equal(shouldDeclineSwapForReview(declineBase()), true);
    assert.equal(REVIEW_SWAP_DECLINE_REASON, 'server_review_needs_native');
    assert.equal(NATIVE_LEAD_PURPOSE, 'native-claude-passthrough');
  });

  it('predicate 1: purpose is not native-claude-passthrough (a routed lead keeps its 400)', () => {
    assert.equal(shouldDeclineSwapForReview(declineBase({
      leadBinding: { ...NATIVE_BINDING, purpose: 'routed-primary' },
    })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ leadBinding: null })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ leadBinding: undefined })), false);
  });

  it('predicate 2: the swap did not happen', () => {
    assert.equal(shouldDeclineSwapForReview(declineBase({ workerSwap: { swapped: false } })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ workerSwap: { swapped: 'true', source: 'pick' } })), false,
      'only a strict true swaps');
    assert.equal(shouldDeclineSwapForReview(declineBase({ workerSwap: null })), false);
  });

  it('predicate 3: the swap source is not pick (a last_lead_model fallback still swaps)', () => {
    assert.equal(shouldDeclineSwapForReview(declineBase({
      workerSwap: { ...PICK_SWAP, source: 'last_lead_model' },
    })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({
      workerSwap: { ...PICK_SWAP, source: undefined },
    })), false);
  });

  it('predicate 3b: there is no remembered native lead model to serve the request on', () => {
    // The declined request is forwarded to the LEAD's own model; with no remembered one there is
    // nothing the native upstream would recognise, so today's swap (and its 400) is kept.
    assert.equal(shouldDeclineSwapForReview(declineBase({ lastLeadModel: null })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ lastLeadModel: undefined })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ lastLeadModel: '' })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ lastLeadModel: 0 })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ lastLeadModel: ['m'] })), false);
  });

  it('predicate 4: the pick route is NOT chat-translate (a passthrough route still swaps)', () => {
    // Default selectUpstream reads route.upstreamApis: an Anthropic-format route is passthrough.
    assert.equal(shouldDeclineSwapForReview(declineBase({ target: PASSTHROUGH_ROUTE })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ target: null })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ target: {} })), false);
    // A capability-bearing route that invalidates resolves no upstream at all.
    assert.equal(shouldDeclineSwapForReview(declineBase({
      target: { upstreamApis: ['openai-chat'], workerCapabilities: [
        { model_id: 'picked-model', harness: 'claude-code', state: 'quarantined', revision: 1,
          expires_at: '2099-01-01T00:00:00.000Z', generation_protocol: 'openai-chat',
          count_tokens_mode: 'local-estimate' },
      ] },
    })), false);
  });

  it('predicate 5: the request did not ask for the server-side review', () => {
    // Neither the own `safeguards` field nor a dangerous-tool-use beta token.
    assert.equal(shouldDeclineSwapForReview(declineBase({ headers: {}, body: BODY })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ headers: { 'anthropic-beta': 'oauth-2025-04-20' }, body: BODY })), false);
    assert.equal(shouldDeclineSwapForReview(declineBase({ headers: {}, body: null })), false);
    // The `safeguards` spelling alone is enough.
    assert.equal(shouldDeclineSwapForReview(declineBase({ headers: {}, body: { ...BODY, safeguards: {} } })), true);
    assert.equal(shouldDeclineSwapForReview(declineBase({ headers: {}, body: { ...BODY, safeguards: null } })), true);
  });

  it('is null-safe and never throws on missing or malformed input', () => {
    assert.equal(shouldDeclineSwapForReview(), false);
    assert.equal(shouldDeclineSwapForReview({}), false);
    assert.equal(shouldDeclineSwapForReview(null), false);
    assert.equal(shouldDeclineSwapForReview(undefined), false);
    assert.equal(shouldDeclineSwapForReview({ leadBinding: NATIVE_BINDING, workerSwap: PICK_SWAP, target: CHAT_ROUTE,
      model: 'picked-model', body: 'not-an-object', headers: 'not-a-map' }), false);
  });

  it('uses the injected helpers, and treats a non-function injection as the default', () => {
    let asked = 0;
    const seen = [];
    const injected = shouldDeclineSwapForReview(declineBase({
      selectUpstream: (route, face, model) => { seen.push([route, face, model]); return { mode: 'chat-translate' }; },
      serverReviewAsked: () => { asked += 1; return true; },
    }));
    assert.equal(injected, true);
    assert.equal(asked, 1);
    assert.deepEqual(seen, [[CHAT_ROUTE, 'anthropic', 'picked-model']], 'the real face and the pick model are passed');

    // A non-function injection falls back to the real module rather than throwing.
    assert.equal(shouldDeclineSwapForReview(declineBase({ selectUpstream: null, serverReviewAsked: null })), true);
  });
});

describe('applyReviewSwapDecline — the call-site helper (decision + body rewrite)', () => {
  // The call site resolves these from the real modules; inject the smallest faithful stubs.
  const base = (over = {}) => ({
    nativeInterceptable: true,
    isAnthropicFace: true,
    leadBinding: NATIVE_BINDING,
    workerSwap: PICK_SWAP,
    token: 'tok-1',
    parsedBody: { ...BODY },
    headers: REVIEW_HEADERS,
    telemetry: {},
    routes: { getRoute: () => CHAT_ROUTE },
    leadWorkerPicks: { lastLeadModel: () => LEAD_MODEL },
    ...over,
  });

  it('declines: rewrites the body onto the lead model and reports the rewrite as a Buffer', () => {
    const opts = base();
    const writes = [];
    const orig = process.stderr.write;
    process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
    let out;
    try {
      out = applyReviewSwapDecline(opts);
    } finally {
      process.stderr.write = orig;
    }
    assert.equal(out.swapDeclined, true);
    assert.ok(Buffer.isBuffer(out.rawBody), 'rawBody is a Buffer the caller can assign');
    assert.deepEqual(JSON.parse(out.rawBody.toString()), { ...BODY, model: LEAD_MODEL },
      'every field except the model is untouched');
    assert.equal(opts.parsedBody.model, LEAD_MODEL, 'parsedBody.model is mutated in place');
    assert.equal(opts.telemetry.workerSwapDeclined, REVIEW_SWAP_DECLINE_REASON);
    assert.equal(writes.length, 1, 'exactly one swap_declined stderr line');
    assert.match(writes[0], /^\[lead-worker-picks\] swap_declined session=abcdef01 reason=server_review_needs_native\n$/);
  });

  it('is a no-op off the intercepted native Anthropic face (no rewrite, no telemetry)', () => {
    for (const over of [{ nativeInterceptable: false }, { isAnthropicFace: false }]) {
      const opts = base(over);
      assert.deepEqual(applyReviewSwapDecline(opts), { swapDeclined: false, rawBody: null });
      assert.equal(opts.parsedBody.model, BODY.model, 'the body is left for the existing swap path');
      assert.equal(opts.telemetry.workerSwapDeclined, undefined);
    }
  });

  it('returns false/null when the predicate does not hold, leaving the body for today\'s swap', () => {
    // Same shape, but the pick route is Anthropic-format: the review request can be carried, so no decline.
    const opts = base({ routes: { getRoute: () => PASSTHROUGH_ROUTE } });
    assert.deepEqual(applyReviewSwapDecline(opts), { swapDeclined: false, rawBody: null });
    assert.equal(opts.parsedBody.model, BODY.model);
    assert.equal(opts.telemetry.workerSwapDeclined, undefined);
  });

  it('null-safe: a missing lead model or a null binding never throws and never declines', () => {
    const noModel = base({ leadWorkerPicks: { lastLeadModel: () => null } });
    assert.deepEqual(applyReviewSwapDecline(noModel), { swapDeclined: false, rawBody: null });
    assert.equal(noModel.parsedBody.model, BODY.model);

    const noBinding = base({ leadBinding: null });
    assert.deepEqual(applyReviewSwapDecline(noBinding), { swapDeclined: false, rawBody: null });
    // With no binding there is no session id, but the write is reached only on a decline (it is not).
    assert.equal(noBinding.telemetry.workerSwapDeclined, undefined);
  });
});
