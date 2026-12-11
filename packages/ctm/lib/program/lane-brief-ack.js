'use strict';

// The DELIVERY ACKNOWLEDGEMENT of a program lane's brief.
//
// The fact this module owns: a lane brief is delivered when — and only when — the provider
// TRANSCRIPT holds a user turn carrying both the brief's first line and the lane's ticket id, stamped
// at or after the launch. Nothing else is evidence: keys written, a live process, an idle status and a
// booting TUI all produce output without the TL ever having the brief (a keystroke can reach the TUI
// before Claude Code draws its alt screen).
//
// The bound: LANE_BRIEF_ACK_TIMEOUT_MS (60 s — comfortably longer than a normal automatic
// delivery takes). No turn by then → the `lane-brief-<ticket>` row goes
// `needs_attention/lane_brief_unconfirmed`, the lane records `brief_state='unconfirmed'`, and the EM is
// woken EXACTLY ONCE. A late turn (someone pressed Enter by hand) flips both to `delivered` with no
// second wake: the polling continues at 30 s intervals until LANE_BRIEF_ACK_LATE_WINDOW_MS (30 min),
// then stops.
//
// NO I/O OF ITS OWN. Every reader/writer is injected: `findDurableUserTurn` (the transcript read, built
// in production over lib/remote-submission-durability.js — which owns both the provider-transcript
// resolution and the off-main-thread read pool), `storeStatus` (the ONE submission status writer,
// lib/remote-submission-status.js / lib/remote-relay-store.js — never raw SQL here), `markLaneBrief`
// (the program store's `program_lanes.brief_json` writer), `wakeEm`, `now`, `setTimer` and a
// diagnostics recorder. `createLaneBriefDelivery` binds the production set, and `laneBriefDeliveryFor(S)`
// is that binding for one server state object — the ONE bundle server/init/14.js hands to
// lib/api/programs and server/init/07.js's boot re-entry reads, see below.
//
// The transcript access rule this module deliberately does NOT break: no fs call lives here, so
// tools/transcript-open-lint.js has nothing to police; production resolves transcript paths through
// lib/session-file-resolver.js (codex) / the session's own jsonl path (claude) inside the durability
// reader, and reads them off the main thread through the read pool.

const { REMOTE_SUBMISSION_OBSERVE_DELAYS_MS } = require('../submission-ack');
const {
  laneBriefClientMessageId, LANE_BRIEF_CLIENT_MESSAGE_ID_PREFIX, firstNonEmptyLine,
} = require('./lane-launch');
// The observer's own normalizers — the SAME ones its durable match uses, so the acknowledgement and the
// observer can never disagree about what "the text" or "the timestamp" of a transcript turn is.
// `durablePromptMatch` itself cannot be reused for a lane brief: it compares a turn to ONE submitted
// string (near-equality plus an ≥ 80-char containment rule), while a lane brief needs "contains BOTH the
// first line and the ticket id" — the first line is `# Program lane brief` (17 chars), far below that
// rule's containment floor, so the two-needle test below is the honest reading of the same evidence.
const { normalizeSubmissionText, timestampMs } = require('../remote-submission-observer');
// The lane's own readers (the board's), so the state the watch writes and the state the EM reads are
// two views of ONE row — no second SQL for `program_lanes` here.
const storeRead = require('./store-read');

const LANE_BRIEF_ACK_TIMEOUT_MS = 60_000;
// After the ladder, poll every 10 s until the timeout, then every 30 s until the late window ends.
const LANE_BRIEF_ACK_STEADY_POLL_MS = 10_000;
const LANE_BRIEF_ACK_LATE_POLL_MS = 30_000;
const LANE_BRIEF_ACK_LATE_WINDOW_MS = 30 * 60_000;
// The row status that MEANS "the transcript holds the brief": lib/remote-submission-status.js stamps
// `accepted_at` for it (and deliberately not for `launched_with_prompt`).
const LANE_BRIEF_DELIVERED_STATUS = 'durable_user_message_seen';
const LANE_BRIEF_UNCONFIRMED_REASON = 'lane_brief_unconfirmed';
const LANE_BRIEF_STATES = Object.freeze(['pending', 'delivered', 'unconfirmed']);

