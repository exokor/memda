'use strict';

// The resume step machine.
//
// The resumer has exactly three steps: `cancel_dialog` (the key the dialog's own footer advertises
// for cancel -- only `esc` is accepted), `enter`, and `submit_text` (the adapter's `resumeText`
// through the guarded submit). There is never a digit and never a paid option: no code path selects
// a numbered row.
//
// `planSteps` is a pure function over the planner table. `createUsageLimitResumer` drives it: it re-reads
// the screen before every step, refuses when the owner typed into the session in the last minute,
// and allows at most one attempt per (session, episode, signal). Every dependency -- clock, screen
// reader, key writer, submit, owner-hold reader, turn observer and delay -- is injected; the core
// uses no timers and no clock of its own.
//
// The screen read is ASYNC. The server's reader awaits the headless mirror (the
// composer rows AND the viewport text the wait-state claim reads), so `readUi` awaits `readScreen`
// before the adapter parses it; a synchronous fake still works unchanged, because awaiting a plain
// value resolves immediately.

// One source of truth for the reset grace: the resumer re-exports the episode store's constant
// rather than defining its own copy.
const { RESET_GRACE_MS } = require('./episodes');

/** Sessions resumed per batch when draining an episode. */
const RESUME_BATCH = 4;
/** Gap between batches of a "Resume all" drain. */
const RESUME_GAP_MS = 30_000;
/** How long a resumed session has to produce a fresh provider turn before it is "unconfirmed". */
const CONFIRM_MS = 120_000;
/** A session the user typed into this recently is left alone. */
const HUMAN_VETO_MS = 60_000;
/** How long a self-continuing provider is given to continue a waiting session after the reset. */
const SELF_CONTINUE_GRACE_MS = 120_000;
/** Identity re-probe cadence while an episode is open; the core never probes itself. */
const IDENTITY_POLL_MS = 60_000;
/** Upper bound on cancel/re-read rounds inside one attempt. */
const REPAINT_MS = 5_000;
const MAX_STEPS = 8;

const STEP = Object.freeze({
  CANCEL_DIALOG: 'cancel_dialog',
  ENTER: 'enter',
  SUBMIT_TEXT: 'submit_text',
});

// Program coordinators first, then lanes, then delegated workers, then other sessions.
const KIND_ORDER = Object.freeze({ coordinator: 0, lane: 1, worker: 2, other: 3 });

function kindRank(kind) {
  return KIND_ORDER[kind] === undefined ? KIND_ORDER.other : KIND_ORDER[kind];
}

function draftOf(ui) {
  if (!ui) return '';
  if (typeof ui.draft === 'string') return ui.draft;
  if (ui.draft === null || ui.draft === undefined) return '';
  return String(ui.draft);
}

// The composer rule: a draft equal to the resume text needs Enter; an empty draft needs the
// text submitted; any other draft is the user's own and is left alone.
function composerPlan(ui, adapter) {
  // A composer the adapter could not read (draft null) is never typed into: an unreadable prompt
  // row is not an empty one.
  if (ui && (ui.ui === 'composer' || ui.ui === 'waiting') && (ui.draft === null || ui.draft === undefined)) {
    return { steps: [], skip: 'draft_unreadable' };
  }
  const draft = draftOf(ui);
  if (draft === adapter.resumeText) return { steps: [STEP.ENTER] };
  if (draft === '') return { steps: [STEP.SUBMIT_TEXT] };
  return { steps: [], skip: 'draft_present' };
}

/**
 * Pure planner.
 * @param {{ui: string, cancelKey: 'esc'|null, draft: string|null}} ui
 * @param {{signal: 'reset'|'account_changed'|'owner'|null, adapter: object}} context
 * @returns {{steps: string[], skip?: string, waitSelfContinue?: true}}
 */
function planSteps(ui, context) {
  const { signal, adapter } = context || {};
  if (!ui || !adapter) return { steps: [], skip: 'ui_unknown' };
  switch (ui.ui) {
    case 'menu':
      if (ui.cancelKey === 'esc') return { steps: [STEP.CANCEL_DIALOG] };
      return { steps: [], skip: 'no_advertised_cancel' };
    case 'stale':
      // The screen asks for Enter.
      return { steps: [STEP.ENTER] };
    case 'composer':
    case 'exited':
      // `exited` is restored by the caller first, then follows the composer rule.
      return composerPlan(ui, adapter);
    case 'waiting':
      // A waiting session on a self-continuing provider is given the reset window to continue on its
      // own; any other signal (or a provider that does not self-continue) is treated as a composer.
      if (signal === 'reset' && adapter.selfContinues) return { steps: [], waitSelfContinue: true };
      return composerPlan(ui, adapter);
    default:
      return { steps: [], skip: 'ui_unknown' };
  }
}

