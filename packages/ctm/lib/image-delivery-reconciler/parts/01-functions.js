'use strict';
const S = require('../state');
const DEFAULT_RECONCILE_MS = 1000;
const DEFAULT_ACK_WINDOW_MS = 8000;
const DEFAULT_MAX_ACK_RETRIES = 1;
const UNCONFIRM_CEILING_MS = 120_000;
const BLIND_RECHECK_MS = 5_000;
const RETRO_CONFIRM_MS = 300_000;
const DEFAULT_AGE_ALARM_MS = 10000;



// signals: { composerKnown, composerActive, approvalActive, choiceActive, restoreActive,
//            providerWorking, resuming }
// `restoreActive` gates readiness exactly like the client's composerReadyForImage (it is the
// merged deferred+starting signal); `resuming` narrows the wait-reason text to distinguish a
// parked session (resuming) from one already mid-restore (restoring). `composerActive` is the
// mid-turn escape: a busy provider whose composer is still the live cursor line does not block
// delivery (see composerReadyForImage) -- the escape only affects the `ready` boolean, so a
// busy provider whose composer was NOT active still waits. `provider_busy` is reported only
// when providerWorking === true and the composer was not active; when the composer is simply
// not known (probe timed out / mirror missing / no marker) the reason is `composer_unknown`
// (A wait reason must name the actual blocker, never a catch-all default).
function computeReadiness(signals = {}) {
  if (signals.dialogActive === true) return { ready: false, waitReason: 'choice_open' };
  if (signals.mirrorSeeding === true) return { ready: false, waitReason: 'resuming' };
  if (S.composerReadyForImage(signals)) return { ready: true, waitReason: 'none' };
  if (signals.resuming === true) return { ready: false, waitReason: 'resuming' };
  if (signals.restoreActive === true) return { ready: false, waitReason: 'restoring' };
  if (signals.approvalActive === true) return { ready: false, waitReason: 'approval_open' };
  if (signals.choiceActive === true) return { ready: false, waitReason: 'choice_open' };
  if (signals.providerWorking === true) return { ready: false, waitReason: 'provider_busy' };
  return { ready: false, waitReason: 'composer_unknown' };
}

function probeEvidence(record = {}, probe = {}, hasAddition = false) {
  if (hasAddition) return 'confirm-capable';
  if (probe.known === true
      && probe.timedOut !== true
      && probe.missing !== true
      && Number(probe.mutationSeq) > Number(record.writeMutationSeq)) {
    return 'negative-capable';
  }
  return 'blind';
}