function positiveInt(value, fallback) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The absolute poll offsets (ms from the start of the watch) for one acknowledgement window.
 * PURE — the whole schedule is a table, so a test can assert it without timers.
 *
 *   1. REMOTE_SUBMISSION_OBSERVE_DELAYS_MS ([250, 750, 1500, 3000, 6000, 10000, 16000] — the existing
 *      observer ladder) as cumulative offsets while they stay under the timeout;
 *   2. every LANE_BRIEF_ACK_STEADY_POLL_MS (10 s) up to the timeout;
 *   3. the timeout itself — the ONE instant the unconfirmed verdict is written;
 *   4. every LANE_BRIEF_ACK_LATE_POLL_MS (30 s) up to LANE_BRIEF_ACK_LATE_WINDOW_MS (30 min).
 *
 * @param {{timeoutMs?:number, lateWindowMs?:number, steadyPollMs?:number, latePollMs?:number}} [options]
 * @returns {number[]} ascending offsets, the last one `<= lateWindowMs`
 */
function laneBriefPollOffsets(options = {}) {
  const timeoutMs = positiveInt(options.timeoutMs, LANE_BRIEF_ACK_TIMEOUT_MS);
  const lateWindowMs = Math.max(timeoutMs, positiveInt(options.lateWindowMs, LANE_BRIEF_ACK_LATE_WINDOW_MS));
  const steadyPollMs = positiveInt(options.steadyPollMs, LANE_BRIEF_ACK_STEADY_POLL_MS);
  const latePollMs = positiveInt(options.latePollMs, LANE_BRIEF_ACK_LATE_POLL_MS);
  const offsets = [];
  let at = 0;
  for (const step of REMOTE_SUBMISSION_OBSERVE_DELAYS_MS) {
    at += step;
    if (at >= timeoutMs) break;
    offsets.push(at);
  }
  let steady = (offsets.length ? offsets[offsets.length - 1] : 0) + steadyPollMs;
  while (steady < timeoutMs) {
    offsets.push(steady);
    steady += steadyPollMs;
  }
  offsets.push(timeoutMs);
  for (let late = timeoutMs + latePollMs; late <= lateWindowMs; late += latePollMs) offsets.push(late);
  return offsets;
}

/** Mirrors lib/remote-submission-observer.js#promptMessageText — not exported by that module. */
function promptMessageTextOf(message) {
  if (message === null || message === undefined) return '';
  if (typeof message === 'string') return message;
  return message.text || message.content || message.message || '';
}

/** Mirrors lib/remote-submission-observer.js#promptMessageTimestampMs (its own field order). */
function promptMessageTimestampOf(message) {
  if (!message || typeof message !== 'object') return 0;
  return timestampMs(message.timestamp || message.created_at || message.createdAt || message.time || message.ts);
}

/**
 * The delivery evidence in a list of transcript turns — the FIRST turn whose normalized text
 * contains EVERY needle (`mustContain`) and whose timestamp is at or after `minTimestampMs`.
 *
 * A turn with no timestamp is NOT evidence when a floor is given (`minTimestampMs > 0`), exactly as
 * lib/remote-submission-observer.js#durablePromptMatch requires: a stamp CTM cannot read cannot prove
 * the turn came after the launch.
 *
 * @param {Array<object|string>} messages provider transcript turns, oldest-or-any order
 * @param {{mustContain?:string[], minTimestampMs?:number}} [options]
 * @returns {{matched:boolean, text:string, timestampMs:number}}
 */
function laneBriefTurnMatch(messages, options = {}) {
  const needles = (Array.isArray(options.mustContain) ? options.mustContain : [])
    .map((needle) => normalizeSubmissionText(needle))
    .filter(Boolean);
  if (!needles.length) return { matched: false, text: '', timestampMs: 0 };
  const floor = Math.max(0, Number(options.minTimestampMs) || 0);
  for (const message of (Array.isArray(messages) ? messages : [])) {
    const raw = promptMessageTextOf(message);
    if (!raw) continue;
    const text = normalizeSubmissionText(raw);
    if (!text) continue;
    let hasEveryNeedle = true;
    for (const needle of needles) {
      if (!text.includes(needle)) { hasEveryNeedle = false; break; }
    }
    if (!hasEveryNeedle) continue;
    const at = promptMessageTimestampOf(message);
    if (floor > 0 && (!at || at < floor)) continue;
    return { matched: true, text, timestampMs: at };
  }
  return { matched: false, text: '', timestampMs: 0 };
}

