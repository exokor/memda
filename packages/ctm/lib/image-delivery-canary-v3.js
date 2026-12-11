'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { createImageDeliveryReconciler } = require('./image-delivery-reconciler');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runPoolDeliveryCanary(options = {}) {
  const {
    getMediaStore,
    sessionHostManager,
    composerProbe,
    nodePath = process.execPath,
    providerScript = path.resolve(__dirname, '..', 'bin', 'image-delivery-canary-provider.js'),
    timeoutMs = 5000,
    fault = process.env.CTM_CANARY_FAULT || '',
    now = Date.now,
    logger = console,
  } = options;
  const startedAt = now();
  const sessionId = `__ctm_image_canary__:delivery:${crypto.randomBytes(6).toString('hex')}`;
  let host = null;
  let store = null;
  let draft = null;
  let reconciler = null;
  let lastProbe = null;
  let reconcileError = '';
  let lastState = '';
  const cleanup = async (label, operation) => {
    try {
      await operation();
    } catch (error) {
      logger.warn?.(`[image-delivery-canary] ${label} failed: ${error?.message || String(error)}`);
    }
  };
  try {
    if (!sessionHostManager?.isPooled?.()) throw new Error('session host pool is not enabled');
    if (typeof composerProbe !== 'function') throw new Error('composer probe is unavailable');
    store = await getMediaStore();
    host = sessionHostManager.createPty({
      sessionId, cmd: nodePath, args: [providerScript], cwd: path.dirname(providerScript),
      env: { ...process.env, TERM: 'xterm-256color' }, cols: 120, rows: 30, visible: false,
    });
    if (!sessionHostManager.has(sessionId)) throw new Error('canary session is not pool-hosted');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('canary provider did not start')), timeoutMs);
      const disposable = host.onData((data) => {
        if (!String(data).includes('CTM_IMAGE_CANARY_READY')) return;
        clearTimeout(timer);
        disposable.dispose();
        resolve();
      });
    });
    draft = await store.createDraft({
      sessionId, provider: 'claude', ordinal: 1, buffer: PNG,
      mimeType: 'image/png', filename: 'canary.png',
    });
    const probe = async (id, type) => {
      if (fault === 'probe-drop') {
        return {
          known: false, missing: false, timedOut: true, mutationSeq: 0,
          composerActive: false, composerTokens: [], bufferTokens: [],
          dialog: { active: false, kind: '' },
        };
      }
      lastProbe = await composerProbe(id, type);
      return lastProbe;
    };
    let firstProbe = await probe(sessionId, 'claude');
    const composerDeadline = now() + Math.min(timeoutMs, 1500);
    while (!firstProbe.known && !firstProbe.timedOut && !firstProbe.missing && now() < composerDeadline) {
      await sleep(25);
      firstProbe = await probe(sessionId, 'claude');
    }
    if (firstProbe.timedOut || firstProbe.missing) {
      return {
        pass: false, stage: 'observer_unavailable', elapsedMs: now() - startedAt,
        error: firstProbe.timedOut ? 'composer probe timed out' : 'composer mirror is missing',
        hosted: true, pooled: true,
      };
    }
    if (!firstProbe.known) {
      return {
        pass: false, stage: 'composer_not_known', elapsedMs: now() - startedAt,
        error: 'pool-hosted provider composer was not recognized', hosted: true, pooled: true,
      };
    }
    reconciler = createImageDeliveryReconciler({
      listDrafts: id => store.listDrafts(id),
      beginDelivery: async ({ attachmentId, attemptId, expectedRevision }) => {
        const item = await store.getDraftInternal(sessionId, attachmentId);
        const pending = await store.beginDraftDelivery({
          sessionId, attachmentId, attemptId, expectedRevision,
        });
        host.write(`\x1b[200~${item.workingPath}\x1b[201~`);
        return pending;
      },
      completeDelivery: input => store.completeDraftDelivery(input),
      composerProbe: probe,
      readinessSignals: () => ({ providerWorking: false }),
      agentType: () => 'claude',
      reconcileMs: 25,
      ackWindowMs: Math.max(500, timeoutMs - 250),
      setInterval,
      clearInterval,
      log: (_event, details) => { reconcileError = String(details?.message || ''); },
    });
    await reconciler.nudge(sessionId);
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      const item = await store.getDraftInternal(sessionId, draft.attachmentId);
      lastState = item?.state || 'missing';
      if (item?.state === 'attached') {
        return { pass: true, stage: 'complete', elapsedMs: now() - startedAt, error: '', hosted: true, pooled: true };
      }
      await sleep(25);
    }
    return {
      pass: false, stage: 'ack_not_observed', elapsedMs: now() - startedAt,
      error: reconcileError || `pool-hosted reconciler never observed the provider token (state=${lastState || 'missing'}, known=${lastProbe?.known === true}, tokens=${(lastProbe?.bufferTokens || []).length})`,
      hosted: true, pooled: true,
    };
  } catch (error) {
    return {
      pass: false, stage: 'delivery', elapsedMs: now() - startedAt,
      error: error?.message || String(error), hosted: !!host, pooled: !!sessionHostManager?.isPooled?.(),
    };
  } finally {
    reconciler?.stop?.();
    if (draft && store) {
      await cleanup('draft cleanup', async () => {
        const current = await store.getDraftInternal(sessionId, draft.attachmentId);
        if (!current) return;
        await store.setDraftState({
          sessionId, attachmentId: draft.attachmentId, expectedRevision: current.revision,
          state: 'orphaned', reason: 'canary cleanup',
        });
        const orphan = await store.getDraftInternal(sessionId, draft.attachmentId);
        if (orphan && typeof store.purgeDraft === 'function') {
          await store.purgeDraft({
            sessionId, attachmentId: draft.attachmentId, expectedRevision: orphan.revision,
          });
        }
      });
    }
    await cleanup('host termination', async () => host?.terminate?.());
    if (host) sessionHostManager?._unregister?.(sessionId, host);
  }
}

module.exports = { runPoolDeliveryCanary };