// Pure per-session decision table. No I/O — callers (the orchestrator below, or a unit test)
// perform the actions this returns. This is the "every state x every event x deadline expiry"
// surface the test plan asks for.
//
// params:
//   now            number (ms)
//   drafts         Array<{ attachmentId, state, revision }>  -- only 'ready'/'delivery_pending'
//                  need to be present; other states are ignored except to garbage-collect
//                  stale tracking.
//   tracked        Map<attachmentId, { deadlineAt, retries, baselineComposerKnown,
//                  baselineComposerTokens, baselineBufferTokens }>  -- reconciler's own
//                  in-flight bookkeeping (not store state)
//   readiness      { ready, waitReason }  -- session-level (one composer, one PTY)
//   maxAckRetries  number  -- ackWindowMs itself is NOT a param here: each tracked record's
//                  deadline (deadlineAt) is already computed from it once, at beginAttempt
//                  time (see below) -- this table only ever compares `now` against that
//                  precomputed deadline, never re-derives it from the window length.
//   probes         Map<attachmentId, { known, composerTokens, bufferTokens }>  -- already
//                  fetched this tick for every TRACKED delivery_pending draft
//   forceDeliverIds Set<attachmentId> -- "Deliver now" override
//
// actions: { type: 'deliver'|'wait'|'adopt'|'confirm'|'retry'|'fail'|'gc', attachmentId, ... }
function planSessionTick(params = {}) {
  const {
    now = Date.now(),
    drafts = [],
    tracked = new Map(),
    readiness = { ready: false, waitReason: 'provider_busy' },
    maxAckRetries = DEFAULT_MAX_ACK_RETRIES,
    ackWindowMs = DEFAULT_ACK_WINDOW_MS,
    probes = new Map(),
    forceDeliverIds = new Set(),
    evidenceEnabled = process.env.CTM_IMAGE_ACK_EVIDENCE !== '0',
  } = params;

  const actions = [];
  const seenIds = new Set();
  // Deliveries stay serialized in ordinal order (one composer) — at most one 'deliver'
  // action per tick per session. `drafts` is already ordinal-ordered by the store.
  let deliverPlanned = drafts.some((d) => d && d.state === 'delivery_pending');

  for (const draft of drafts) {
    if (!draft || !draft.attachmentId) continue;
    seenIds.add(draft.attachmentId);

    if (draft.state === 'ready') {
      const forced = forceDeliverIds.has(draft.attachmentId);
      if (forced) {
        actions.push({ type: 'deliver', attachmentId: draft.attachmentId, revision: draft.revision, forced: true });
        deliverPlanned = true;
        continue;
      }
      if (deliverPlanned) {
        actions.push({ type: 'wait', attachmentId: draft.attachmentId, waitReason: 'provider_busy' });
        continue;
      }
      if (readiness.ready) {
        actions.push({ type: 'deliver', attachmentId: draft.attachmentId, revision: draft.revision });
        deliverPlanned = true;
      } else {
        actions.push({ type: 'wait', attachmentId: draft.attachmentId, waitReason: readiness.waitReason });
      }
      continue;
    }

    if (draft.state === 'delivery_pending') {
      const record = tracked.get(draft.attachmentId);
      if (!record) {
        // In-flight in the store but not tracked here (reconciler restart, or a client-driven
        // delivery that started before the flag flipped on). Adopt it with a fresh ack window
        // instead of leaving it absorbing. Must adopt the STORE's own attemptId --
        // completeDelivery is attemptId-guarded (CTM_DRAFT_DELIVERY_SUPERSEDED), so a
        // synthesized id would never be accepted.
        actions.push({
          type: 'adopt', attachmentId: draft.attachmentId, revision: draft.revision,
          attemptId: draft.deliveryAttemptId || '',
        });
        continue;
      }
      const probe = probes.get(draft.attachmentId);
      let addition = null;
      if (probe) {
        const composerAddition = record.baselineComposerKnown && probe.known
          ? S.detectAddedToken(record.baselineComposerTokens, probe.composerTokens)
          : null;
        const bufferAddition = S.detectAddedToken(record.baselineBufferTokens || [], probe.bufferTokens || []);
        addition = composerAddition || bufferAddition;
        if (addition) {
          actions.push({
            type: 'confirm', attachmentId: draft.attachmentId, ordinal: addition.ordinal, label: addition.label,
            ...(addition.ambiguous ? { ambiguous: true } : {}),
          });
          continue;
        }
      }
      if (forceDeliverIds.has(draft.attachmentId)) {
        if (!evidenceEnabled || probeEvidence(record, probe, false) === 'negative-capable') {
          actions.push({
            type: 'retry', attachmentId: draft.attachmentId, revision: draft.revision,
            retries: record.retries + 1, userAuthorized: true,
          });
        } else {
          actions.push({ type: 'rearm', attachmentId: draft.attachmentId, nextDeadlineAt: now + ackWindowMs });
        }
        continue;
      }
      if (now >= record.deadlineAt) {
        if (evidenceEnabled && probeEvidence(record, probe, false) === 'blind') {
          if (now - record.startedAt >= UNCONFIRM_CEILING_MS) {
            actions.push({ type: 'unconfirm', attachmentId: draft.attachmentId, reason: 'observer_unavailable' });
          } else {
            actions.push({
              type: 'wait', attachmentId: draft.attachmentId, waitReason: 'ack_blind',
              nextDeadlineAt: now + BLIND_RECHECK_MS,
            });
          }
          continue;
        }
        if (record.retries < maxAckRetries) {
          actions.push({ type: 'retry', attachmentId: draft.attachmentId, revision: draft.revision, retries: record.retries + 1 });
        } else {
          actions.push({ type: 'fail', attachmentId: draft.attachmentId, reason: 'ack_timeout' });
        }
      }
      continue;
    }

    if (draft.state === 'unconfirmed' && tracked.has(draft.attachmentId)) {
      const record = tracked.get(draft.attachmentId);
      const probe = probes.get(draft.attachmentId);
      const composerAddition = record.baselineComposerKnown && probe?.known
        ? S.detectAddedToken(record.baselineComposerTokens, probe.composerTokens)
        : null;
      const bufferAddition = S.detectAddedToken(record.baselineBufferTokens || [], probe?.bufferTokens || []);
      const addition = composerAddition || bufferAddition;
      if (addition) {
        actions.push({
          type: 'confirm', attachmentId: draft.attachmentId, ordinal: addition.ordinal, label: addition.label,
          ...(addition.ambiguous ? { ambiguous: true } : {}),
        });
      } else if (now >= Number(record.retroDeadlineAt || 0)) {
        actions.push({ type: 'gc', attachmentId: draft.attachmentId });
      }
      continue;
    }

    // Any other draft state (attached/failed/frozen/unconfirmed/submitted/orphaned/...) is
    // terminal or legacy-owned; the reconciler never absorbs it, just stops tracking it.
    if (tracked.has(draft.attachmentId)) actions.push({ type: 'gc', attachmentId: draft.attachmentId });
  }

  for (const attachmentId of tracked.keys()) {
    if (!seenIds.has(attachmentId)) actions.push({ type: 'gc', attachmentId });
  }

  return actions;
}