/**
 * The sentence, verbatim: `lane <slug>: brief not delivered to the TL session after 60 s
 * (session <id8>)`. PURE.
 * @param {{slug?:string, sessionId?:string, timeoutMs?:number}} input
 * @returns {string}
 */
function laneBriefUnconfirmedText(input = {}) {
  const seconds = Math.max(1, Math.round(positiveInt(input.timeoutMs, LANE_BRIEF_ACK_TIMEOUT_MS) / 1000));
  const slug = String(input.slug || '').trim() || 'lane';
  const id8 = String(input.sessionId || '').slice(0, 8);
  return `lane ${slug}: brief not delivered to the TL session after ${seconds} s (session ${id8})`;
}

/** The one required-dep check — a named TypeError, never a runtime "undefined is not a function". */
function requireDep(deps, name) {
  const fn = deps && deps[name];
  if (typeof fn !== 'function') throw new TypeError(`program/lane-brief-ack: deps.${name} is required`);
  return fn;
}

/**
 * Watch ONE lane brief until the transcript proves delivery, or until the late window ends.
 *
 * TIMING. The offsets are a fixed table (laneBriefPollOffsets); the elapsed clock starts when the WATCH
 * starts, not at `startedAt`. `startedAt` is the transcript-freshness floor (a turn older than the
 * launch is not this brief's delivery). For a launch that is the same instant; for a boot re-entry
 * the row already exists, and the re-entered watch gets its own bounded window rather than an
 * instantly-expired one.
 *
 * @param {{sessionId:string, ticketId:string, firstLine:string, startedAt?:number, timeoutMs?:number,
 *   launchedAt?:number, epoch?:string|null}} input
 *   `launchedAt` (epoch ms) is the instant of the launch this watch belongs to; when given, the lane row
 *   is stamped `{state:'pending', launched_at, epoch}` before the ladder, so the board's launch-failure
 *   reader scopes its report window to THIS launch (lib/program/lane-launch-failure.js). A boot
 *   re-entry (its launch row already exists) passes none and is unchanged.
 * @param {{findDurableUserTurn:Function, storeStatus:Function, markLaneBrief?:Function, wakeEm?:Function,
 *   now?:Function, setTimer:Function, recordDiagnostic?:Function}} deps
 *   `findDurableUserTurn(sessionId, {mustContain, minTimestampMs})` → `{matched, timestampMs}` (or
 *   null/undefined for "no evidence"). `storeStatus(sessionId, messageId, status, details)` is the ONE
 *   submission status writer. `markLaneBrief(ticketId, state, details)` writes the lane's
 *   `brief_state` and returns `{lane, program}` when it can, so the EM wake below can name them.
 *   `wakeEm({ticketId, slug, programId, emSessionId, message, sessionId})` wakes the EM once.
 *   `setTimer(fn, ms)` is the clock (production: an unref'd setTimeout; a test: a fake).
 * @returns {Promise<{state:string, delivered:boolean, unconfirmed:boolean, emWakes:number, attempts:number}>}
 */
