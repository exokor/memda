'use strict';

// The ONE owner
// question per usage-limit EPISODE.
//
// A provider usage limit (`dialog_kind: 'usage_limit'`) is not a dialog a keystroke clears: the ways out
// are to WAIT for the reset (CTM resumes automatically), to SWITCH ACCOUNT on this box's AI Providers
// page, or to press "Resume all". None of those is something CTM may do on its own, so the OWNER is
// told — exactly ONCE per episode, whatever the number of lanes the episode holds.
//
// WHY A MODULE OF ITS OWN. Three callers need the same three things and none of them can own them:
// lib/usage-limit/service.js owns the episode store and exposes an `onEpisodeChange` subscription seam;
// the server init builds the owner-question surface, and the TEXTS are the exact words a test
// must assert without standing up a server. So: the text, the Pacific rendering, the durable receipt
// read/write and the subscriber live here; the service and the init stay one call each.
//
// THE DEDUP IS THE RECEIPT, NOT THE STORE. The question text carries the member counts, which
// change as lanes join, so the owner-question store's own text-normalised dedup cannot be the only
// guard. Instead one durable row of the EXISTING settings table records "this episode was asked about"
// (`usage_limit.owner_question.<episodeKey>`), so a CTM restart, a watchdog re-creation or a repeat
// `opened` event never opens a second question — the same "the row IS the episode" shape
// lib/program/lane-dialog-owner.js#appendDialogOwnerReceipt uses, in the one store this feature already
// writes labels to (lib/usage-limit/service.js#LABEL_PREFIX).
//
// NOTHING HERE READS THE RUNTIME OR TOUCHES A SESSION DIRECTLY. Every dependency is injected — the
// service (for `list()`), the owner-question surface (read LAZILY at event time, because the routes are
// configured after this module is built), the settings KV and the log — so the whole rule is testable
// with three fakes.

/**
 * The fixed asker id the ONE question is opened under. The owner-question surface accepts any
 * non-empty asker id (lib/storage/program-owner-question-store.js#ownerQuestionOpen only requires a
 * non-empty string), so ONE question covers every program in the episode rather than one per EM. The
 * SAME id closes it — owner-questions#close refuses a caller that is not the row's asker.
 * @type {string}
 */
const OWNER_ASKER_ID = 'usage-limit';

/** The settings-table receipt prefix, one row per episode key. */
const RECEIPT_PREFIX = 'usage_limit.owner_question.';

/** The one zone the owner reads reset times in ("PT"). */
const PACIFIC_TZ = 'America/Los_Angeles';

/** The owner-question surface's own ceilings (lib/program/owner-questions.js), re-spelled so the
 * question is clamped to what the surface accepts before it is sent. */
const OWNER_QUESTION_TEXT_MIN = 20;
const OWNER_QUESTION_TEXT_MAX = 1000;
const HOW_TO_ANSWER_MAX = 300;
/** The owner-questions ceiling (lib/program/owner-questions.js#ASK_MAX), re-spelled for the same reason. */
const ASK_MAX = 200;

/** The settings row one episode's receipt lives in. PURE. */
function receiptKeyFor(episodeKey) {
  return `${RECEIPT_PREFIX}${String(episodeKey == null ? '' : episodeKey)}`;
}

/** The `session`/`weekly`/`model` word, or the generic "usage" when the episode named no kind. PURE. */
function limitKindWord(limitKind) {
  const kind = String(limitKind || '');
  if (kind === 'session' || kind === 'weekly' || kind === 'model') return `${kind} `;
  return '';
}

/** The episode's reset instant as Pacific wall-clock ("Sun Nov 30, 11:00 AM"), or null when unreadable. */
function pacificResetText(resetsAtMs) {
  const ms = Number(resetsAtMs);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: PACIFIC_TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
    }).format(new Date(ms));
  } catch {
    return null; // expected: an unreadable zone/timestamp renders as "unknown" below
  }
}