function outcome(ctmSessionId, result, step, reason) {
  return { ctmSessionId, outcome: result, step: step || null, reason: reason || null };
}

/**
 * Build the resumer.
 * @param {{
 *   readScreen: (id: string) => {text: string, rows: Array|null} | Promise<{text: string, rows: Array|null}>,
 *   writeKey: (id: string, key: 'esc'|'enter') => void,
 *   submitPrompt: (id: string, text: string) => void,
 *   now: () => number,
 *   delay: (ms: number) => Promise<void>,
 *   ownerHoldOf?: (id: string) => number|null,
 *   restoreSession?: (id: string) => Promise<void>,
 *   waitRepaint?: (id: string, ms: number) => Promise<void>,
 *   observeTurn?: (id: string, ms: number) => Promise<boolean>,
 *   adapterFor?: (providerId: string) => object|null,
 *   providerOf?: (id: string) => string|null,
 *   kindOf?: (id: string) => 'coordinator'|'lane'|'worker'|'other',
 *   sessionsOfEpisode?: (key: string) => string[],
 * }} deps
 */
function createUsageLimitResumer(deps) {
  const d = deps || {};
  const readScreen = d.readScreen;
  const writeKey = d.writeKey;
  const submitPrompt = d.submitPrompt;
  const now = d.now;
  const delay = d.delay;
  if (typeof readScreen !== 'function' || typeof writeKey !== 'function'
    || typeof submitPrompt !== 'function' || typeof now !== 'function' || typeof delay !== 'function') {
    throw new TypeError('createUsageLimitResumer requires readScreen, writeKey, submitPrompt, now and delay');
  }
  const ownerHoldOf = typeof d.ownerHoldOf === 'function' ? d.ownerHoldOf : () => null;
  const restoreSession = typeof d.restoreSession === 'function' ? d.restoreSession : null;
  const waitRepaint = typeof d.waitRepaint === 'function' ? d.waitRepaint : () => Promise.resolve();
  const observeTurn = typeof d.observeTurn === 'function' ? d.observeTurn : () => Promise.resolve(false);
  const adapterFor = typeof d.adapterFor === 'function' ? d.adapterFor : () => null;
  const providerOf = typeof d.providerOf === 'function' ? d.providerOf : () => null;
  const kindOf = typeof d.kindOf === 'function' ? d.kindOf : () => 'other';
  const sessionsOfEpisode = typeof d.sessionsOfEpisode === 'function' ? d.sessionsOfEpisode : () => [];

  // At most one attempt per (session, episodeKey, signal).
  const attempted = new Set();
  // At most one in-flight resumeOne per session at a time.
  const inFlight = new Set();

  function humanRecent(ctmSessionId) {
    const held = ownerHoldOf(ctmSessionId);
    if (held === null || held === undefined) return false;
    return now() - Number(held) < HUMAN_VETO_MS;
  }

  // The screen read is awaited, so the server's async mirror reader and a test's sync fake both work.
  async function readUi(adapter, ctmSessionId) {
    return adapter.readUi(await readScreen(ctmSessionId));
  }

  /**
   * Resume one session's limit episode.
   * @returns {Promise<{ctmSessionId: string, outcome: 'resumed'|'skipped'|'unconfirmed'|'self_continued', step: string|null, reason: string|null}>}
   */
  async function resumeOne(ctmSessionId, opts) {
    const options = opts || {};
    const episodeKey = options.episodeKey;
    let signal = options.signal === undefined ? null : options.signal;
    const attemptKey = `${ctmSessionId}|${episodeKey}|${signal}`;

    // One resumeOne per session at a time. The guard is taken synchronously, before any await,
    // so a second concurrent call for the same session is rejected rather than doubling its writes.
    if (inFlight.has(ctmSessionId)) return outcome(ctmSessionId, 'skipped', null, 'in_progress');
    inFlight.add(ctmSessionId);
    try {
      if (attempted.has(attemptKey)) return outcome(ctmSessionId, 'skipped', null, 'already_attempted');
      if (humanRecent(ctmSessionId)) return outcome(ctmSessionId, 'skipped', null, 'human_recent');

      const adapter = adapterFor(providerOf(ctmSessionId));
      if (!adapter || typeof adapter.readUi !== 'function') {
        return outcome(ctmSessionId, 'skipped', null, 'no_adapter');
      }

      let ui = await readUi(adapter, ctmSessionId);
      // Each write is bounded to one per attempt: Esc is sent at most once and the session is
      // relaunched at most once, so a screen that never changes cannot loop us into repeated writes.
      let cancelSent = false;
      let restoreCalled = false;
      for (let guard = 0; guard < MAX_STEPS; guard += 1) {
        // Owner hold is re-checked before every step.
        if (humanRecent(ctmSessionId)) return outcome(ctmSessionId, 'skipped', null, 'human_recent');

        // A session that exited is restored once, then treated as a composer.
        if (ui && ui.ui === 'exited') {
          if (!restoreSession) return outcome(ctmSessionId, 'skipped', null, 'session_exited');
          if (restoreCalled) return outcome(ctmSessionId, 'skipped', null, 'restore_failed');
          restoreCalled = true;
          // Spend the attempt before awaiting the restore, so a crash mid-restore cannot leave
          // the session eligible for a silent retry.
          attempted.add(attemptKey);
          await restoreSession(ctmSessionId);
          ui = await readUi(adapter, ctmSessionId);
          continue;
        }

        const plan = planSteps(ui, { signal, adapter });
        if (plan.skip) return outcome(ctmSessionId, 'skipped', null, plan.skip);

        if (plan.waitSelfContinue) {
          attempted.add(attemptKey);
          await delay(SELF_CONTINUE_GRACE_MS);
          const continued = await observeTurn(ctmSessionId, CONFIRM_MS);
          if (continued) return outcome(ctmSessionId, 'self_continued', null, 'self_continue');
          // No self-continue: the session is treated as a composer from here on.
          signal = null;
          ui = await readUi(adapter, ctmSessionId);
          continue;
        }

        const step = plan.steps[0];
        if (step === STEP.CANCEL_DIALOG) {
          // The dialog is cancelled once. If the repaint still shows the menu, the cancel had no
          // effect and we stop rather than send Esc again.
          if (cancelSent) return outcome(ctmSessionId, 'skipped', null, 'cancel_no_effect');
          cancelSent = true;
          attempted.add(attemptKey);
          await writeKey(ctmSessionId, 'esc');
          await waitRepaint(ctmSessionId, REPAINT_MS);
          ui = await readUi(adapter, ctmSessionId);
          continue;
        }
        if (step === STEP.ENTER) {
          attempted.add(attemptKey);
          await writeKey(ctmSessionId, 'enter');
          const confirmed = await observeTurn(ctmSessionId, CONFIRM_MS);
          return outcome(ctmSessionId, confirmed ? 'resumed' : 'unconfirmed', step, confirmed ? 'turn_observed' : 'no_turn');
        }
        if (step === STEP.SUBMIT_TEXT) {
          attempted.add(attemptKey);
          await submitPrompt(ctmSessionId, adapter.resumeText);
          const confirmed = await observeTurn(ctmSessionId, CONFIRM_MS);
          return outcome(ctmSessionId, confirmed ? 'resumed' : 'unconfirmed', step, confirmed ? 'turn_observed' : 'no_turn');
        }
        return outcome(ctmSessionId, 'skipped', null, 'ui_unknown');
      }
      return outcome(ctmSessionId, 'skipped', null, 'step_budget');
    } finally {
      inFlight.delete(ctmSessionId);
    }
  }

  /**
   * "Resume all" for one episode: coordinators first, then lanes, workers and other sessions, drained
   * in batches of RESUME_BATCH with a RESUME_GAP_MS gap between them.
   * @returns {Promise<{episodeKey: string, results: object[]}>}
   */
  async function resumeEpisode(episodeKey, opts) {
    const options = opts || {};
    const signal = options.signal === undefined ? null : options.signal;
    const ids = sessionsOfEpisode(episodeKey) || [];
    const ordered = ids
      .map((id, index) => ({ id, index, rank: kindRank(kindOf(id)) }))
      .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
      .map((row) => row.id);

    const results = [];
    for (let offset = 0; offset < ordered.length; offset += RESUME_BATCH) {
      const batch = ordered.slice(offset, offset + RESUME_BATCH);
      // A batch resumes its sessions concurrently, so a batch of 4 costs one confirm window rather
      // than 4 x (confirm + self-continue). `Promise.all` keeps the results in the batch's order.
      const batchResults = await Promise.all(
        batch.map((id) => resumeOne(id, { episodeKey, signal })),
      );
      results.push(...batchResults);
      if (offset + RESUME_BATCH < ordered.length) await delay(RESUME_GAP_MS);
    }
    return { episodeKey, results };
  }

  return { resumeOne, resumeEpisode };
}

module.exports = {
  RESUME_BATCH,
  RESUME_GAP_MS,
  CONFIRM_MS,
  HUMAN_VETO_MS,
  RESET_GRACE_MS,
  SELF_CONTINUE_GRACE_MS,
  IDENTITY_POLL_MS,
  STEP,
  planSteps,
  createUsageLimitResumer,
};