async function watchLaneBriefDelivery(input = {}, deps = {}) {
  const sessionId = String(input.sessionId || '').trim();
  const ticketId = String(input.ticketId || '').trim();
  const firstLine = String(input.firstLine === null || input.firstLine === undefined ? '' : input.firstLine).trim();
  const timeoutMs = positiveInt(input.timeoutMs, LANE_BRIEF_ACK_TIMEOUT_MS);
  const startedAt = Math.max(0, Number(input.startedAt) || 0);
  // The launch this watch belongs to, and which kind of launch it is ('create' | 'resume'). A launch
  // time stamp is written onto the lane row below (markLaneBrief), so the board's launch-failure reader
  // measures THIS launch. Absent (a boot re-entry, whose launch row already exists) nothing is stamped.
  const launchedAtMs = Math.max(0, Number(input.launchedAt) || 0);
  const epoch = input.epoch === null || input.epoch === undefined || input.epoch === '' ? null : String(input.epoch);
  const findDurableUserTurn = requireDep(deps, 'findDurableUserTurn');
  const storeStatus = requireDep(deps, 'storeStatus');
  const setTimer = requireDep(deps, 'setTimer');
  const markLaneBrief = typeof deps.markLaneBrief === 'function' ? deps.markLaneBrief : null;
  const wakeEm = typeof deps.wakeEm === 'function' ? deps.wakeEm : null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const report = typeof deps.recordDiagnostic === 'function' ? deps.recordDiagnostic : null;

  const messageId = laneBriefClientMessageId(ticketId);
  const mustContain = [firstLine, ticketId].filter(Boolean);
  const offsets = laneBriefPollOffsets({ timeoutMs });
  const summary = {
    sessionId, ticketId, messageId, state: 'pending', delivered: false, unconfirmed: false,
    emWakes: 0, attempts: 0, timeoutMs, startedAt,
    ...(launchedAtMs ? { launchedAtMs, epoch } : {}),
  };

  const diagnose = (event, details) => {
    if (!report) return;
    try {
      report(sessionId, event, details);
    } catch {
      /* expected: a diagnostics sink that throws is never allowed to fail the acknowledgement watch */
    }
  };
  const wait = (ms) => new Promise((resolve) => { setTimer(resolve, ms); });

  async function markDelivered(hit) {
    summary.delivered = true;
    summary.state = 'delivered';
    summary.deliveredAtMs = Number(hit.timestampMs) || 0;
    try {
      await storeStatus(sessionId, messageId, LANE_BRIEF_DELIVERED_STATUS, {
        reason: 'lane_brief_transcript_match',
        message: 'The lane session\'s transcript contains this brief.',
        source: 'program-lane',
        evidenceSource: hit.evidenceSource || 'transcript',
      });
    } catch (error) {
      // REPORT: the verdict is the watch's own fact; a refused store write is recorded, never swallowed
      // into a silent success, and never re-queued here.
      diagnose('lane-brief-ack-status-error', { status: LANE_BRIEF_DELIVERED_STATUS, error: errorText(error) });
    }
    let marked = null;
    if (markLaneBrief) {
      try {
        marked = await markLaneBrief(ticketId, 'delivered', {
          at: new Date(now()).toISOString(), sessionId, messageId, deliveredAtMs: summary.deliveredAtMs,
        });
      } catch (error) {
        diagnose('lane-brief-ack-lane-state-error', { state: 'delivered', error: errorText(error) });
      }
    }
    summary.slug = (marked && marked.lane && marked.lane.slug) || summary.slug || null;
    diagnose('lane-brief-ack-delivered', { messageId, atMs: summary.deliveredAtMs, attempts: summary.attempts });
  }

  async function markUnconfirmed() {
    summary.unconfirmed = true;
    summary.state = 'unconfirmed';
    let marked = null;
    if (markLaneBrief) {
      try {
        marked = await markLaneBrief(ticketId, 'unconfirmed', {
          at: new Date(now()).toISOString(), sessionId, messageId, timeoutMs,
        });
      } catch (error) {
        diagnose('lane-brief-ack-lane-state-error', { state: 'unconfirmed', error: errorText(error) });
      }
    }
    const lane = (marked && marked.lane) || null;
    const program = (marked && marked.program) || null;
    summary.slug = (lane && lane.slug) || summary.slug || null;
    const text = laneBriefUnconfirmedText({ slug: (lane && lane.slug) || summary.slug, sessionId, timeoutMs });
    try {
      await storeStatus(sessionId, messageId, 'needs_attention', {
        reason: LANE_BRIEF_UNCONFIRMED_REASON,
        message: text,
        source: 'program-lane',
        evidenceSource: 'lane-brief-ack',
      });
    } catch (error) {
      diagnose('lane-brief-ack-status-error', { status: 'needs_attention', error: errorText(error) });
    }
    if (wakeEm) {
      // EXACTLY ONCE: this branch runs at the timeout instant only — `summary.unconfirmed` gates
      // it — so the late ticks of the window never wake the EM again.
      summary.emWakes += 1;
      try {
        await wakeEm({
          ticketId, sessionId, message: text, timeoutMs,
          slug: (lane && lane.slug) || summary.slug || null,
          programId: (lane && lane.programId) || null,
          emSessionId: (program && program.emCtmSessionId) || null,
        });
      } catch (error) {
        diagnose('lane-brief-ack-wake-error', { error: errorText(error) });
      }
    }
    diagnose('lane-brief-ack-unconfirmed', { messageId, timeoutMs, text, attempts: summary.attempts });
  }

  diagnose('lane-brief-ack-watch-start', { messageId, timeoutMs, startedAt, ticks: offsets.length });
  // The launch stamp, written BEFORE the ladder so the row the board reads during the window already
  // names this launch. Idempotent (`markLaneBrief` skips an identical `pending` row), so a caller that
  // announced the launch itself is not written twice. A refused write is REPORTED — the watch still runs.
  if (markLaneBrief && launchedAtMs) {
    try {
      await markLaneBrief(ticketId, 'pending', {
        at: new Date(launchedAtMs).toISOString(), sessionId, messageId, launchedAt: new Date(launchedAtMs).toISOString(), epoch,
      });
      summary.launchMarked = true;
    } catch (error) {
      diagnose('lane-brief-ack-lane-state-error', { state: 'pending', error: errorText(error) });
    }
  }
  let elapsedMs = 0;
  for (const offset of offsets) {
    await wait(offset - elapsedMs);
    elapsedMs = offset;
    summary.attempts += 1;
    let hit = null;
    try {
      hit = await findDurableUserTurn(sessionId, { mustContain, minTimestampMs: startedAt, ticketId, firstLine });
    } catch (error) {
      // REPORT: an unreadable transcript is "no evidence yet" — the next rung of the ladder retries.
      diagnose('lane-brief-ack-read-error', { error: errorText(error), attempt: summary.attempts });
      hit = null;
    }
    if (hit && hit.matched === true) {
      await markDelivered(hit);
      return summary;
    }
    if (!summary.unconfirmed && offset >= timeoutMs) await markUnconfirmed();
  }
  diagnose('lane-brief-ack-watch-end', { reason: 'late_window_exhausted', attempts: summary.attempts });
  return summary;
}