/** The member counts, by the kind the service's `list` reports (`lane`/`coordinator`/`worker`/…). PURE. */
function memberCountsByKind(sessions) {
  const counts = { lanes: 0, coordinators: 0, workers: 0, others: 0, total: 0 };
  for (const one of Array.isArray(sessions) ? sessions : []) {
    const kind = String((one && one.kind) || '');
    counts.total += 1;
    if (kind === 'lane') counts.lanes += 1;
    else if (kind === 'coordinator') counts.coordinators += 1;
    else if (kind === 'worker') counts.workers += 1;
    else counts.others += 1;
  }
  return counts;
}

/**
 * The question text: the provider, the account label (from the service — NEVER a raw identity ref), the
 * limit kind, the reset time in Pacific, the member counts, and the three ways out.
 *
 * The EM-session count is NOT printed. The service's `kindOf` classifies a program lane
 * today; a coordinator comes back as something else, so the line always read "0 EM session(s)" — a claim
 * the text cannot back. The lanes / workers / other counts stay, the GATE still demands
 * `lanes + coordinators >= 1`, so this line becomes correct the moment `kindOf` learns about coordinators.
 *
 * NO SCREEN TEXT rides this line: the episode's `resetText`/excerpt is a screen dump and this is an
 * owner-facing sentence. The account is the service's own display label (or its "Account N" fallback),
 * never `identityRef`. PURE.
 * @param {{providerId?:string, accountLabel?:string, limitKind?:string, resetsAtMs?:number|null,
 *   counts?:object}} args
 * @returns {string} 20..1,000 chars — the surface's own range
 */
function usageLimitOwnerText({ providerId = '', accountLabel = '', limitKind = '', resetsAtMs = null, counts = null } = {}) {
  const provider = String(providerId || '').trim() || 'A provider';
  const account = String(accountLabel || '').trim();
  const counts0 = counts || { lanes: 0, coordinators: 0, workers: 0, others: 0, total: 0 };
  const reset = pacificResetText(resetsAtMs);
  const head = `${provider} hit its ${limitKindWord(limitKind)}usage limit${account ? ` (account ${account})` : ''}.`;
  const when = reset ? ` It resets ${reset} PT.` : ' Its reset time is unknown.';
  const who = ` ${counts0.lanes} program lane(s) are paused`
    + ` (${counts0.workers} worker(s), ${counts0.others} other).`;
  const out = ' Ways out: wait for the reset (CTM resumes automatically), switch account on this box'
    + ' (AI Providers page), or press Resume all.';
  const text = `${head}${when}${who}${out}`;
  if (text.length >= OWNER_QUESTION_TEXT_MIN) return text.slice(0, OWNER_QUESTION_TEXT_MAX);
  return `${text} ((usage-limit episode))`.slice(0, OWNER_QUESTION_TEXT_MAX);
}

/** The one line telling the owner what an answer looks like (the surface's own ceiling). PURE. */
function usageLimitOwnerHowToAnswer() {
  return 'Wait for the reset — CTM resumes the session automatically. Or switch account on this box on '
    + 'the AI Providers page, or press Resume all for the episode. CTM asks once per episode and sends no key.';
}