function defaultAttemptId() {
  return `imgdel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// deps:
//   listDrafts(sessionId) -> Promise<draft[]>                 REQUIRED
//   beginDelivery({sessionId, attachmentId, attemptId, expectedRevision}) -> Promise<{revision}>  REQUIRED
//   completeDelivery({sessionId, attachmentId, attemptId, outcome, reason, expectedRevision,
//                      providerOrdinal, ackSource, elapsedMs}) -> Promise               REQUIRED
//   composerProbe(sessionId, agentType) -> Promise<{known, composerTokens, bufferTokens}>  REQUIRED
//   readinessSignals(sessionId) -> signals object (SYNC -- session-object field reads only;
//                      composerKnown is filled in by the reconciler from composerProbe(),
//                      any composerKnown the caller sets is overridden)                   REQUIRED
//   agentType(sessionId) -> string                                                       optional
//   publish(sessionId, attachmentId, request)                                            optional
//                      Publication hook — request = { kind, receipt, hint }, where kind is
//                      'committed' (a successful store mutation's complete canonical snapshot) or
//                      'hint' (wait diagnostics / explicit post-write evidence on the current
//                      canonical snapshot) and hint = { waitReason?, providerWriteObserved? }.
//                      Wired to lib/terminal-draft-publication.js by the server; a default no-op
//                      keeps non-server embedders (canary, tests) working unchanged.
//   enabled() -> boolean         read fresh every tick/decision (CTM_IMAGE_SERVER_DELIVERY,
//                                 dynamic so the flag can flip without a restart)          optional
//   generateAttemptId, now, reconcileMs, ackWindowMs, maxAckRetries, setInterval,
//   clearInterval, log                                                                    optional
function createImageDeliveryReconciler(deps = {}) {
  const {
    listDrafts,
    beginDelivery,
    completeDelivery,
    composerProbe,
    readinessSignals,
    agentType = () => '',
    publish = () => {},
    enabled = () => true,
    generateAttemptId = defaultAttemptId,
    now = () => Date.now(),
    reconcileMs = DEFAULT_RECONCILE_MS,
    ackWindowMs = DEFAULT_ACK_WINDOW_MS,
    maxAckRetries = DEFAULT_MAX_ACK_RETRIES,
    evidenceEnabled = () => process.env.CTM_IMAGE_ACK_EVIDENCE !== '0',
    setInterval: setIntervalFn = setInterval,
    clearInterval: clearIntervalFn = clearInterval,
    log = () => {},
    // Fed the stage-timeline module (lib/image-attachment-timeline.js) by the
    // caller -- this module owns none of that bookkeeping itself, it only supplies the two
    // signals only IT can observe: how long (and why) a draft waited in 'ready', and when a
    // draft crosses the age-alarm threshold in ANY non-terminal state.
    onWaitSample = () => {},
    onProbeShape = () => {},
    onAgeAlarm = () => {},
    ageAlarmMs = DEFAULT_AGE_ALARM_MS,
  } = deps;

  for (const [name, fn] of [
    ['listDrafts', listDrafts], ['beginDelivery', beginDelivery],
    ['completeDelivery', completeDelivery], ['composerProbe', composerProbe],
    ['readinessSignals', readinessSignals],
  ]) {
    if (typeof fn !== 'function') throw new Error(`image-delivery-reconciler requires ${name}`);
  }

  const tracked = new Map(); // sessionId -> Map(attachmentId -> record)
  const activeSessions = new Set();
  const forceQueue = new Map(); // sessionId -> Set(attachmentId)
  const ticking = new Set(); // sessionIds mid-tick (never overlap a session's own tick)
  // Age-alarm + per-session age summary bookkeeping (see tickRound below). Keyed by
  // attachmentId (globally unique) rather than the store's createdAt so it works identically
  // whether or not the store row happens to carry a createdAt field.
  const firstSeenAt = new Map(); // attachmentId -> { sessionId, at }
  const ageAlarmed = new Set(); // attachmentId -- dedupe: alarm fires once per crossing
  const waitLastSampleAt = new Map(); // attachmentId -> ms timestamp of the last 'wait' sample
  const sessionAgeSummary = new Map(); // sessionId -> { draftCount, oldestAgeMs, alarmedCount, updatedAt }
  let timer = null;
  let timerArmed = false; // tracks arm/disarm independent of the timer id's truthiness (a
  // fake setInterval in tests may legitimately return 0/undefined)

  function invokeObserver(name, callback, ...args) {
    try {
      callback(...args);
    } catch (error) {
      log(`[image-delivery-reconciler] ${name} callback failed: ${error?.message || String(error)}`);
    }
  }

  // Every draft-state publication leaves through the publication owner's hook
  // (lib/terminal-draft-publication.js) — the same definition the server uses, so identity/version
  // validation, hint sequencing, dedupe and "never let a publication failure break delivery" cannot
  // drift between callers.
  const publishSnapshot = S.createDraftPublicationHook({ publish, log });

  function trackedFor(sessionId) {
    let m = tracked.get(sessionId);
    if (!m) { m = new Map(); tracked.set(sessionId, m); }
    return m;
  }

  // Called once per tickRound with the session's currently-active
  // (ready/delivery_pending) drafts. Records first-observed time per attachment, fires
  // onAgeAlarm exactly once per attachment per threshold crossing, and refreshes this
  // session's age summary for the diagnostics endpoint (getAgeSummary()). The alarm details
  // carry the raising tick's full readiness-signal and probe snapshot so one line
  // explains itself.
  function _updateAgeTracking(sessionId, activeDrafts, readiness, signals, probe) {
    const t = now();
    const idsThisRound = new Set();
    let oldestAgeMs = 0;
    let alarmedCount = 0;
    for (const draft of activeDrafts) {
      const id = draft.attachmentId;
      idsThisRound.add(id);
      let seen = firstSeenAt.get(id);
      if (!seen) { seen = { sessionId, at: t }; firstSeenAt.set(id, seen); }
      const ageMs = Math.max(0, t - seen.at);
      if (ageMs > oldestAgeMs) oldestAgeMs = ageMs;
      if (ageMs > ageAlarmMs && !ageAlarmed.has(id)) {
        ageAlarmed.add(id);
        const waitReason = draft.state === 'ready' ? (readiness ? readiness.waitReason : 'unknown') : 'ack_pending';
        // Every readiness signal the tick used, plus the probe shape
        // (ledgerStatus / legacyActiveTurnOpen come from lib/image-delivery-readiness.js).
        invokeObserver('age-alarm', onAgeAlarm, sessionId, id, {
          ageMs, state: draft.state, waitReason,
          signals: {
            composerKnown: signals?.composerKnown === true,
            composerActive: signals?.composerActive === true,
            providerWorking: signals?.providerWorking === true,
            approvalActive: signals?.approvalActive === true,
            choiceActive: signals?.choiceActive === true,
            restoreActive: signals?.restoreActive === true,
            resuming: signals?.resuming === true,
            dialogActive: signals?.dialogActive === true,
            mirrorSeeding: signals?.mirrorSeeding === true,
            ledgerStatus: String(signals?.ledgerStatus || ''),
            legacyActiveTurnOpen: signals?.legacyActiveTurnOpen === true,
          },
          probe: {
            known: probe?.known === true,
            composerActive: probe?.composerActive === true,
            timedOut: probe?.timedOut === true,
            missing: probe?.missing === true,
            feedAgeMs: Number.isFinite(probe?.feedAgeMs) ? probe.feedAgeMs : null,
            mutationSeq: Number.isFinite(probe?.mutationSeq) ? probe.mutationSeq : null,
          },
        });
      }
      if (ageAlarmed.has(id)) alarmedCount += 1;
    }
    // Prune bookkeeping for any attachment this session tracked before that is no longer
    // active (reached a terminal state, or was removed) -- keeps these maps bounded to
    // currently-live drafts instead of growing forever.
    for (const [id, seen] of firstSeenAt) {
      if (seen.sessionId === sessionId && !idsThisRound.has(id)) {
        firstSeenAt.delete(id);
        ageAlarmed.delete(id);
        waitLastSampleAt.delete(id);
      }
    }
    sessionAgeSummary.set(sessionId, { draftCount: activeDrafts.length, oldestAgeMs, alarmedCount, updatedAt: t });
  }

  function _clearAgeTrackingForSession(sessionId) {
    for (const [id, seen] of firstSeenAt) {
      if (seen.sessionId === sessionId) {
        firstSeenAt.delete(id);
        ageAlarmed.delete(id);
        waitLastSampleAt.delete(id);
      }
    }
    sessionAgeSummary.delete(sessionId);
  }

  function getAgeSummary() {
    const bySession = {};
    for (const [sessionId, summary] of sessionAgeSummary) bySession[sessionId] = { ...summary };
    return { sessions: bySession, alarmedCount: ageAlarmed.size, ageAlarmMs, generatedAt: now() };
  }

  function ensureTimer() {
    if (timerArmed || activeSessions.size === 0) return;
    timerArmed = true;
    // Returns tickAll()'s promise (real setInterval callbacks ignore a returned value, so this
    // is a no-op change in production) so a fake timer in tests can await one simulated firing
    // instead of racing its own assertions against tickAll's still-in-flight work.
    timer = setIntervalFn(() => tickAll().catch((err) => log('tick-error', { message: err && err.message })), reconcileMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function maybeStopTimer() {
    if (activeSessions.size === 0 && timerArmed) {
      clearIntervalFn(timer);
      timer = null;
      timerArmed = false;
    }
  }

  // Event nudge: a draft changed, or provider status changed. Cheap — just (re)arms the timer
  // and fires one immediate tick; the timer is the correctness backstop, this is the
  // responsiveness optimization ("a nudge to check the entire state"). Returns the tick's
  // promise (already internally caught, so a fire-and-forget caller is never left with an
  // unhandled rejection) so callers that DO care about completion — like a test, or
  // forceDeliver below — can await it instead of racing the next tick against it.
  function nudge(sessionId) {
    if (!sessionId) return Promise.resolve();
    activeSessions.add(sessionId);
    ensureTimer();
    return tickSession(sessionId).catch((err) => log('tick-error', { sessionId, message: err && err.message }));
  }

  // "Deliver now": force a delivery attempt regardless of readiness.
  function forceDeliver(sessionId, attachmentId) {
    if (!sessionId || !attachmentId) return Promise.resolve();
    let set = forceQueue.get(sessionId);
    if (!set) { set = new Set(); forceQueue.set(sessionId, set); }
    set.add(attachmentId);
    return nudge(sessionId);
  }

  // One session's tick must never be able to starve every other session's tick. Without a
  // per-session catch here, a single session whose listDrafts/composerProbe/etc throws (e.g.
  // its underlying terminal was torn down between nudge and this timer firing) would abort
  // this whole for-of loop, permanently skipping every session ordered after it in
  // `activeSessions` on EVERY subsequent timer tick until the process restarts -- silently,
  // since only the top-level caller's .catch() would ever see it and only via `log()`.
  async function tickAll() {
    for (const sessionId of [...activeSessions]) {
      // eslint-disable-next-line no-await-in-loop -- intentionally sequential, one session at a time
      await tickSession(sessionId).catch((err) => log('tick-error', { sessionId, message: err && err.message }));
    }
  }

  // Bound on internal continuation rounds within one external tick call (see below) -- large
  // enough to drain a realistic paste batch without waiting on the timer, small enough that a
  // pathological case can't spin the event loop.
  const MAX_TICK_ROUNDS = 25;

  async function tickSession(sessionId) {
    if (!enabled()) return; // dynamic per-tick flag read (CTM_IMAGE_SERVER_DELIVERY=0 -> full no-op)
    if (ticking.has(sessionId)) return;
    ticking.add(sessionId);
    try {
      // A single external nudge/timer tick may need several ROUNDS to drain a batch: each
      // round's plan is computed from a state snapshot taken at ITS start, so a draft that
      // resolves to a terminal state mid-round (confirm/fail freeing the one serialization
      // slot -- one composer) does not unblock the next 'ready' draft until a NEW round
      // sees the freed slot. Looping here means a 5-image paste drains in one tick instead of
      // one image per external RECONCILE_MS timer tick.
      for (let round = 0; round < MAX_TICK_ROUNDS; round += 1) {
        const drained = await tickRound(sessionId);
        if (drained !== 'continue') break;
      }
    } finally {
      ticking.delete(sessionId);
    }
  }

  // Runs one plan-and-apply round. Returns 'continue' when the round made progress that could
  // unblock more work right now (deliver/confirm/retry/fail/adopt all change persisted or
  // tracked state -- a 'deliver' just now might confirm next round, a 'confirm'/'fail' just
  // now frees the session's one serialization slot -- one composer -- for the next
  // 'ready' draft). Returns 'idle' when a round produces nothing but 'wait' (genuinely
  // blocked on readiness/a deadline/an ack that hasn't landed) or there is no active draft
  // left at all.
  async function tickRound(sessionId) {
    const drafts = await listDrafts(sessionId);
    const activeDrafts = (drafts || []).filter((d) => d && (
      d.state === 'ready' || d.state === 'delivery_pending'
      || (d.state === 'unconfirmed' && trackedFor(sessionId).has(d.attachmentId))
    ));
    const sessionTracked = trackedFor(sessionId);

    if (!activeDrafts.length) {
      sessionTracked.clear();
      activeSessions.delete(sessionId);
      forceQueue.delete(sessionId);
      _clearAgeTrackingForSession(sessionId);
      maybeStopTimer();
      return 'idle';
    }

    const type = agentType(sessionId) || '';
    // ONE mirror probe per round, reused for BOTH readiness's composerKnown signal and the
    // in-flight draft's ack check -- cheap (single worker round trip) and keeps the two
    // decisions consistent with the same mirror read.
    const probe = await composerProbe(sessionId, type);
    const evidenceOn = evidenceEnabled();
    // One assembled signals object per round -- consumed by computeReadiness AND
    // carried into the age-alarm details, so an alarm line names exactly what decided the tick.
    const signals = {
      ...(readinessSignals(sessionId) || {}),
      composerKnown: probe.known,
      // Mid-turn escape: a busy provider whose composer is still the live,
      // type-ahead-able line at the cursor (every row after the marker is a wrapped
      // continuation of it) does not block delivery -- see composerReadyForImage.
      composerActive: probe.composerActive === true,
      dialogActive: evidenceOn && probe.dialog?.active === true,
      mirrorSeeding: evidenceOn && probe.mirrorSeeding === true,
    };
    const readiness = computeReadiness(signals);

    _updateAgeTracking(sessionId, activeDrafts, readiness, signals, probe);

    const probes = new Map();
    for (const draft of activeDrafts) {
      if ((draft.state === 'delivery_pending' || draft.state === 'unconfirmed') && sessionTracked.has(draft.attachmentId)) {
        probes.set(draft.attachmentId, probe);
      }
    }

    const forceIds = forceQueue.get(sessionId) || new Set();
    const actions = planSessionTick({
      now: now(), drafts: activeDrafts, tracked: sessionTracked, readiness,
      maxAckRetries, ackWindowMs, probes, forceDeliverIds: forceIds, evidenceEnabled: evidenceOn,
    });

    for (const [attachmentId, attachmentProbe] of probes) {
      const record = sessionTracked.get(attachmentId) || {};
      const confirmed = actions.some(action => action.attachmentId === attachmentId && action.type === 'confirm');
      const shape = confirmed ? 'confirm'
        : attachmentProbe.timedOut === true ? 'timedOut'
        : attachmentProbe.missing === true ? 'missing'
        : Number(attachmentProbe.mutationSeq) <= Number(record.writeMutationSeq) ? 'stale'
        : 'live-negative';
      invokeObserver('probe-shape', onProbeShape, sessionId, attachmentId, shape);
    }

    let madeProgress = false;
    // The canonical snapshot each action publishes is the row this round already read from
    // the store (a current owned read) unless the action's own mutation returned a newer committed
    // receipt -- never a hand-assembled patch.
    const rowsById = new Map(activeDrafts.map((draft) => [draft.attachmentId, draft]));
    for (const action of actions) {
      if (action.type !== 'wait') madeProgress = true;
      // eslint-disable-next-line no-await-in-loop -- deliveries must stay ordinal-serialized
      await applyAction(sessionId, type, action, sessionTracked, forceIds, rowsById);
    }
    return madeProgress ? 'continue' : 'idle';
  }

  async function beginAttempt(sessionId, type, attachmentId, revision, retries, supersedeAttemptId) {
    const attemptId = generateAttemptId();
    const baseline = await composerProbe(sessionId, type);
    const startedAt = now();
    const result = await beginDelivery({ sessionId, attachmentId, attemptId, expectedRevision: revision, supersedeAttemptId });
    return {
      attemptId,
      revision: result && Number.isFinite(result.revision) ? result.revision : revision,
      // Path-mode drafts complete synchronously inside beginDelivery (reference text written,
      // store already 'attached' — no ack lifecycle). Surface that so the 'deliver' action can
      // broadcast the terminal state instead of tracking an ack that will never arrive.
      resultState: result && result.state ? String(result.state) : '',
      // The committed snapshot the write path already produced, taken from the delivery
      // implementation itself (server.js _deliverImageDraftAttempt) — never re-assembled here.
      //
      // Deliberately NO write-proof flag: a posted frame is not a write (the host's 'input-ack' is),
      // so proof is published by server.js's ack continuation as a later hint on this exact
      // attempt/version (see lib/terminal-draft-publication-write-proof.js).
      publication: result && result.publication ? result.publication
        : (result && result.attachmentId ? result : null),
      record: {
        attemptId, startedAt, deadlineAt: startedAt + ackWindowMs, retries: retries || 0,
        baselineComposerKnown: baseline.known,
        baselineComposerTokens: baseline.composerTokens || [],
        baselineBufferTokens: baseline.bufferTokens || [],
        writeMutationSeq: Math.max(0, Number(baseline.mutationSeq) || 0),
        retroDeadlineAt: startedAt + RETRO_CONFIRM_MS,
      },
    };
  }

  async function applyAction(sessionId, type, action, sessionTracked, forceIds, rowsById = new Map()) {
    switch (action.type) {
      case 'wait': {
        // Attribute the elapsed time since the last sample (or since this attachment
        // was first observed waiting) to this tick's waitReason -- feeds the stage-timeline's
        // per-reason wait-ms breakdown (lib/image-attachment-timeline.js).
        const t = now();
        const lastAt = waitLastSampleAt.get(action.attachmentId);
        const elapsed = lastAt != null ? Math.max(0, t - lastAt) : reconcileMs;
        waitLastSampleAt.set(action.attachmentId, t);
        invokeObserver('wait-sample', onWaitSample, sessionId, action.attachmentId, action.waitReason, elapsed);
        const record = sessionTracked.get(action.attachmentId);
        if (record && Number.isFinite(action.nextDeadlineAt)) record.deadlineAt = action.nextDeadlineAt;
        // A pre-attempt wait publishes NO attempt and NO write proof — the canonical
        // snapshot is the current store row (deliveryAttemptId '' while the draft is still
        // 'ready'), and the diagnostic rides the nested hint only.
        await publishSnapshot(sessionId, action.attachmentId, 'hint', rowsById.get(action.attachmentId), {
          waitReason: action.waitReason,
        });
        return;
      }
      case 'deliver': {
        waitLastSampleAt.delete(action.attachmentId);
        forceIds.delete(action.attachmentId);
        try {
          const { revision, record, resultState, publication } = await beginAttempt(
            sessionId, type, action.attachmentId, action.revision, 0,
          );
          if (resultState === 'attached') {
            // Path-mode delivery: already terminal — no ack tracking, broadcast the outcome.
            await publishSnapshot(sessionId, action.attachmentId, 'committed', publication, null);
            return;
          }
          record.revision = revision;
          sessionTracked.set(action.attachmentId, record);
          // The committed pending snapshot only. The POST is not a write, so no proof is claimed
          // here — server.js publishes proof as a later hint once the host acks this exact attempt.
          await publishSnapshot(sessionId, action.attachmentId, 'committed', publication, null);
        } catch (err) {
          log('deliver-error', { sessionId, attachmentId: action.attachmentId, message: err && err.message });
        }
        return;
      }
      case 'adopt': {
        const baseline = await composerProbe(sessionId, type);
        sessionTracked.set(action.attachmentId, {
          attemptId: action.attemptId, startedAt: now(), deadlineAt: now() + ackWindowMs, retries: 0,
          baselineComposerKnown: baseline.known,
          baselineComposerTokens: baseline.composerTokens || [],
          baselineBufferTokens: baseline.bufferTokens || [],
          writeMutationSeq: Math.max(0, Number(baseline.mutationSeq) || 0),
          retroDeadlineAt: now() + RETRO_CONFIRM_MS,
          revision: action.revision,
        });
        return;
      }
      case 'confirm': {
        const record = sessionTracked.get(action.attachmentId);
        sessionTracked.delete(action.attachmentId);
        try {
          const receipt = await completeDelivery({
            sessionId, attachmentId: action.attachmentId, attemptId: record && record.attemptId,
            outcome: 'attached', providerOrdinal: action.ordinal,
            // Forward the ACTUAL scanner label this attempt observed. Omitting it
            // (or reconstructing it) is the defect this publication path exists to close.
            providerLabel: action.label,
            expectedRevision: record && record.revision, ackSource: 'mirror',
            elapsedMs: record ? now() - record.startedAt : 0,
            ...(action.ambiguous ? { ackAmbiguous: true } : {}),
          });
          await publishSnapshot(sessionId, action.attachmentId, 'committed', receipt, null);
        } catch (err) {
          // A rejected/failed completion announces NOTHING: the store never committed 'attached'.
          log('confirm-error', { sessionId, attachmentId: action.attachmentId, message: err && err.message });
        }
        return;
      }
      case 'retry': {
        forceIds.delete(action.attachmentId);
        const prior = sessionTracked.get(action.attachmentId);
        try {
          const { revision, record, publication } = await beginAttempt(
            sessionId, type, action.attachmentId, action.revision, action.retries, prior && prior.attemptId,
          );
          record.revision = revision;
          sessionTracked.set(action.attachmentId, record);
          // A retry is a NEW attempt: the publisher invalidates the prior attempt's write stamp, and
          // any proof for the new attempt can only arrive as a later host-acknowledged hint.
          await publishSnapshot(sessionId, action.attachmentId, 'committed', publication, null);
        } catch (err) {
          log('retry-error', { sessionId, attachmentId: action.attachmentId, message: err && err.message });
          sessionTracked.delete(action.attachmentId);
        }
        return;
      }
      case 'rearm': {
        forceIds.delete(action.attachmentId);
        const record = sessionTracked.get(action.attachmentId);
        if (record) record.deadlineAt = action.nextDeadlineAt;
        await publishSnapshot(sessionId, action.attachmentId, 'hint', rowsById.get(action.attachmentId), {
          waitReason: 'ack_blind',
        });
        return;
      }
      case 'fail': {
        const record = sessionTracked.get(action.attachmentId);
        sessionTracked.delete(action.attachmentId);
        try {
          const receipt = await completeDelivery({
            sessionId, attachmentId: action.attachmentId, attemptId: record && record.attemptId,
            outcome: 'failed', reason: action.reason, expectedRevision: record && record.revision,
          });
          await publishSnapshot(sessionId, action.attachmentId, 'committed', receipt, null);
        } catch (err) {
          log('fail-error', { sessionId, attachmentId: action.attachmentId, message: err && err.message });
        }
        return;
      }
      case 'unconfirm': {
        const record = sessionTracked.get(action.attachmentId);
        if (!record) return;
        record.retroDeadlineAt = Math.max(Number(record.retroDeadlineAt) || 0, now() + RETRO_CONFIRM_MS);
        try {
          const receipt = await completeDelivery({
            sessionId, attachmentId: action.attachmentId, attemptId: record.attemptId,
            outcome: 'unconfirmed', reason: action.reason, expectedRevision: record.revision,
          });
          await publishSnapshot(sessionId, action.attachmentId, 'committed', receipt, null);
        } catch (err) {
          log('unconfirm-error', { sessionId, attachmentId: action.attachmentId, message: err && err.message });
        }
        return;
      }
      case 'gc': {
        sessionTracked.delete(action.attachmentId);
        return;
      }
      default:
        return;
    }
  }

  function stop() {
    if (timerArmed) { clearIntervalFn(timer); timer = null; timerArmed = false; }
    tracked.clear();
    activeSessions.clear();
    forceQueue.clear();
    ticking.clear();
    firstSeenAt.clear();
    ageAlarmed.clear();
    waitLastSampleAt.clear();
    sessionAgeSummary.clear();
  }

  // Boot-time recovery. A server restart mid-delivery (or a crash) leaves persisted
  // 'ready'/'delivery_pending' drafts that no client action will ever nudge again on its own
  // -- the reconciler only starts tracking a session once something nudges it, and a restart
  // wipes `activeSessions` back to empty. Call this once, right after the draft store finishes
  // loading/replaying its journal, with the SAME draft rows the store came up with (or any
  // superset) -- every session with an active draft gets nudged so the reconciler picks the
  // drafts up on its very next tick instead of them sitting unreconciled indefinitely.
  // Returns the deduped list of sessionIds nudged, after their nudge-triggered ticks settle
  // (awaiting is optional for callers -- nudge() is itself fire-and-forget-safe -- but makes
  // this deterministically testable).
  async function bootRecover(drafts) {
    const sessionIds = new Set();
    for (const draft of (Array.isArray(drafts) ? drafts : [])) {
      if (draft && draft.sessionId && (draft.state === 'ready' || draft.state === 'delivery_pending')) {
        sessionIds.add(String(draft.sessionId));
      }
    }
    await Promise.all([...sessionIds].map((sessionId) => nudge(sessionId)));
    return [...sessionIds];
  }

  return {
    nudge,
    forceDeliver,
    bootRecover,
    stop,
    // Per-session draft-age summary for GET /api/diagnostics/uploads.
    getAgeSummary,
    // test/introspection hooks -- not part of the runtime contract
    _tickSessionForTest: tickSession,
    _trackedForTest: (sessionId) => trackedFor(sessionId),
    _activeSessionsForTest: () => activeSessions,
  };
}
exports.computeReadiness = computeReadiness;
exports.probeEvidence = probeEvidence;
exports.planSessionTick = planSessionTick;
exports.defaultAttemptId = defaultAttemptId;
exports.createImageDeliveryReconciler = createImageDeliveryReconciler;