function errorText(error) {
  return String((error && error.message) || error || '');
}

/**
 * The boot re-entry selection. PURE over rows (`remoteRelayStore.listRemoteSubmissions` output,
 * or its snake_case shape).
 *
 * A row is re-entered when ALL hold:
 *   * its `message_id` is a lane brief (`lane-brief-<ticket>`);
 *   * it was created within `maxAgeMs` (30 min — the late window, the same bound the watch keeps) of
 *     `nowMs`, read against `created_at` (never `updated_at`, which a restart sweep rewrites);
 *   * its status is `launched_with_prompt` / `observing` (the non-final launch row, or the
 *     observer's own), OR it is the boot sweep's `needs_attention` with reason `orphaned_restart`.
 *
 * @param {Array<object>} rows
 * @param {{nowMs?:number, maxAgeMs?:number}} [options]
 * @returns {Array<object>} the rows to re-enter, in input order
 */
function selectLaneBriefReentryRows(rows, options = {}) {
  const nowMs = positiveInt(options.nowMs, Date.now());
  const maxAgeMs = positiveInt(options.maxAgeMs, LANE_BRIEF_ACK_LATE_WINDOW_MS);
  const selected = [];
  for (const row of (Array.isArray(rows) ? rows : [])) {
    if (!row || typeof row !== 'object') continue;
    const messageId = String(row.messageId || row.message_id || '');
    if (!messageId.startsWith(LANE_BRIEF_CLIENT_MESSAGE_ID_PREFIX)) continue;
    const createdAt = Number(row.createdAt || row.created_at || 0);
    if (!createdAt || createdAt > nowMs || nowMs - createdAt > maxAgeMs) continue;
    const status = String(row.status || '');
    if (status === 'launched_with_prompt' || status === 'observing') {
      selected.push(row);
      continue;
    }
    const result = row.result && typeof row.result === 'object' ? row.result : {};
    const reason = String(result.reason || row.lastError || row.last_error || '');
    if (status === 'needs_attention' && reason === 'orphaned_restart') selected.push(row);
  }
  return selected;
}

/** `lane-brief-<ticket>` → `<ticket>`. '' for anything else. */
function laneBriefTicketIdOf(messageId) {
  const id = String(messageId || '');
  return id.startsWith(LANE_BRIEF_CLIENT_MESSAGE_ID_PREFIX) ? id.slice(LANE_BRIEF_CLIENT_MESSAGE_ID_PREFIX.length) : '';
}