/** Collapse to one line and clip to `budget`, spending the ellipsis INSIDE the budget. PURE. */
function _askLabel(raw, budget) {
  const clean = String(raw === undefined || raw === null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (clean.length <= budget) return clean;
  return budget > 0 ? `${clean.slice(0, budget - 1).trimEnd()}…` : '';
}

/**
 * The ONE line the owner answers for this producer — what to do about the episode holding the
 * program's lanes. It names the provider (clipped so the whole ask stays <= ASK_MAX) and offers exactly
 * the three ways out usageLimitOwnerHowToAnswer() above names: wait for the reset, switch the account on
 * this box, or press Resume all. PURE.
 * @param {{providerId?:string}} args
 * @returns {string} 12..200 chars, one line, ending in "?"
 */
function usageLimitOwnerAsk({ providerId = '' } = {}) {
  const tail = ' hit its usage limit — wait for the reset, switch the account, or press Resume all?';
  const provider = _askLabel(providerId, ASK_MAX - tail.length) || 'A provider';
  return `${provider}${tail}`;
}

/** How long `sweep()` may act at most once. The reconcile timer beats far more often than an
 * episode's state changes, so a 60 s beat keeps that timer cheap while still retrying promptly. */
const SWEEP_MIN_INTERVAL_MS = 60_000;

/**
 * Build the ONE-question-per-episode subscriber.
 *
 * This is LEVEL-triggered, not edge-triggered. The store fires `opened` once per
 * episode key and then `member` for every joining lane, so an open that failed or was refused must not be
 * lost: `member` takes the same guarded path, and `sweep()` — called on the existing reconcile timer —
 * re-tries every un-receipted open episode in `service.list()`. A close the surface refuses keeps its
 * receipt marked `closeOwed: {signal}`, so the question can never stay open for ever: `sweep()` re-tries
 * it, and a later `opened` for the same key closes the old question BEFORE asking afresh.
 *
 * The per-key guard COALESCES rather than drops (see `guarded`): draining one episode emits 29 `member`
 * events and then `cleared` in a single tick, and a guard that dropped the late caller would lose the
 * close entirely.
 *
 * @param {{
 *   service: object,                 // lib/usage-limit/service.js — `list()` is read per event
 *   ownerQuestions?: Function,       // () => the owner-question instance, resolved per event (lazy)
 *   getSetting?: Function,           // the EXISTING settings KV read (durable receipt)
 *   setSetting?: Function,           // the EXISTING settings KV write (durable receipt)
 *   now?: Function,
 *   log?: object,
 * }} deps
 * @returns {{onEpisodeChange: Function, handleOpened: Function, handleCleared: Function, sweep: Function}}
 */
function createUsageLimitOwner(deps = {}) {
  const service = deps.service || null;
  const questionsGetter = typeof deps.ownerQuestions === 'function' ? deps.ownerQuestions : null;
  const getSetting = typeof deps.getSetting === 'function' ? deps.getSetting : null;
  const setSetting = typeof deps.setSetting === 'function' ? deps.setSetting : null;
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = deps.log && typeof deps.log === 'object' ? deps.log : console;

  // ONE open or close per episode key at a time. The store fires `opened` plus a `member` per joining
  // lane in the same tick and each handler runs detached, so without this guard they would race into the
  // surface and could open two rows before either receipt landed.
  const inFlight = new Set();
  // The intent that arrived WHILE the key was busy — episodeKey -> {open, close, signal}. It is
  // coalesced into one follow-up run rather than dropped, so the `cleared` event that rides the tail of a
  // membership burst still closes the question.
  const pendingIntent = new Map();
  // Closes the surface refused — episodeKey -> {signal, questionId}. Retried by `sweep()` and by the
  // next `opened`, so a failed close is delayed, never lost.
  const owedCloses = new Map();
  // The receipt keys THIS process already knows about, created lazily on first need (never at
  // construction — a box that never hits a limit pays nothing). This is what lets `sweep()` return
  // without a single settings read when there is nothing to do.
  let receiptIndex = null;
  let lastSweepMs = null;

  function knownReceipts() {
    if (receiptIndex === null) receiptIndex = new Set();
    return receiptIndex;
  }

  /** The durable receipt for an episode, or null. Every hit is remembered in `knownReceipts()`. */
  function readReceipt(episodeKey) {
    if (!getSetting || !episodeKey) return null;
    try {
      const value = getSetting(receiptKeyFor(episodeKey), null);
      const receipt = value && typeof value === 'object' ? value : null;
      if (receipt) knownReceipts().add(String(episodeKey));
      return receipt;
    } catch (error) {
      // REPORT-worthy but non-fatal: an unreadable receipt reads as "never asked" — the worst case is
      // ONE repeated question after a store hiccup, never a lost limit.
      log.error('[usage-limit-owner] receipt read failed:', (error && error.message) || error);
      return null;
    }
  }

  function writeReceipt(episodeKey, payload) {
    if (!setSetting || !episodeKey) return;
    if (payload) knownReceipts().add(String(episodeKey));
    else knownReceipts().delete(String(episodeKey));
    try {
      const written = setSetting(receiptKeyFor(episodeKey), payload);
      if (written && typeof written.catch === 'function') {
        written.catch((error) => log.error('[usage-limit-owner] receipt write failed:', (error && error.message) || error));
      }
    } catch (error) {
      // REPORT: the row is written or it is not; the next event (or sweep) re-derives the same fact.
      log.error('[usage-limit-owner] receipt write failed:', (error && error.message) || error);
    }
  }

  /** Every live episode the service reports; `[]` when the list cannot be read. */
  function listEpisodes() {
    if (!service || typeof service.list !== 'function') return [];
    try {
      const episodes = service.list();
      return Array.isArray(episodes) ? episodes : [];
    } catch (error) {
      // REPORT: an unreadable list is not an episode — the next event (or sweep) re-derives it.
      log.error('[usage-limit-owner] episode list read failed:', (error && error.message) || error);
      return [];
    }
  }

  function episodeByKey(key) {
    return listEpisodes().find((one) => one && String(one.key) === String(key)) || null;
  }

  /** Remember an intent that arrived while `key` was busy, so it is COALESCED, never dropped. */
  function noteIntent(key, intent) {
    const current = pendingIntent.get(key) || { open: false, close: false, signal: 'unknown' };
    if (intent.open) current.open = true;
    if (intent.close) {
      current.close = true;
      current.signal = intent.signal || current.signal;
    }
    pendingIntent.set(key, current);
  }

  /**
   * Run one intent for `key`: a CLOSE first, then an ask (never two rows for one episode, and a
   * question whose episode is gone is closed before a fresh one goes out).
   * @returns {Promise<'opened'|'reused'|'closed'|'none'>}
   */
  async function runIntent(key, intent) {
    if (!intent.close) return openForKey(key);
    const closed = await closeForKey(key, intent.signal);
    if (!intent.open || closed === 'closed') return closed;
    return 'none'; // the old question could not be closed; leaving it beats two rows for one episode
  }

  /**
   * One open/close per key at a time. A second caller is not DROPPED — it is coalesced into one follow-up
   * run, because the store fires a burst in a single tick: draining a 30-lane episode emits 29
   * `member` events and then the `cleared` one, and a guard that dropped the late caller would lose the
   * close entirely (the exact leak this fixes).
   * @returns {Promise<'opened'|'reused'|'closed'|'none'|'coalesced'>}
   */
  async function guarded(key, intent) {
    if (inFlight.has(key)) {
      noteIntent(key, intent);
      return 'coalesced';
    }
    inFlight.add(key);
    try {
      let outcome = await runIntent(key, intent);
      // The follow-up runs ONCE per burst; the bound is a safety valve, since only a store that fired
      // events for ever could ask for more rounds than this.
      for (let round = 0; round < 8 && pendingIntent.has(key); round += 1) {
        const next = pendingIntent.get(key);
        pendingIntent.delete(key);
        outcome = await runIntent(key, next);
      }
      return outcome;
    } finally {
      pendingIntent.delete(key);
      inFlight.delete(key);
    }
  }

  /**
   * Close the ONE question for `key` and drop its receipt. Unguarded — callers own `guarded`.
   *
   * A close the surface refuses or throws on KEEPS the receipt and marks it `closeOwed: {signal}`. The
   * row is still open on the surface, so forgetting it would strand the owner with a question nothing ever
   * closes; `sweep()` and the next `opened` both retry the owed close.
   * @returns {Promise<'closed'|'none'>}
   */
  async function closeForKey(key, signal, questionIdHint) {
    const receipt = readReceipt(key);
    const owed = owedCloses.get(key);
    const questionId = (receipt && receipt.questionId) || (owed && owed.questionId) || questionIdHint || null;
    if (!questionId) return 'none';
    const questions = questionsGetter ? questionsGetter() : null;
    if (!questions || typeof questions.close !== 'function') return 'none';
    let result = null;
    try {
      // `close` requires the caller to BE the row's asker — the fixed id above opened it, so it closes it.
      result = await questions.close({
        callerSessionId: OWNER_ASKER_ID,
        id: String(questionId),
        state: 'withdrawn',
        reason: `cleared: ${signal || 'unknown'}`,
      });
    } catch (error) {
      // REPORT: the row is still open — the OWED close below is what makes sweep() retry it.
      log.error('[usage-limit-owner] owner question close failed:', (error && error.message) || error);
      result = null;
    }
    if (!result || result.ok !== true) {
      // REPORT: a refused close (surface gone, row no longer open, …) is the same debt as a throw.
      if (result) log.error(`[usage-limit-owner] owner question close refused: ${(result && result.code) || 'unknown'}`);
      const owedSignal = signal || (owed && owed.signal) || 'unknown';
      owedCloses.set(key, { signal: owedSignal, questionId: String(questionId) });
      writeReceipt(key, {
        episodeKey: key, questionId: String(questionId), atMs: Number(clock()), closeOwed: { signal: owedSignal },
      });
      return 'none';
    }
    owedCloses.delete(key);
    writeReceipt(key, null);
    log.info(`[usage-limit-owner] closed the question for episode ${key}`);
    return 'closed';
  }

  /**
   * ONE question for the episode, opened ONLY when it holds at least one program lane or EM
   * session, and never a second time (the receipt is the guard). Unguarded — callers own `guarded`.
   *
   * A previous close still OWED for this key closes first — never two rows for one episode — and only
   * then does a fresh question go out.
   * @returns {Promise<'opened'|'reused'|'none'>}
   */
  async function openForKey(key) {
    if (knownReceipts().has(key)) return 'reused'; // a hit in memory costs no settings read at all
    const prior = readReceipt(key);
    if (prior && prior.closeOwed) {
      const closed = await closeForKey(key, prior.closeOwed.signal, prior.questionId);
      if (closed !== 'closed') return 'none'; // still open on the surface — sweep() retries it
    } else if (prior) {
      return 'reused'; // A repeat `opened` (or a restart) asks nothing
    }
    const questions = questionsGetter ? questionsGetter() : null;
    if (!questions || typeof questions.open !== 'function') return 'none';
    const episode = episodeByKey(key);
    if (!episode) return 'none';
    const counts = memberCountsByKind(episode.sessions);
    if (counts.lanes + counts.coordinators < 1) return 'none'; // not a program limit
    const args = {
      askerSessionId: OWNER_ASKER_ID,
      programId: null,
      question: usageLimitOwnerText({
        providerId: episode.providerId, accountLabel: episode.accountLabel,
        limitKind: episode.limitKind, resetsAtMs: episode.resetsAtMs, counts,
      }),
      howToAnswer: usageLimitOwnerHowToAnswer(),
      // The ONE line the owner answers, naming the episode's provider.
      ask: usageLimitOwnerAsk({ providerId: episode.providerId }),
    };
    let result = null;
    try {
      result = await questions.open(args);
    } catch (error) {
      // REPORT: no row written, so no receipt — the next `member` event (or sweep()) retries.
      log.error('[usage-limit-owner] owner question failed:', (error && error.message) || error);
      return 'none';
    }
    if (!result || result.ok !== true) {
      // REPORT: a refused open (surface off, store unavailable) leaves no receipt, so it retries.
      log.error(`[usage-limit-owner] owner question refused: ${(result && result.code) || 'unknown'}`);
      return 'none';
    }
    writeReceipt(key, {
      episodeKey: key, questionId: result.question && result.question.id ? String(result.question.id) : null, atMs: Number(clock()),
    });
    log.info(`[usage-limit-owner] asked once about episode ${key} (${counts.lanes + counts.coordinators} program member(s))`);
    return result.reused === true ? 'reused' : 'opened';
  }

  /** The guarded open, as the subscriber uses it. */
  async function handleOpened(event) {
    const key = event && event.key ? String(event.key) : '';
    if (!key) return 'none';
    return guarded(key, { open: true });
  }

  /** The guarded close, as the subscriber uses it. */
  async function handleCleared(event) {
    const key = event && event.key ? String(event.key) : '';
    if (!key) return 'none';
    return guarded(key, { close: true, signal: (event && event.signal) || 'unknown' });
  }

  /**
   * The service's `onEpisodeChange` subscriber. LEVEL-triggered: `opened` and `member` run the SAME
   * guarded open, so one that failed or was refused is retried by the next event instead of being lost.
   * The handler defers one microtask, because the store fires `opened` BEFORE it adds the first member —
   * deferring reads the episode WITH its members.
   *
   * @param {{type: string, key: string, signal?: string}} event
   */
  function onEpisodeChange(event) {
    if (!event || typeof event !== 'object') return;
    const key = event.key ? String(event.key) : '';
    if (!key) return;
    const type = String(event.type || '');
    if (type !== 'opened' && type !== 'member' && type !== 'cleared') return;
    const intent = type === 'cleared' ? { close: true, signal: event.signal || 'unknown' } : { open: true };
    // A detached promise: the store must never await a question. Failures are REPORTED inside.
    Promise.resolve().then(() => guarded(key, intent)).catch((error) => {
      log.error(`[usage-limit-owner] ${type} handler failed:`, (error && error.message) || error);
    });
  }

  /**
   * The level-triggered retry, called on the reconcile timer. It re-tries every un-receipted open
   * episode in `service.list()` and every close the surface refused, so an attempt lost to a refusal, a
   * store hiccup or a CTM restart is still honoured. One ACTING sweep per SWEEP_MIN_INTERVAL_MS.
   *
   * EMPTY IS FREE: with nothing owed, no live episode and no receipt known in memory it returns WITHOUT a
   * single settings read — the common case on a box that never hits a limit.
   * @returns {Promise<'swept'|'idle'|'throttled'|'none'>}
   */
  async function sweep() {
    try {
      const owed = [...owedCloses.keys()];
      const episodes = listEpisodes();
      if (owed.length === 0 && episodes.length === 0 && knownReceipts().size === 0) return 'idle';
      const nowMs = Number(clock());
      if (Number.isFinite(lastSweepMs) && nowMs - lastSweepMs < SWEEP_MIN_INTERVAL_MS) return 'throttled';
      lastSweepMs = nowMs;
      let acted = 0;
      for (const key of owed) {
        const owedClose = owedCloses.get(key) || {};
        const outcome = await guarded(key, { close: true, signal: owedClose.signal });
        if (outcome === 'closed') acted += 1;
      }
      for (const episode of episodes) {
        const key = episode && episode.key ? String(episode.key) : '';
        if (!key || inFlight.has(key) || knownReceipts().has(key)) continue; // a known receipt: no read at all
        if ((await guarded(key, { open: true })) === 'opened') acted += 1;
      }
      return acted > 0 ? 'swept' : 'idle';
    } catch (error) {
      // REPORT: the sweep rides a timer; it must never take that timer down with it.
      log.error('[usage-limit-owner] sweep failed:', (error && error.message) || error);
      return 'none';
    }
  }

  return { onEpisodeChange, handleOpened, handleCleared, sweep };
}

module.exports = {
  OWNER_ASKER_ID,
  RECEIPT_PREFIX,
  SWEEP_MIN_INTERVAL_MS,
  OWNER_QUESTION_TEXT_MAX,
  HOW_TO_ANSWER_MAX,
  receiptKeyFor,
  limitKindWord,
  pacificResetText,
  memberCountsByKind,
  usageLimitOwnerText,
  usageLimitOwnerHowToAnswer,
  usageLimitOwnerAsk,
  createUsageLimitOwner,
};
