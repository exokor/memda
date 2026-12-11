'use strict';

// Production injects canary v3's pool-hosted deliveryProbe
// (lib/image-delivery-canary-v3.js), which exercises the real store, process pool, router,
// reconciler, and provider echo. The scripted headlessProbe path remains only as a compact
// unit fixture for token-detection behavior.
//
// Two independent checks run every cycle against a throwaway canary store and reserved
// pool-hosted session id (never user session data):
//   storeCanary    -- create + read + clean up a synthetic draft via a DEDICATED
//                     lib/media-store.js instance pointed at a scratch tmp directory (its own
//                     journal + filesystem, never the primary's data dir) -- proves the real
//                     store/journal code path works, with zero footprint on real session data
//                     and no `startup_tasks` ownership row to fake.
//   deliveryCanary -- production v3 proves the pooled delivery plane; the scripted adapter
//                     below is available only when a caller explicitly supplies headlessProbe.
// Kept independent on purpose: a fault confined to the mirror-probe path must turn
// deliveryCanary red while storeCanary — which never touches the mirror — stays green.

const crypto = require('node:crypto');
const { detectAddedToken } = require('./terminal-image-token-ack');

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_ACK_TIMEOUT_MS = 4000;
const SESSION_ID_PREFIX = '__ctm_image_canary__';

// A minimal valid 1x1 PNG (same fixture used by tests/image-file-validation.test.js and
// tests/media-store.test.js) — small enough to be free to write/clean up every cycle.
const CANARY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

// Scripted provider bytes -- NOT a real PTY. Mirrors the rendering-test fixture convention
// (tests/rendering/fixtures/): an idle "claude"-style prompt line, then (simulating the
// provider CLI's reaction to a bracketed-paste image delivery) the SAME line re-rendered with
// an appended [Image #1] token, exactly as real Claude Code/Codex CLIs echo pasted images.
const SCRIPTED_COMPOSER_LINE = '\r\n\x1b[2K\x1b[1G❯ ';
function scriptedImageEcho(ordinal) {
  return `\x1b[2K\x1b[1G❯ [Image #${ordinal}] `;
}

function taggedError(stage, message) {
  const error = new Error(message);
  error.stage = stage;
  return error;
}

function canaryId(suffix) {
  return `${SESSION_ID_PREFIX}:${suffix}:${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

async function runStoreCheck({ getMediaStore, now }) {
  const startedAt = now();
  const sessionId = canaryId('store');
  try {
    const store = await getMediaStore();
    if (!store) throw taggedError('store_unavailable', 'media store is not enabled/ready');
    const draft = await store.createDraft({
      sessionId, provider: 'canary', ordinal: 1, buffer: CANARY_PNG,
      mimeType: 'image/png', filename: 'canary.png',
    });
    const internal = store.getDraftInternal ? await store.getDraftInternal(sessionId, draft.attachmentId) : draft;
    if (!internal) throw taggedError('draft_not_found', 'synthetic draft was not readable immediately after create');
    const orphan = await store.setDraftState({
      sessionId, attachmentId: draft.attachmentId, expectedRevision: draft.revision,
      state: 'orphaned', reason: 'canary cleanup',
    });
    if (typeof store.purgeDraft === 'function') {
      await store.purgeDraft({
        sessionId, attachmentId: draft.attachmentId,
        expectedRevision: orphan?.revision ?? draft.revision,
      });
    }
    return { pass: true, stage: 'complete', elapsedMs: now() - startedAt, error: '' };
  } catch (err) {
    return { pass: false, stage: (err && err.stage) || 'store', elapsedMs: now() - startedAt, error: (err && err.message) || String(err) };
  }
}

async function runDeliveryCheck({ headlessProbe, now, ackTimeoutMs }) {
  const startedAt = now();
  const sessionId = canaryId('delivery');
  let created = false;
  try {
    if (!headlessProbe) throw taggedError('probe_unavailable', 'no headless probe adapter configured');
    await headlessProbe.create(sessionId, 120, 30);
    created = true;
    await headlessProbe.feed(sessionId, SCRIPTED_COMPOSER_LINE);
    const baseline = await headlessProbe.composerProbe(sessionId, 'claude');
    if (!baseline || baseline.known !== true) {
      throw taggedError('composer_not_known', 'canary composer marker was not recognized by the mirror probe');
    }
    // Simulate the provider echoing the pasted image token -- what a real bracketed-paste
    // delivery write causes the provider CLI to print back into its own composer/output.
    await headlessProbe.feed(sessionId, scriptedImageEcho(1));
    const deadline = now() + Math.max(1, ackTimeoutMs);
    let added = null;
    // A single feed is synchronous enough that one probe should already see it; loop defends
    // against an adapter whose feed()/composerProbe() genuinely need a tick to settle.
    while (now() < deadline) {
      // eslint-disable-next-line no-await-in-loop -- bounded polling loop, not a hot path
      const after = await headlessProbe.composerProbe(sessionId, 'claude');
      added = detectAddedToken(baseline.composerTokens, (after && after.composerTokens) || [])
        || detectAddedToken([], (after && after.bufferTokens) || []);
      if (added) break;
    }
    if (!added) throw taggedError('ack_not_observed', 'mirror probe never observed the echoed image token');
    return { pass: true, stage: 'complete', elapsedMs: now() - startedAt, error: '' };
  } catch (err) {
    return { pass: false, stage: (err && err.stage) || 'delivery', elapsedMs: now() - startedAt, error: (err && err.message) || String(err) };
  } finally {
    if (created) { try { await headlessProbe.destroy(sessionId); } catch { /* best-effort cleanup */ } }
  }
}

// options:
//   getMediaStore() -> Promise<mediaStore|null>   REQUIRED for storeCanary (createDraft/getDraftInternal/setDraftState)
//   headlessProbe   { create, feed, composerProbe, destroy }   REQUIRED for deliveryCanary
//   intervalMs, ackTimeoutMs, now, setInterval, clearInterval, onResult(result), log
function createImageDeliveryCanary(options = {}) {
  const {
    getMediaStore = async () => null,
    headlessProbe = null,
    deliveryProbe = null,
    intervalMs = DEFAULT_INTERVAL_MS,
    ackTimeoutMs = DEFAULT_ACK_TIMEOUT_MS,
    now = () => Date.now(),
    setInterval: setIntervalFn = setInterval,
    clearInterval: clearIntervalFn = clearInterval,
    onResult = () => {},
    log = () => {},
  } = options;

  let lastResult = null;
  let running = false;
  let timer = null;

  async function runOnce() {
    if (running) return lastResult;
    running = true;
    const startedAt = now();
    try {
      const [storeCanary, deliveryCanary] = await Promise.all([
        runStoreCheck({ getMediaStore, now }),
        typeof deliveryProbe === 'function'
          ? deliveryProbe({ now, ackTimeoutMs })
          : runDeliveryCheck({ headlessProbe, now, ackTimeoutMs }),
      ]);
      lastResult = { storeCanary, deliveryCanary, lastRunAt: now(), elapsedMs: now() - startedAt };
      try { onResult(lastResult); } catch (err) { log('on-result-error', { message: err && err.message }); }
      return lastResult;
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setIntervalFn(() => { runOnce().catch((err) => log('run-error', { message: err && err.message })); }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) { clearIntervalFn(timer); timer = null; }
  }

  function getStatus() {
    return lastResult;
  }

  return { runOnce, start, stop, getStatus };
}

module.exports = {
  createImageDeliveryCanary,
  DEFAULT_INTERVAL_MS,
  DEFAULT_ACK_TIMEOUT_MS,
  SESSION_ID_PREFIX,
};