/**
 * The driver: re-enter `watchLaneBriefDelivery` for every selected row INSTEAD of leaving it
 * orphaned. All I/O is injected so the boot hook is one call and the behaviour is unit-testable:
 * `listRows()` (the submissions read), `readText(messageId)` (the stored brief text), and the watch.
 *
 * The FIRST LINE is recovered from the stored text — the same needle the watch uses — and a row whose text
 * is gone (pruned) is reported, not watched: with no needle the watch could only ever answer
 * "unconfirmed", which is a claim CTM cannot support.
 *
 * @param {{listRows:Function, readText?:Function, watchBriefDelivery:Function, recordDiagnostic?:Function,
 *   nowMs?:number, maxAgeMs?:number, timeoutMs?:number}} deps
 * @returns {Promise<Array<{messageId:string, ticketId:string, sessionId:string}>>} what was re-entered
 */
async function resumeLaneBriefWatches(deps = {}) {
  const listRows = typeof deps.listRows === 'function' ? deps.listRows : () => [];
  const readText = typeof deps.readText === 'function' ? deps.readText : () => '';
  const watch = typeof deps.watchBriefDelivery === 'function' ? deps.watchBriefDelivery : null;
  const report = typeof deps.recordDiagnostic === 'function' ? deps.recordDiagnostic : null;
  if (!watch) return [];
  const rows = selectLaneBriefReentryRows(listRows(), { nowMs: deps.nowMs, maxAgeMs: deps.maxAgeMs });
  const reentered = [];
  for (const row of rows) {
    const messageId = String(row.messageId || row.message_id || '');
    const sessionId = String(row.sessionId || row.session_id || '');
    const ticketId = laneBriefTicketIdOf(messageId);
    let text = '';
    try {
      text = String(readText(messageId) || '');
    } catch {
      text = ''; // expected: an unreadable stored text is handled by the same "no needle" path below
    }
    const firstLine = firstNonEmptyLine(text);
    if (!sessionId || !ticketId || !firstLine) {
      if (report) {
        try {
          report(sessionId, 'lane-brief-reentry-skipped', { messageId, reason: firstLine ? 'no_session' : 'no_stored_brief_text' });
        } catch { /* expected: a diagnostics sink must never fail the boot sweep */ }
      }
      continue;
    }
    const startedAt = Number(row.createdAt || row.created_at || 0) || 0;
    try {
      // Fire-and-forget: the watch resolves when the brief is delivered or the late window ends.
      // Its own transitions report their failures; this tail exists so a rejected watch is REPORTED and
      // never becomes an unhandled rejection at boot.
      Promise.resolve(watch({ sessionId, ticketId, firstLine, startedAt, timeoutMs: deps.timeoutMs }))
        .catch((error) => {
          if (!report) return;
          try {
            report(sessionId, 'lane-brief-reentry-watch-error', { messageId, error: errorText(error) });
          } catch { /* expected: a diagnostics sink must never fail the boot sweep */ }
        });
      reentered.push({ messageId, ticketId, sessionId });
    } catch {
      /* expected: a watch that throws synchronously costs this row its re-entry, never the boot */
    }
  }
  return reentered;
}

/**
 * PRODUCTION binding ("deps are injected"). Everything the watch needs is server scope, so
 * server/init/14.js hands it here; this factory only closes over it.
 *
 * `durability` is the process's ONE remote-submission durability reader
 * (server/init/06.js `S._remoteSubmissionDurability`), whose `loadEvidenceSources` already resolves
 * claude (`~/.claude/projects/<project>/<session-id>.jsonl`) and codex (`lib/session-file-resolver.js`)
 * through the off-main-thread read pool — the exact reader needed.
 *
 * @param {{durability:object|Function, storeStatus:Function, markLaneBrief:Function, eventRouter?:object|Function,
 *   recordDiagnostic?:Function, now?:Function, setTimer?:Function}} deps
 * @returns {{findDurableUserTurn:Function, watchBriefDelivery:Function}}
 */
function createLaneBriefDelivery(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : null;
  const dbFor = typeof deps.dbFor === 'function' ? deps.dbFor : () => null;
  const readDurability = typeof deps.durability === 'function' ? deps.durability : () => deps.durability;
  const readRouter = typeof deps.eventRouter === 'function' ? deps.eventRouter : () => deps.eventRouter;
  const storeStatus = typeof deps.storeStatus === 'function' ? deps.storeStatus : null;
  const recordDiagnostic = typeof deps.recordDiagnostic === 'function' ? deps.recordDiagnostic : null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : (fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
  };

  // The lane-state writer: the program store's OWN `programLaneUpdate` op (never raw SQL here), then the
  // lane + program rows read back so the EM wake can name the lane's slug and its EM. `getLane`/
  // `getProgram` are lib/program/store-read.js's readers over the same core handle the op writes.
  //
  // The LAUNCH STAMP (`launched_at`, `epoch`) is what scopes the launch-failure window to ONE launch
  // (lib/program/lane-launch-failure.js): a relaunch must not inherit the reports of the process it
  // replaced. It is written when the launch it belongs to is announced (`details.launchedAt`), and
  // INHERITED from the row for every later write about the same launch (delivered/unconfirmed), so the
  // stamp survives the transition it exists for. An identical `pending` row is not rewritten, so a
  // caller that already announced the launch (lib/program/lane-close.js#armRelaunchedLane) and the
  // watch that follows it write it once.
  const markLaneBrief = typeof deps.markLaneBrief === 'function' ? deps.markLaneBrief : async (ticketId, state, details = {}) => {
    const db = dbFor();
    const priorLane = (db && storeRead.getLane(db, ticketId)) || null;
    const prior = priorLane && priorLane.brief && typeof priorLane.brief === 'object' ? priorLane.brief : null;
    const launchedAt = details.launchedAt || (prior && prior.launched_at) || null;
    const epoch = details.epoch || (prior && prior.epoch) || null;
    const at = details.at || new Date(now()).toISOString();
    const alreadyStamped = state === 'pending' && prior && prior.state === 'pending'
      && String(prior.launched_at || '') === String(launchedAt || '')
      && String(prior.epoch || '') === String(epoch || '');
    if (store && !alreadyStamped) {
      await store('programLaneUpdate', {
        ticketId,
        briefJson: JSON.stringify({
          state,
          at,
          session_id: details.sessionId || null,
          ...(launchedAt ? { launched_at: String(launchedAt) } : {}),
          ...(epoch ? { epoch: String(epoch) } : {}),
        }),
      });
    }
    const lane = alreadyStamped ? priorLane : ((db && storeRead.getLane(db, ticketId)) || null);
    const program = (lane && db) ? storeRead.getProgram(db, lane.programId) : null;
    return { lane, program };
  };

  const findDurableUserTurn = async (sessionId, options = {}) => {
    const durability = readDurability();
    if (!durability || typeof durability.loadEvidenceSources !== 'function') return null;
    const evidence = await durability.loadEvidenceSources(sessionId);
    const indexed = (evidence && Array.isArray(evidence.indexedMessages)) ? evidence.indexedMessages : [];
    const tail = (evidence && Array.isArray(evidence.sourceTailMessages)) ? evidence.sourceTailMessages : [];
    return laneBriefTurnMatch([...indexed, ...tail], {
      mustContain: options.mustContain, minTimestampMs: options.minTimestampMs,
    });
  };

  const wakeEm = async (input = {}) => {
    const router = readRouter();
    if (!router || typeof router.enqueue !== 'function') return null;
    if (!input.programId || !input.emSessionId) return null;
    // The row kind: `lane.unreachable` -- "an instruction to a lane was lost and only its EM can resume
    // the lane" (lib/program/delivery-class.js, push) -- delivered through the router's ordinary LOCAL
    // path to the program's EM. Never `program.notice`: that is the out-of-band cross-machine kind, sent
    // only when its payload names `machineInstanceId` (lib/program/events.js deliverOutOfBand); without
    // one the row retried forever with `notice_no_machine` and the EM never woke.
    return router.enqueue({
      programId: String(input.programId),
      target: String(input.emSessionId),
      kind: 'lane.unreachable',
      payload: {
        ticket_id: input.ticketId ? String(input.ticketId) : null,
        slug: input.slug ? String(input.slug) : null,
        reason: LANE_BRIEF_UNCONFIRMED_REASON,
        event_ids: [],
        session_id: input.sessionId ? String(input.sessionId) : null,
        text: String(input.message || ''),
      },
    });
  };

  return {
    findDurableUserTurn,
    watchBriefDelivery: (input = {}) => watchLaneBriefDelivery(input, {
      findDurableUserTurn, storeStatus, markLaneBrief, wakeEm, now, setTimer, recordDiagnostic,
    }),
  };
}

// --- the production bundle --------------------------------------------------------------------------
//
// WHO READS IT. Two call sites, both in server/init, and both through the ONE factory below:
//   * server/init/14.js passes `watchBriefDelivery` into lib/api/programs' existing programs
//     `configure({...})` statement (one property on a line that already exists — that file's statement
//     count is load-bearing), which is how lib/program/lane-launch.js receives it at launch time;
//   * server/init/07.js's boot re-entry starts the same watch for a row a restart cut short.
// 07.js loads BEFORE 14.js, so a module-level singleton would make the bundle's existence depend on
// load order. Instead the bundle is created ONCE per server state object and CACHED ON `S`
// (`S._laneBriefDelivery`): whichever site runs first creates it, the other reuses it, and the module
// keeps no state of its own (so two `S` objects — a unit harness and the real server — never share one).
//
// `S` is read LAZILY or by reference exactly as lib/program/events-wiring.js reads it: the store is the
// owner mutation (`programStoreMutate`, the ONE program write surface), `dbFor('programs')` is the core
// handle the program tables live on, `_remoteSubmissionDurability` is the process's transcript reader
// (server/init/06.js), and `_programEvents` is the event router — assigned later on 14.js's configure()
// line, hence the thunk.

/**
 * The PRODUCTION bundle for one server state object, created once and cached on `S`.
 *
 * The caller's `deps` are used only at CREATION; a second caller gets the instance the first one built,
 * so both sites must pass the same production inputs (they do — see the two call sites above).
 *
 * @param {object} S the server state object
 * @param {{storeStatus?:Function, recordDiagnostic?:Function}} [deps]
 *   `storeStatus` is server/parts/13-remote-terminal.js#_storeRemoteSubmissionStatus — the ONE
 *   submission status writer (never raw SQL); `recordDiagnostic` is
 *   server/parts/01-ws-outbound.js#recordSessionDiagnostic.
 * @returns {{findDurableUserTurn:Function, watchBriefDelivery:Function}|null} null for no server state
 */
function laneBriefDeliveryFor(S, deps = {}) {
  if (!S || typeof S !== 'object') return null;
  if (S._laneBriefDelivery) return S._laneBriefDelivery;
  S._laneBriefDelivery = createLaneBriefDelivery({
    // The `if (...) return ...;` form — not a ternary — is the one
    // tests-integration/main-write-owner-migration.test.js accepts for an owner-mutation call site:
    // the call must read as `return`ed (the caller owns the promise), never as a `?` branch.
    store: (op, args) => {
      if (typeof S.dbModule.programStoreMutate === 'function') return S.dbModule.programStoreMutate(op, args);
      return S.dbModule.runDbOwnerMutationAction('programStoreMutate', [op, args]);
    },
    dbFor: () => (typeof S.dbModule.dbFor === 'function' ? S.dbModule.dbFor('programs') : S.dbModule.getDomainDb('core')),
    durability: () => S._remoteSubmissionDurability,
    storeStatus: deps.storeStatus,
    eventRouter: () => S._programEvents,
    recordDiagnostic: deps.recordDiagnostic,
  });
  return S._laneBriefDelivery;
}

module.exports = {
  LANE_BRIEF_ACK_TIMEOUT_MS,
  LANE_BRIEF_ACK_STEADY_POLL_MS,
  LANE_BRIEF_ACK_LATE_POLL_MS,
  LANE_BRIEF_ACK_LATE_WINDOW_MS,
  LANE_BRIEF_DELIVERED_STATUS,
  LANE_BRIEF_UNCONFIRMED_REASON,
  LANE_BRIEF_STATES,
  laneBriefPollOffsets,
  laneBriefTurnMatch,
  laneBriefUnconfirmedText,
  firstNonEmptyLine,
  laneBriefTicketIdOf,
  selectLaneBriefReentryRows,
  resumeLaneBriefWatches,
  watchLaneBriefDelivery,
  createLaneBriefDelivery,
  laneBriefDeliveryFor,
};
