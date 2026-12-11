'use strict';

// A lead hears that its delegated worker stopped through its next PostToolUse / UserPromptSubmit
// hook, and through its Stop hook
// too, which is answered synchronously by CTM with the drained notices plus, when the lead still
// owns a live worker and nothing pending will wake it, a nudge naming memda_worker_wait /
// memda_stop_worker. The queue lives here; the durable truth is the terminal receipt's
// `delivered_at_ms` in worker_sessions.runtime_json, so a CTM restart rebuilds the undelivered
// notices once per parent. Never types into the lead's terminal.

const fs = require('node:fs');
const path = require('node:path');
const mainDbCensus = require('../main-db-census');
const { nextStepFor } = require('../worker-failure-classify');
const { getDataDir } = require('../data-dir');
// The worker-watch hook and this queue share ONE delivered-mark, so a fact the watcher already woke the
// lead with is never repeated in the next hook's additionalContext.
const workerWatch = require('./worker-watch');
const { isDelivered } = workerWatch;
// A lead the
// worker-watch hook wakes is never nudged to wait -- the hook owns that wake.
// The LEAD-LEVEL probe alone is not enough on this path, because the ingress Stop
// route passes no wakeDeps (lib/api/ingress.js:996 hands over backgroundTasks/sessionCrons only), so
// leadHarnessType reads '' and every mode below it degrades to 'wait' -- the suppression was dead in
// production while a memda_worker_wait answered `woke_on:"hook_armed"` for the same worker. The
// per-worker `.armed` marker the watcher itself writes is the evidence that survives that call path,
// and `hookArmedForWorker` is the same decision the wait path composes
// (lib/api/sessions/parts/01-functions.js#hookArmedWait / #hookArmedWholeSet), never a second rule.
const { leadWakeMode, hookArmedForWorker } = require('./lead-wake');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TEXT = 400;

// The SEEN ledger and the
// reconcile. Both are purely additive to the queue above -- nothing here drains, re-delivers
// wakes, parks or types. "Delivered" is the fact CTM already keeps; "seen" is the one it never did,
// and the Stop reconcile is the level-triggered read that repairs a lead which ended its turn with a
// finished worker result it never looked at.
const WORKER_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const LEAD_SEEN_MAX_IDS = 32;
const UNREAD_MAX_LINES = 5;
// The LEAD-level reminder window (Alertmanager's `repeat_interval` model). The per-(worker,
// generation) `.reminded` marker alone bounded nothing for a manager lead: every newly finished
// worker re-fired the Stop reminder, so one busy lead collected thousands of forced notices (each
// naming a distinct worker) over a single day. This window anchors the reminder to the LEAD: after
// the reconcile lists a lead's unread results it stays silent for this long, so a lead that
// deliberately ends its turn gets ONE turn back per window, not one per finished worker. Items left
// unlisted are not lost -- they stay unreminded and are listed on the first Stop after the window
// (and are cleared earlier if the lead reads them).
const LEAD_REMIND_WINDOW_MS = 30 * 60 * 1000;
// The two read tools whose RESPONSE counts as the lead having looked -- a status/wait answer
// carries the worker's terminal fact, so naming the worker there is a reference even when the
// REQUEST did not. Any other tool's response is ignored (a Bash echo of the id is not a look).
const LEAD_SEEN_RESPONSE_TOOLS = new Set(['mcp__memda__memda_worker_status', 'mcp__memda__memda_worker_wait']);
// The activation epoch, so the first Stop after a deploy does not list every pre-existing
// terminal worker. Written once, read once per process; a CTM restart never moves it.
const LEAD_SEEN_EPOCH_FILE = '.lead-seen-epoch';

// The per-prompt lead-work cost notice. N is the MEASURED break-even in worker-class tool calls (the
// census's constant, never a tunable here), the count is per user prompt, and the notice is advice —
// it denies nothing. The two shared files are required by LITERAL relative specifiers, exactly like
// the classifier the hook wrapper loads, so the tools -> memda-oss export rewrites them.
const leadWorkConstants = require('@memda/shared/lead-work-constants.json');
const { WORK_CLASSES, WORKER_CLASSES } = require('@memda/shared/lead-work-class');
// The same PostToolUse
// classification that feeds the cost notice below also feeds the honest EM edit meter. `noteEmEdit`
// lives in lib/program/em-lane-work.js beside the delegations/landings counters the board already
// reads, so "the EM is editing files in its own session" has ONE meter on every path.
const { noteEmEditForToolCall } = require('../program/em-lane-work');
// N = breakEvenCalls.claude. Guarded at 1 so a malformed constant can never fire a
// notice on the first call of every prompt.
const BREAK_EVEN_CALLS = Math.max(1, Number(leadWorkConstants.breakEvenCalls && leadWorkConstants.breakEvenCalls.claude) || 5);
const WORKER_CALL_USD = Number(leadWorkConstants.workerCallUsd);
// The state is one entry per lead and is bounded like the tracker's own map: a long-lived CTM process
// must not accumulate one entry per session it has ever seen.
const LEAD_WORK_MAX_PARENTS = 512;

const _queues = new Map(); // parent ctm id -> [{ receipt_id, kind, worker_id, parent, text, at_ms }]

// Correction: the running dbModule, handed over once at boot by `rebuildFromDb` (server/parts/
// 57-pid-command.js passes S.dbModule during restore). `enqueueNotice` resolves a notice's title at
// ENQUEUE time; a LIVE receipt (`worker-observability#publishWorkerEvent` holds no dbModule) falls
// back to this one, so `drainNotices` never reads the DB on the request path.
let _bootDbModule = null;

// The live-worker index, maintained from the receipts CTM already publishes.
// Memory only -- the hook path touches no DB, and a CTM restart retires every live worker, so the
// index starts empty and needs no rebuild.
const _live = new Map(); // parent ctm id -> Map(worker id -> { generation, at_ms })

// The tool-epoch counter (the loop guard counts PostToolUse calls).
// A later change moved the nudge's own memory to `_nudgedSets` below, so this counter no longer re-arms a nudge.
const _epochs = new Map(); // parent ctm id -> { toolEpoch, nudgedAtEpoch }

// Parent ctm id -> Set of nudged live-set keys (see nudgeSetKey).
const _nudgedSets = new Map();

// Parent ctm id -> { promptId, workerCalls, fired: 0|1|2, delegated, classes: Set }.
// Least-recently-used first, so the eviction below drops the coldest lead.
const _leadWork = new Map();

// Insert/re-insert so iteration order is least-recently-used first, then evict until inside the bound.
function _touchLeadWork(parent, entry) {
  _leadWork.delete(parent);
  _leadWork.set(parent, entry);
  while (_leadWork.size > LEAD_WORK_MAX_PARENTS) {
    const oldest = _leadWork.keys().next().value;
    if (oldest === undefined) break;
    _leadWork.delete(oldest);
  }
  return entry;
}

/** The counted classes of a prompt, in the classifier's own precedence order (stable text). */
function _countedClasses(entry) {
  return WORK_CLASSES.filter((cls) => entry.classes.has(cls));
}

// The notice text (one line, <= 400 chars). The `lastCallUsd`/`ctxK` clauses of the earlier
// text are deliberately absent: they need the lead's newest `usage_calls` row, and no read-only
// accessor for it is on the deps this path has (the omission is allowed).
function leadWorkText(entry) {
  const usd = Number.isFinite(WORKER_CALL_USD) ? WORKER_CALL_USD : 0;
  const text = `Lead work: ${entry.workerCalls} worker-class calls (${_countedClasses(entry).join(',')}) in this prompt.`
    + ` A worker call costs ~$${usd}; each of yours re-reads your whole context.`
    + ' Per the lead contract, put the rest in a brief and call memda_delegate_implementation (or resume your worker).';
  return text.slice(0, MAX_TEXT);
}

/**
 * Count ONE tool call for a lead's current prompt and return the cost notice when it
 * crosses the break-even.
 *
 *   noteLeadWork(parentCtmSessionId, { promptId, workClass, delegatedThisPrompt })
 *     -> null | { kind: 'lead-work', text }
 *
 * State: Map<parent, { promptId, workerCalls, fired: 0|1|2, delegated, classes }>, reset on a NEW
 * promptId (an absent id never resets, so a harness that sends none cannot re-fire by losing
 * it). Only WORKER_CLASSES count ('lead-doc' is lead work). The notice fires at exactly
 * BREAK_EVEN_CALLS (fired 0->1) and at exactly 3 * BREAK_EVEN_CALLS (fired 1->2), never a third time
 * and never while the prompt delegated ('delegate', or the tracker's own fact).
 */
function noteLeadWork(parentCtmSessionId, { promptId = '', workClass = '', delegatedThisPrompt = false, programDeps = {} } = {}) {
  const parent = String(parentCtmSessionId || '');
  if (!parent) return null;
  const pid = promptId === undefined || promptId === null ? '' : String(promptId);
  let entry = _leadWork.get(parent);
  if (!entry || (pid && entry.promptId !== pid)) {
    entry = { promptId: pid, workerCalls: 0, fired: 0, delegated: false, classes: new Set() };
  }
  const cls = String(workClass || '');
  // An edit-class call by a PROGRAM EM session is counted on the em-lane-work meter
  // the board reads (`em_edits_today`). The cheap path is deliberate — `noteEmEditForToolCall`
  // consults the program role ONLY for `edit`, and it never throws, so the notice below is unchanged
  // for every caller (a TL, a plain lead, a CTM with no program tables).
  if (cls === 'edit') noteEmEditForToolCall(parent, cls, programDeps);
  if (delegatedThisPrompt === true || cls === 'delegate') entry.delegated = true;
  const counts = WORKER_CLASSES.has(cls);
  if (counts) {
    entry.workerCalls += 1;
    entry.classes.add(cls);
  }
  _touchLeadWork(parent, entry);
  if (!counts || entry.delegated || entry.fired >= 2) return null;
  if (entry.workerCalls !== BREAK_EVEN_CALLS && entry.workerCalls !== 3 * BREAK_EVEN_CALLS) return null;
  entry.fired += 1;
  return { kind: 'lead-work', text: leadWorkText(entry) };
}

// The read-only view the caller records as the census row: counts and classes only, never
// command text (none ever reaches this module — the class is the enum the wrapper computed).
function leadWorkSnapshot(parentCtmSessionId) {
  const parent = String(parentCtmSessionId || '');
  const entry = parent ? _leadWork.get(parent) : null;
  if (!entry) return { promptId: '', workerCalls: 0, fired: 0, delegated: false, classes: [] };
  return {
    promptId: entry.promptId, workerCalls: entry.workerCalls, fired: entry.fired,
    delegated: entry.delegated, classes: _countedClasses(entry),
  };
}

function _epochFor(parent) {
  let epoch = _epochs.get(parent);
  if (!epoch) { epoch = { toolEpoch: 0, nudgedAtEpoch: null }; _epochs.set(parent, epoch); }
  return epoch;
}

// A `started` receipt says this worker is live for its parent until a terminal receipt for the
// same or a newer generation arrives. No parent or no worker id -> nothing to index.
function markWorkerLive(receipt) {
  if (!receipt || receipt.kind !== 'started') return null;
  const parent = String(receipt.parent_ctm_session_id || '');
  const workerId = String(receipt.worker_id || '');
  if (!parent || !workerId) return null;
  const generation = Number(receipt.generation) || 1;
  const atMs = Number(receipt.at_ms) || Date.now();
  const map = _live.get(parent) || new Map();
  map.set(workerId, { generation, at_ms: atMs });
  _live.set(parent, map);
  return { worker_id: workerId, generation, at_ms: atMs };
}

// The terminal receipt retires the worker, but an OLDER generation's terminal must never erase a
// newer generation's `started`: the remove happens only while stored generation <= receipt
// generation.
function markWorkerGone(receipt) {
  const parent = String(receipt?.parent_ctm_session_id || '');
  const workerId = String(receipt?.worker_id || '');
  if (!parent || !workerId) return false;
  const map = _live.get(parent);
  if (!map) return false;
  const entry = map.get(workerId);
  if (entry && Number(entry.generation) > (Number(receipt.generation) || 1)) return false;
  map.delete(workerId);
  if (!map.size) _live.delete(parent);
  return true;
}

function liveWorkers(parentCtmSessionId) {
  const parent = String(parentCtmSessionId || '');
  const map = _live.get(parent);
  if (!map || !map.size) return [];
  return [...map.entries()]
    .map(([worker_id, entry]) => ({ worker_id, generation: entry.generation, at_ms: entry.at_ms }))
    .sort((a, b) => a.at_ms - b.at_ms);
}

function noteLeadToolUse(parentCtmSessionId) {
  const parent = String(parentCtmSessionId || '');
  if (!parent) return null;
  const epoch = _epochFor(parent);
  epoch.toolEpoch += 1;
  return epoch.toolEpoch;
}

// The nudge is remembered per (worker, generation) LIVE SET, not per tool
// epoch -- a lead that Stops twice while the SAME worker generation runs is nudged once, and a
// resumed worker (a new generation) is a new fact that nudges once more. The set is the sorted
// `worker_id\0generation` keys, so a worker joining or leaving re-arms exactly one nudge.
const NUDGED_KEY_SEP = '\u0000';
function nudgeSetKey(workers) {
  return workers.map((worker) => `${worker.worker_id}${NUDGED_KEY_SEP}${worker.generation}`).sort().join('|');
}

// The Stop nudge. Returns null when no worker is live, when a pending background task or
// session cron will wake the lead anyway, when the field is absent (Claude did not send it --
// unknown state fails open, never a nudge), when this worker generation was already nudged, or
// when the lead's own worker-watch hook will wake it (a nudge would race it).
// The notice speaks only for the workers whose wake is NOT armed. The nudge's claim is
// "nothing pending will wake you when it finishes", so it must not name a worker the watcher holds
// `.armed` for -- that lead would be told to call memda_worker_wait and then answered
// `woke_on:"hook_armed"` ("End your turn now"), two contradictory instructions, each costing a
// full-context model call. With every live worker armed there is
// nothing left to say and the nudge is suppressed; with some armed, the nudge names an unarmed one and
// counts those, so the sentence stays true. The per-worker generation set below is what re-arms the
// nudge when an UNARMED worker joins.
function stopNudge(parentCtmSessionId, { backgroundTasks = null, sessionCrons = null, wakeDeps = {} } = {}) {
  const parent = String(parentCtmSessionId || '');
  if (!parent) return null;
  const workers = liveWorkers(parent);
  if (!workers.length) return null;
  if (Array.isArray(backgroundTasks) && backgroundTasks.some((task) => task && task.status === 'running')) return null;
  if (Array.isArray(sessionCrons) && sessionCrons.length) return null;
  if (!Array.isArray(backgroundTasks)) return null;
  if (leadWakeMode(parent, wakeDeps) === 'hook') return null;
  const unarmed = workers.filter((worker) => !hookArmedForWorker(parent, worker.worker_id, wakeDeps));
  if (!unarmed.length) return null;
  const key = nudgeSetKey(unarmed);
  const nudged = _nudgedSets.get(parent) || new Set();
  if (nudged.has(key)) return null;
  nudged.add(key);
  _nudgedSets.set(parent, nudged);
  const firstId = unarmed[0].worker_id;
  const text = `Delegated worker ${firstId} is still working (${unarmed.length} live) and nothing pending will wake you when it finishes. Call memda_worker_wait to keep waiting, or memda_stop_worker if you no longer need it. If you are deliberately handing back to your user with the worker still running, say so and end your turn again.`;
  return { text, workers: unarmed.map((worker) => worker.worker_id) };
}

// The notice ends with the failure's next_step. The evidence carries it when the
// publisher stamped it; a receipt stored before that (or filtered by the evidence
// whitelist) still names the code/class/reason, so the SAME table derives the identical
// text -- never a second wording. With neither a failure code nor a class, there is no
// failure to advise on and the notice keeps its old pointer ending.
function _failureNextStep(ev) {
  const cls = ev.failure_class || '';
  const code = ev.terminal_code || ev.request_budget_code || '';
  if (!cls && !code) return '';
  if (typeof ev.next_step === 'string' && ev.next_step) return ev.next_step;
  return nextStepFor({ code, klass: cls, reason: ev.budget_reason ?? null });
}

// The notice names the worker by
// its TITLE and the first 8 characters of its id -- never the whole UUID -- so one line is readable in
// a terminal and on a phone:
//
//   Worker "fix pin test" (0000aaaa) finished — report ready.
//   Worker "wake failure forensics" (0000bbbb) exited without a report.
//   Worker "w-step" (w-step) failed: budget provider_request_budget 128/128. <next_step>
//
// The title is resolved ONCE, from the running truth, through a dbModule the caller injects: the
// worker's own CTM session title (the name the owner reads in the sidebar) with the lead's own lane
// prefix stripped, else the delegate's own `title`, else the brief's basename
// (`launch_json.originalBriefPath`, extension dropped), else nothing -- a receipt that names no title
// reads `Worker (0000aaaa) …` and still names the worker. The tail is unchanged (the failure's
// next_step, else the pointer sentence) and MAX_TEXT still caps the whole line.
const TITLE_MAX = 60;

/** The first 8 characters of a worker id, which is all a human reads. */
function _shortId(id) { return String(id || '').slice(0, 8); }

/** One line of title: whitespace collapsed, capped. '' means "no title to quote". */
function _cleanTitle(text) { return String(text == null ? '' : text).replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX); }

/** The budget reason in words, for a failure whose class/code says nothing more specific. */
function _budgetReasonWord(ev) {
  if (!ev || !ev.budget_reason) return '';
  return ev.budget_reason === 'ceiling' ? 'lease ceiling' : ev.budget_reason === 'no_progress' ? 'no progress' : String(ev.budget_reason).slice(0, 40);
}

/** The `used/limit` figures of a budget stop, or '' when the receipt carried none (both null). */
function _budgetFigures(ev) {
  if (!ev || ev.budget_used == null || ev.budget_limit == null) return '';
  const used = Number(ev.budget_used);
  const limit = Number(ev.budget_limit);
  return Number.isFinite(used) && Number.isFinite(limit) ? `${used}/${limit}` : '';
}

/**
 * Correction: the title of a CTM session row (the sidebar name), read through the injected
 * dbModule only -- never the raw session map (session-access lint). A row that is missing, titleless
 * or unreadable names no title; the caller's next source still runs.
 */
function _sessionTitleOf(dbModule, id) {
  if (!dbModule || typeof dbModule.getSessionTitleNew !== 'function' || !id) return '';
  try {
    const info = dbModule.getSessionTitleNew(String(id));
    return info && typeof info.title === 'string' ? info.title.trim() : '';
  } catch {
    /* REPORT: an unreadable session row names no title -- the brief/id fallback below still runs */
    return '';
  }
}

/**
 * The lead's own lane prefix. A lead session's title IS the lane slug (`lane-create.js` writes
 * `title = laneSlug`), and a title that itself carries the "<lane>: <piece>" form contributes the part
 * before the colon. '' means "no lane to strip".
 */
function _lanePrefixOf(leadTitle) {
  const text = String(leadTitle || '').trim();
  if (!text) return '';
  const at = text.indexOf(': ');
  return at > 0 ? text.slice(0, at).trim() : text;
}

/**
 * Correction: drop a leading "<lane>: " from a worker's sidebar title ONLY when it repeats the
 * LEAD's own lane prefix. Another lane's prefix is part of the name the owner reads, so it stays.
 */
function stripLanePrefix(title, leadTitle) {
  const text = String(title || '').trim();
  const at = text.indexOf(': ');
  if (at <= 0) return text;
  const prefix = text.slice(0, at).trim();
  const lane = _lanePrefixOf(leadTitle);
  return lane && prefix === lane ? text.slice(at + 2).trim() : text;
}

/**
 * Correction: the worker's display title, resolved from the running truth when a dbModule is
 * injected. Order: (a) the worker's CTM session title (the sidebar name), lane prefix stripped;
 * (b) the delegate's own `title` / the brief's basename (`launch_json.originalBriefPath`, extension
 * dropped), on the receipt first and then on the worker's own row; (c) '' -- the line names the id.
 */
function resolveWorkerTitle(source, { dbModule = null } = {}) {
  const workerId = String((source && (source.worker_id || source.ctm_session_id)) || '');
  const parentId = String((source && (source.parent_ctm_session_id || source.parent)) || '');
  const sessionTitle = _sessionTitleOf(dbModule, workerId);
  if (sessionTitle) {
    const named = _cleanTitle(stripLanePrefix(sessionTitle, _sessionTitleOf(dbModule, parentId)));
    if (named) return named;
  }
  const named = _cleanTitle(workerTitleOf(source));
  if (named) return named;
  if (dbModule && typeof dbModule.getWorkerSession === 'function' && workerId) {
    try {
      const row = dbModule.getWorkerSession(workerId);
      return row ? _cleanTitle(workerTitleOf(row)) : '';
    } catch {
      /* REPORT: an unreadable worker row names no title -- the line still carries its 8-char id */
      return '';
    }
  }
  return '';
}

/** The delegate fields a launch recipe may carry a title under, most specific first. */
function _titleFromLaunch(launch) {
  if (!launch || typeof launch !== 'object') return '';
  if (typeof launch.title === 'string' && launch.title.trim()) return launch.title.trim();
  const card = launch.task;
  if (card && typeof card === 'object' && typeof card.title === 'string' && card.title.trim()) return card.title.trim();
  const brief = typeof launch.originalBriefPath === 'string' ? launch.originalBriefPath
    : typeof launch.renderedBriefPath === 'string' ? launch.renderedBriefPath
      : typeof launch.briefPath === 'string' ? launch.briefPath : '';
  return brief ? path.basename(brief).replace(/\.[^.]+$/, '') : '';
}

/**
 * The worker's display title, for a notice receipt OR a worker_sessions row (both carry
 * `launch_json`). Never throws, never invents: '' means "no title to quote".
 */
function workerTitleOf(source) {
  if (!source || typeof source !== 'object') return '';
  if (typeof source.title === 'string' && source.title.trim()) return _cleanTitle(source.title);
  let launch = source.launch_json || source.launchJson || null;
  if (typeof launch === 'string') {
    try { launch = JSON.parse(launch); } catch { launch = null; /* expected: a corrupt launch_json names no title */ }
  }
  return _cleanTitle(_titleFromLaunch(launch));
}

/** The same fact in the batch's terse form (`report ready` / `exited without a report` / `failed: …`). */
function noticeLineState(ev) {
  const status = String((ev && ev.status) || 'terminal');
  if (status === 'report_ready') return 'report ready';
  if (status === 'exited') return 'exited without a report';
  const cls = String((ev && ev.failure_class) || '');
  const code = String((ev && (ev.terminal_code || ev.request_budget_code)) || '');
  // Correction: a budget stop keeps its figures -- `budget provider_request_budget 128/128` -- so
  // the lead reads how much of the allowance went, not just that it ended.
  const reason = [[cls, code].filter(Boolean).join(' '), _budgetFigures(ev)].filter(Boolean).join(' ')
    || _budgetReasonWord(ev);
  if (status === 'failed') return `failed: ${reason || 'unknown reason'}`;
  return `${status}${reason ? `: ${reason}` : ''}`;
}

/** The one status phrase every channel reads for a terminal fact, in a sentence. */
function noticeState(ev) {
  const status = String((ev && ev.status) || 'terminal');
  return status === 'report_ready' ? 'finished — report ready' : noticeLineState(ev);
}

/**
 * One readable line for one terminal fact. `deps.title` is the title `resolveWorkerTitle` already
 * resolved at enqueue time; when the caller passes none, the title is resolved here from the same
 * sources (a direct call from a test or a hook still names the worker).
 */
function noticeText(receipt, deps = {}) {
  const ev = (receipt && receipt.evidence) || {};
  const title = deps.title === undefined ? resolveWorkerTitle(receipt, deps) : String(deps.title || '');
  // Correction: the sentence always carries its full stop before the tail, whatever the status --
  // `… failed: budget provider_request_budget 128/128. <next_step>`, `… finished — report ready. Read …`.
  const nextStep = _failureNextStep(ev);
  const tail = nextStep
    ? `. ${nextStep}`
    : `${ev.budget_reason ? `, ${ev.budget_reason === 'ceiling' ? 'lease ceiling reached while progressing (resume is accepted while headroom remains)' : 'no progress since last renewal'}` : ''}. Read memda_worker_status or memda_worker_wait for details.`;
  const head = `Worker ${title ? `"${title}" ` : ''}(${_shortId(receipt?.worker_id || receipt?.ctm_session_id)}) ${noticeState(ev)}`;
  return (head + tail).slice(0, MAX_TEXT);
}

// Codex leads have no Claude hooks; they are covered by memda_worker_wait and the terminal sentinel alone.
function enqueueNotice(receipt, deps = {}) {
  const parent = String(receipt?.parent_ctm_session_id || '');
  if (!parent || receipt.kind !== 'terminal' || !receipt.receipt_id) return null;
  markWorkerGone(receipt);
  // Correction: the title is resolved HERE, once -- a caller may inject `dbModule` explicitly, and
  // a live receipt (enqueued by `worker-observability#publishWorkerEvent`, which holds no dbModule of
  // its own) falls back to the one this module was handed at boot. The batcher only ever reads
  // `notice.title`, and `drainNotices` stays DB-free: no read on the request path, ever.
  const title = resolveWorkerTitle(receipt, { dbModule: deps.dbModule === undefined ? _bootDbModule : deps.dbModule });
  const evidence = receipt.evidence && typeof receipt.evidence === 'object' ? receipt.evidence : {};
  // The entry carries the STRUCTURED fact (status, worker id, title) beside the rendered line,
  // so the batcher summarises a multi-notice batch without re-parsing text.
  const notice = {
    receipt_id: receipt.receipt_id,
    kind: 'terminal',
    worker_id: String(receipt.worker_id || ''),
    generation: Number(receipt.generation) || 1,
    status: String(evidence.status || 'terminal'),
    // The batch's terse per-line state is baked in beside the sentence, so the batcher never
    // re-parses the rendered `text` to recover the failure class/reason.
    line_state: noticeLineState(evidence),
    title,
    // The evidence rides on the entry too, so a later drain can still re-render the LINE without a
    // db read (the batch prints `title`/`line_state` only). Memory-only, never serialized: the durable
    // truth stays the row's event_receipts.
    evidence,
    parent,
    text: noticeText(receipt, { title }),
    at_ms: Number(receipt.at_ms) || Date.now(),
  };
  const queue = _queues.get(parent) || [];
  if (!queue.some((n) => n.receipt_id === notice.receipt_id)) queue.push(notice);
  _queues.set(parent, queue);
  return notice;
}

// Queue one REFUSED attention
// fact for its lead. Same queue, same drain, same backstop as a terminal notice; the entry is told
// apart by kind:'attention'. Deduped by receipt_id exactly like enqueueNotice. It deliberately
// does NOT call markWorkerGone: an attention fact says nothing about the worker being terminal.
function enqueueAttention({ parent, worker_id, generation, kind, text, at_ms = Date.now() } = {}) {
  const parentId = String(parent || '');
  const workerId = String(worker_id || '');
  if (!parentId || !workerId || !kind || !text) return null;
  const notice = {
    receipt_id: `attention:${workerId}:${Number(generation) || 1}:${kind}`,
    kind: 'attention',
    attention_kind: kind,
    worker_id: workerId,
    generation: Number(generation) || 1,
    parent: parentId,
    text: String(text).slice(0, MAX_TEXT),
    at_ms: Number(at_ms) || Date.now(),
  };
  const queue = _queues.get(parentId) || [];
  if (!queue.some((n) => n.receipt_id === notice.receipt_id)) queue.push(notice);
  _queues.set(parentId, queue);
  return notice;
}

// Once at CTM boot, outside any request zone: re-queue every undelivered terminal receipt from the last 24 h.
function rebuildFromDb({ now = Date.now(), dbModule = null } = {}) {
  // Correction: this is the one hand-off of the running dbModule at boot
  // (server/parts/57-pid-command.js passes S.dbModule during restore). Keeping it lets a LIVE receipt
  // be named without ever touching the DB on the request path -- see enqueueNotice.
  if (dbModule) _bootDbModule = dbModule;
  if (!dbModule || typeof dbModule.listTerminalWorkerSessionsSince !== 'function') return 0;
  let rows = [];
  try { rows = dbModule.listTerminalWorkerSessionsSince(new Date(now - DAY_MS).toISOString()) || []; } catch { return 0; /* expected: unreadable rows rebuild nothing */ }
  let queued = 0;
  for (const row of rows) {
    let runtime = {};
    try { runtime = row.runtime_json ? JSON.parse(row.runtime_json) : {}; } catch { continue; /* expected: corrupt runtime has no receipts */ }
    const gen = Number(row.generation || 1);
    const receipt = (Array.isArray(runtime.event_receipts) ? runtime.event_receipts : [])
      .find((r) => r && r.kind === 'terminal' && Number(r.generation) === gen && !r.delivered_at_ms);
    // The row's `launch_json` rides along, so a rebuilt notice keeps the title the live receipt
    // never carried (`worker-observability` mints receipts without one), and the boot-time dbModule
    // names the worker from its own CTM session row.
    if (receipt && enqueueNotice({
      ...receipt,
      launch_json: receipt.launch_json || row.launch_json,
      parent_ctm_session_id: receipt.parent_ctm_session_id || row.parent_ctm_session_id,
    }, { dbModule })) queued += 1;
  }
  return queued;
}

// The lead having been told is the worker's acknowledgement (report_ready -> consumed,
// failed/exited -> acknowledged); both stamps are idempotent and re-arm the retirement timer.
function _stampTold(row, workerId, delegateWorker) {
  try {
    const dw = delegateWorker; // injected by ingress (a direct require would close a delegate-worker cycle)
    if (!dw) return;
    if (row.terminal_status === 'report_ready') dw.markConsumed(workerId);
    else dw.markAcknowledged(workerId);
  } catch { /* expected: the told-stamp is best-effort; the status read or the retainMs fallback still hides the worker */ }
}

function markDelivered(notice, now, dbModule, delegateWorker) {
  if (notice && notice.kind === 'attention') return; // No _stampTold, no event_receipts write.
  try {
    const row = dbModule.getWorkerSession(notice.worker_id);
    if (!row) return;
    _stampTold(row, notice.worker_id, delegateWorker);
    const runtime = row.runtime_json ? JSON.parse(row.runtime_json) : {};
    const receipts = Array.isArray(runtime.event_receipts) ? runtime.event_receipts : [];
    let changed = false;
    const next = receipts.map((r) => {
      if (r && r.receipt_id === notice.receipt_id && !r.delivered_at_ms) { changed = true; return { ...r, delivered_at_ms: now }; }
      return r;
    });
    if (changed) dbModule.updateWorkerSession(notice.worker_id, { runtime_json: JSON.stringify({ ...runtime, event_receipts: next }) });
  } catch { /* expected: delivery marking is best-effort; a restart may re-offer this notice once */ }
}

// The READ-ONLY view the terminal
// backstop sweeps. It answers "which leads are holding an undelivered terminal fact that is at least
// `olderThanMs` old?" -- the level-triggered STATE, never the edge. PURE: it drains nothing, so a
// lead the sweep then skips (parked, no session, busy turn) keeps its notices for the next tick, and
// a CTM restart (rebuildFromDb) converges on exactly the same answer. The `at_ms <= now - olderThanMs`
// floor is what lets the live watcher win the race (30 s = 6 of its own 5 s polls); `DAY_MS` is
// the same horizon drainNotices uses, so both readers agree on what is still worth delivering.
function pendingParents({ now = Date.now(), olderThanMs = 0 } = {}) {
  const at = Number(now) || Date.now();
  const floor = Number(olderThanMs) || 0;
  const parents = [];
  for (const [parent, queue] of _queues) {
    if (!Array.isArray(queue) || !queue.length) continue;
    const pending = queue.some((n) => n && at - Number(n.at_ms) <= DAY_MS && Number(n.at_ms) <= at - floor);
    if (pending) parents.push(parent);
  }
  return parents;
}

// The hook path touches no DB: notices come from memory. The drain takes them off the queue (a
// concurrent hook never offers them twice) and hands back two settlers, exactly one of which the
// caller runs once the response's fate is known: commit() when the response was handed to the
// socket -- the delivered mark is then a deferred write outside the request zone -- or abandon()
// when it never finished, which puts the notices back in memory for the next drain.
const _NO_NOTICES = Object.freeze({ notices: Object.freeze([]), commit() {}, abandon() {} });
function drainNotices(parentCtmSessionId, { now = Date.now(), dbModule = null, delegateWorker = null, stateDir = null } = {}) {
  const parent = String(parentCtmSessionId || '');
  const queue = _queues.get(parent);
  if (!queue || !queue.length) return _NO_NOTICES;
  _queues.delete(parent);
  // The worker-watch hook may already have woken the lead for this worker's terminal fact;
  // the delivered marker it wrote is the shared truth, so skip a receipt it already carried.
  const watchStateDir = stateDir || getDataDir();
  const fresh = queue
    .filter((n) => now - n.at_ms <= DAY_MS)
    .filter((n) => !(n.worker_id && isDelivered(parent, n.worker_id, n.generation, watchStateDir)));
  if (!fresh.length) return _NO_NOTICES;
  let settled = false;
  return {
    notices: fresh,
    commit() {
      if (settled) return;
      settled = true;
      if (dbModule) mainDbCensus.runOutsideRequestZone(() => setImmediate(() => { for (const n of fresh) markDelivered(n, now, dbModule, delegateWorker); }));
    },
    abandon() {
      if (settled) return;
      settled = true;
      const later = _queues.get(parent) || [];
      _queues.set(parent, [...fresh, ...later.filter((n) => !fresh.some((f) => f.receipt_id === n.receipt_id))]);
    },
  };
}

function _resetForTest() {
  _queues.clear(); _live.clear(); _epochs.clear(); _nudgedSets.clear(); _leadWork.clear();
  _leadSeenEpochCache = null;
  _bootDbModule = null;
}

// ───────────────
//
// Two readers: the SEEN ledger (from the lead's own tool call) and the Stop reconcile. Both read the
// worker_sessions rows and the delivered markers only; no in-memory notice state is consulted, so a
// CTM restart converges on the same answer.

// Read once per process. `null` means "not read yet"; a finite number is the epoch.
let _leadSeenEpochCache = null;

/** The parsed runtime_json of a worker row, or {} -- never a throw, never a non-object. */
function _runtimeOf(row) {
  try {
    const parsed = row && row.runtime_json ? JSON.parse(row.runtime_json) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    /* expected: a corrupt runtime_json carries no ledger -- the row's own columns still answer */
    return {};
  }
}

/** The distinct lowercase-hex UUIDs in one text, first-appearance order, capped at LEAD_SEEN_MAX_IDS. */
function _uuidsInText(text) {
  const found = [];
  if (!text) return found;
  const re = new RegExp(WORKER_ID_RE.source, 'g');
  let match;
  while ((match = re.exec(text)) !== null) {
    if (!found.includes(match[0])) found.push(match[0]);
    if (found.length >= LEAD_SEEN_MAX_IDS) break;
  }
  return found;
}

/** The current generation of a row, exactly as every other reader spells it. */
function _generationOf(row) {
  return Number(row && row.generation) || 1;
}

/**
 * The activation epoch, `<stateDir>/worker-watch/.lead-seen-epoch`. Read once per process and
 * cached; written as `String(now)` on the first boot that finds it absent. A restart never moves it.
 */
function _leadSeenEpoch(stateDir, now) {
  if (Number.isFinite(_leadSeenEpochCache)) return _leadSeenEpochCache;
  const file = path.join(workerWatch.watchRootFor(stateDir), LEAD_SEEN_EPOCH_FILE);
  let stored = NaN;
  try {
    stored = Number(fs.readFileSync(file, 'utf8').trim());
  } catch {
    /* expected: the epoch file is created by the first boot that runs this code */
  }
  if (!Number.isFinite(stored) || stored <= 0) {
    stored = Number(now) || Date.now();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, String(stored));
    } catch {
      /* expected: an unwritable epoch file only means the next boot re-stamps it -- never a broken Stop */
    }
  }
  _leadSeenEpochCache = stored;
  return stored;
}

/** The brief's basename (`launch_json.originalBriefPath`), or '' when the row names none. */
function _briefNameOf(row) {
  try {
    const launch = row && row.launch_json ? JSON.parse(row.launch_json) : null;
    const brief = launch && typeof launch.originalBriefPath === 'string' ? launch.originalBriefPath : '';
    return brief ? path.basename(brief) : '';
  } catch {
    /* expected: a corrupt launch_json names no brief -- the line still carries the worker and status */
    return '';
  }
}

/** The second half: a terminal receipt for THIS generation carrying a delivered stamp. */
function _receiptDelivered(runtime, generation) {
  const receipts = Array.isArray(runtime.event_receipts) ? runtime.event_receipts : [];
  return receipts.some((r) => r && r.kind === 'terminal'
    && Number(r.generation) === generation && Number(r.delivered_at_ms) > 0);
}

/** `HH:MMZ` in UTC. */
function _hhmmZ(ms) {
  const date = new Date(ms);
  return `${String(date.getUTCHours()).padStart(2, '0')}:${String(date.getUTCMinutes()).padStart(2, '0')}`;
}

/**
 * Record that a lead's tool call referred to its own delegated workers.
 *
 *   noteLeadReferences(lead, input, { response, toolName, dbModule, now, stateDir }) -> string[] (newly seen)
 *
 * `input` is JSON-stringified and scanned for worker UUIDs; `response` is scanned too, but only for
 * `mcp__memda__memda_worker_status` / `mcp__memda__memda_worker_wait`, where the terminal fact
 * arrives in the ANSWER rather than the request. A UUID counts only for a row that is the lead's own
 * worker AND whose current generation is terminal (`terminal_at` set) -- so the resume call itself,
 * made while the generation was still live, marks nothing. The write is MONOTONIC: a lower
 * generation never lowers a stored higher one, and every other runtime_json key is kept.
 *
 * Fix: the AUTHORITATIVE record is the
 * file marker `<stateDir>/worker-watch/<lead>/<worker>.seen` (written first, sync, atomic -- see
 * worker-watch.js#markSeen); the `runtime_json.lead_seen` write is the best-effort secondary and can
 * throw SQLITE_WRITE_LOCK_BUSY during a burst without losing the look. `stateDir` defaults to
 * `getDataDir()`, exactly as `unreadResults` does.
 *
 * Never throws; at most LEAD_SEEN_MAX_IDS distinct ids are examined per call.
 */
/**
 * The retention module the lead_seen write re-arms through, resolved LAZILY.
 *
 * It is read off the delegate-worker STATE object (`./delegate-worker/state`, a leaf with no
 * requires of its own), NOT off the `./delegate-worker` entry: worker-observability already requires
 * this file, so a require of the entry here would close the cycle worker-observability ->
 * worker-notices -> delegate-worker -> init/01 -> worker-observability (dependency-lint's cycle
 * ceiling is 0). The state object is the same singleton init/01 publishes the module's exports onto,
 * so this reads the finished `rearmRetention` however the process was entered; before the entry has
 * loaded at all the read is undefined and nothing is re-armed. A caller that already holds the
 * module injects it and this fallback never runs.
 */
function _retentionReamer() {
  try {
    const state = require('./delegate-worker/state');
    const exported = state && state.__module && state.__module.exports;
    return exported && typeof exported.rearmRetention === 'function' ? exported : null;
  } catch { return null; /* expected: retention bookkeeping is optional; the lead_seen write above is the durable fact */ }
}

function noteLeadReferences(lead, input, { response, toolName, dbModule, now, delegateWorker, stateDir = null } = {}) {
  const marked = [];
  try {
    const parent = String(lead || '');
    const db = dbModule;
    if (!parent || !db || typeof db.getWorkerSession !== 'function'
      || typeof db.updateWorkerSession !== 'function') return marked;
    const at = Number(now) || Date.now();
    const dir = stateDir || getDataDir();
    let text = '';
    try {
      text = input === null || input === undefined ? '' : String(JSON.stringify(input) || '');
    } catch {
      /* expected: a cyclic/oversized input carries no id the scanner can read -- the response may */
    }
    if (LEAD_SEEN_RESPONSE_TOOLS.has(String(toolName || ''))) {
      try {
        text += ` ${response === null || response === undefined ? '' : String(JSON.stringify(response) || '')}`;
      } catch {
        /* expected: an unserializable tool_response adds no id; the input's own ids still count */
      }
    }
    // The scanned ids, exactly as the loop below reads them. The narrow OWNERSHIP probe runs ONCE for
    // the whole batch: a lead's tool input can carry up to 32 UUID-shaped strings, and reading a full
    // ≈19 KB row for each one just to prove it is not this lead's finished worker was the hot read.
    // `getWorkerOwnership` returns only this lead's TERMINAL rows among the ids, so the full row is
    // read for a referenced worker alone. A stub dbModule without the method (test harnesses, older
    // wiring) keeps today's per-id loop verbatim; a probe that THROWS falls back to it too, and says
    // so (never swallowed).
    const ids = _uuidsInText(text);
    let ownedIds = null;
    if (typeof db.getWorkerOwnership === 'function') {
      try {
        const owned = db.getWorkerOwnership(ids, parent);
        ownedIds = new Set((Array.isArray(owned) ? owned : []).map((r) => String((r && r.ctm_session_id) || '')));
      } catch (error) {
        ownedIds = null;
        console.warn('[worker-notices] getWorkerOwnership failed; falling back to per-id reads:', (error && error.message) || error);
      }
    }
    for (const id of ids) {
      if (ownedIds && !ownedIds.has(id)) continue; // the narrow probe already proved non-ownership
      let row = null;
      try { row = db.getWorkerSession(id); } catch { row = null; /* expected: an unreadable row proves no ownership */ }
      if (!row || String(row.parent_ctm_session_id || '') !== parent) continue;
      if (!row.terminal_at) continue; // A live generation is not a finished result
      const generation = _generationOf(row);
      const runtime = _runtimeOf(row);
      const seenGeneration = Number(runtime.lead_seen && runtime.lead_seen.generation) || 0;
      if (seenGeneration >= generation) continue; // monotonic: never lower a newer mark
      // Fix: the AUTHORITATIVE seen fact is
      // the file marker, written FIRST (sync, atomic) because the row write below is fail-fast under
      // the main-thread SQLite write lock and used to be lost in a burst (SQLITE_WRITE_LOCK_BUSY).
      // The marker's own monotonicity makes a repeat idempotent; the row write still runs every time.
      const recorded = workerWatch.markSeen(dir, parent, id, generation, at);
      let dbWrote = false;
      try {
        db.updateWorkerSession(id, { runtime_json: JSON.stringify({ ...runtime, lead_seen: { generation, at_ms: at } }) });
        dbWrote = true;
        // The lead_seen write is
        // a hide-rule input, so the one re-arm entry runs straight after it. Caller-injected when
        // available; else read off the delegate-worker state object (never `require('./delegate-worker')`
        // here -- that closes the worker-observability -> worker-notices -> delegate-worker cycle).
        // Absent in a partial harness, where the write above is still the durable fact.
        const retention = delegateWorker || _retentionReamer();
        try { if (retention && typeof retention.rearmRetention === 'function') retention.rearmRetention(id); }
        catch { /* expected: retention bookkeeping only; the marker and the lead_seen write above are the durable facts */ }
      } catch {
        /* expected: the row write is best-effort now -- the .seen marker above already recorded the look, so a lock-busy row still hides this worker */
      }
      if (recorded || dbWrote) marked.push(id);
    }
  } catch (error) {
    // REPORT: the seen ledger is an optimisation over the Stop reconcile; a fault in it must never
    // fail the lead's tool call (the hook answers that call).
    console.error('[worker-notices] lead reference scan failed:', (error && error.message) || error);
  }
  return marked;
}

/**
 * The ONE hook-path entry point
 * for the seen ledger, called on every non-subagent lead PostToolUse — edits included, so the caller's
 * call site sits before its EDIT_TOOLS early return.
 *
 *   noteLeadReferencesFromHook(lead, payload, { toolName, dbModule, now, stateDir }) -> string[]
 *
 * The wrapper keeps the provider's raw hook JSON on `payload.payload` (minus the two large free-text
 * fields), which is why the ids are read from there rather than from a wrapper-side `worker_refs`
 * field: CTM already has the raw JSON, and widening the wrapper's contract would need an agent-bundle
 * refresh on every box. The parse is the same one `rawToolInputOf` does in
 * lib/api/ingress.js, except that `tool_response` is read too — `memda_worker_wait` /
 * `memda_worker_status` answer with the worker's terminal fact, so a lead that got one of those back
 * HAS looked at the result even when its request named no id. Keeping the parse HERE is what holds the
 * ingress call site to one line. Never throws; an unparsable payload simply marks nothing.
 */
function noteLeadReferencesFromHook(lead, payload, { toolName, dbModule, now, delegateWorker, stateDir = null } = {}) {
  let input = null;
  let response = null;
  try {
    const raw = payload && typeof payload.payload === 'string' ? payload.payload : '';
    if (raw) {
      const parsed = JSON.parse(raw);
      const rawInput = parsed && parsed.tool_input;
      input = rawInput && typeof rawInput === 'object' ? rawInput : null;
      response = parsed && parsed.tool_response !== undefined ? parsed.tool_response : null;
    }
  } catch {
    /* expected: an unparsable raw payload carries no tool_input/tool_response -- nothing to scan */
    return [];
  }
  return noteLeadReferences(lead, input, { response, toolName, dbModule, now, delegateWorker, stateDir });
}

/**
 * The lead's delivered-but-unseen terminal results, computed from rows and markers alone.
 *
 *   unreadResults(lead, { dbModule, stateDir, now, excludeWorkerIds }) ->
 *     { items, text, commit }
 *
 * A row belongs to the answer iff (a) it is the lead's and not hidden, (b) it is terminal at
 * generation g, (c) it went terminal at or after the activation epoch and within 24 h, (d) that
 * generation was DELIVERED (the `.delivered` marker, or a terminal receipt with `delivered_at_ms`),
 * (e) it was never SEEN at g, (f) it was never REMINDED at g, (g) this same Stop is not already
 * carrying its notice, and (h) this LEAD was not reminded within LEAD_REMIND_WINDOW_MS -- the
 * lead-level window that bounds the forced-turn loop for a manager lead delegating many workers.
 * Oldest terminal first; `text` is the notice (null when nothing is listed) and `commit()` writes
 * `stop_reminded` for every listed (worker, generation) AND anchors the lead-level window, after the
 * response finished -- so a (w, g) is never reminded twice and a lead gets one forced turn per
 * window, which is what bounds the continuation loop without relying on `stop_hook_active`.
 */
function unreadResults(lead, { dbModule, stateDir = null, now, excludeWorkerIds = [] } = {}) {
  const nothing = { items: [], text: null, commit() {} };
  const parent = String(lead || '');
  const db = dbModule;
  if (!parent || !db || typeof db.listWorkerSessionsByParent !== 'function') return nothing;
  const at = Number(now) || Date.now();
  const dir = stateDir || getDataDir();
  // (h) the lead-level window: if this LEAD was reminded within LEAD_REMIND_WINDOW_MS, stay silent --
  // and mark NOTHING. The items stay unreminded, so the first Stop after the window lists them (they
  // are cleared earlier if the lead reads them). This is what bounds a manager lead's forced turns:
  // the per-(worker, generation) marker (f) alone fired once per finished worker, forever. Checked
  // BEFORE the row read: a manager lead owns thousands of worker rows with large JSON blobs, and the
  // answer inside the window is "nothing" whatever they hold.
  if (at - workerWatch.leadRemindedAt(dir, parent) < LEAD_REMIND_WINDOW_MS) return nothing;
  let rows = [];
  try { rows = db.listWorkerSessionsByParent(parent) || []; } catch { return nothing; /* expected: an unreadable set has nothing to remind about */ }
  const epoch = _leadSeenEpoch(dir, at);
  const excluded = new Set((Array.isArray(excludeWorkerIds) ? excludeWorkerIds : []).map((id) => String(id || '')));
  const items = [];
  for (const row of rows) {
    if (!row) continue;
    const workerId = String(row.ctm_session_id || '');
    if (!workerId || row.hidden_at) continue; // (a)
    if (!row.terminal_at) continue; // (b)
    const terminalMs = Date.parse(row.terminal_at);
    if (!Number.isFinite(terminalMs)) continue;
    if (terminalMs < epoch || at - terminalMs > DAY_MS) continue; // (c)
    const generation = _generationOf(row);
    const runtime = _runtimeOf(row);
    if (!isDelivered(parent, workerId, generation, dir) && !_receiptDelivered(runtime, generation)) continue; // (d)
    // (e)/(f): the row's own stamp OR the file marker. The marker is the
    // authoritative fact now (a row write can be lost to SQLITE_WRITE_LOCK_BUSY), and a row written by
    // older code (stamp only, no marker) keeps working unchanged.
    if ((Number(runtime.lead_seen && runtime.lead_seen.generation) || 0) >= generation
      || workerWatch.seenCovers(dir, parent, workerId, generation)) continue; // (e)
    if ((Number(runtime.stop_reminded && runtime.stop_reminded.generation) || 0) >= generation
      || workerWatch.remindedCovers(dir, parent, workerId, generation)) continue; // (f)
    if (excluded.has(workerId)) continue; // (g)
    items.push({
      worker_id: workerId,
      generation,
      terminal_status: String(row.terminal_status || ''),
      terminal_at: terminalMs,
      brief: _briefNameOf(row),
      report_path: String(row.report_path || ''),
    });
  }
  if (!items.length) return nothing;
  items.sort((a, b) => a.terminal_at - b.terminal_at); // Oldest first
  const shown = items.slice(0, UNREAD_MAX_LINES);
  const lines = shown.map((item) => `- ${item.worker_id.slice(0, 8)} (${item.brief}) ${item.terminal_status}`
    + ` at ${_hhmmZ(item.terminal_at)}Z — report ${item.report_path}`);
  if (items.length > shown.length) lines.push(`+${items.length - shown.length} more`);
  const text = [
    '[CTM] These delegated workers finished and you have not looked at their results since:',
    ...lines,
    'Review them before you end your turn. If you are leaving them on purpose, end your turn: CTM will not repeat this reminder for 30 min.',
  ].join('\n');
  let committed = false;
  return {
    items,
    text,
    commit() {
      if (committed) return;
      committed = true;
      for (const item of items) {
        // Fix: the AUTHORITATIVE reminded fact is the file marker, written FIRST (sync,
        // atomic) because the row write below is fail-fast under the main-thread SQLite write lock and
        // used to be lost in a burst (SQLITE_WRITE_LOCK_BUSY) -- which made the same Stop re-offer the
        // worker until a write happened to land.
        workerWatch.markReminded(dir, parent, item.worker_id, item.generation, at);
        try {
          const row = db.getWorkerSession(item.worker_id);
          if (!row) continue;
          db.updateWorkerSession(item.worker_id, {
            runtime_json: JSON.stringify({ ..._runtimeOf(row), stop_reminded: { generation: item.generation, at_ms: at } }),
          });
        } catch {
          /* expected: the row write is best-effort now -- the .reminded marker above already recorded the reminder, so the next Stop stays silent */
        }
      }
      // Anchor the LEAD-level window after the per-item marks: this one write bounds the forced-turn
      // loop for a manager lead (one reminder per window, not one per finished worker).
      workerWatch.markLeadReminded(dir, parent, at);
    },
  };
}

/**
 * The WHOLE Stop-time
 * reconcile in one call, so lib/api/ingress.js `workerNoticeBody` stays at one line and the
 * decisions live here, beside the data they read.
 *
 *   stopUnreadNotice(lead, { dbModule, now, drainedNotices, res, recordSessionDiagnostic })
 *     -> { receipt_id: null, text } | null
 *
 * (g): a worker whose notice THIS SAME Stop answer drains is excluded -- that notice is already this
 * Stop's delivery of the same fact, and two lines for one worker in one answer is noise. When there is
 * nothing to say the function returns null and touches nothing: no diagnostic row, no `finish`
 * listener. When there is:
 *   - one `lead-unread-results` census row, so the census can count leads that truly
 *     left a finished result unread. Guarded exactly like ingress's own nudge rows, including the
 *     console.error on a throwing diagnostic -- a census must never fail the lead's Stop.
 *   - `stop_reminded` is written ONLY once the response was handed to the socket (`finish`), or
 *     immediately when there is no response to wait for — never on `close`/`error`, the same
 *     pattern as `drained.commit`.
 * The returned notice carries no `receipt_id`: nothing is acknowledged by delivering a reminder.
 */
function stopUnreadNotice(lead, { dbModule = null, now, drainedNotices = [], res = null, recordSessionDiagnostic = null } = {}) {
  const unread = unreadResults(lead, {
    dbModule,
    now,
    excludeWorkerIds: (Array.isArray(drainedNotices) ? drainedNotices : []).map((n) => n && n.worker_id).filter(Boolean),
  });
  if (!unread.text) return null;
  if (typeof recordSessionDiagnostic === 'function') {
    try {
      recordSessionDiagnostic(lead, 'lead-unread-results', {
        workers: unread.items.map((i) => i.worker_id),
        generations: unread.items.map((i) => i.generation),
      });
    } catch (err) { console.error('[worker-notices] lead-unread-results diagnostic failed:', err && err.message); }
  }
  if (res && typeof res.once === 'function') res.once('finish', () => unread.commit());
  else unread.commit();
  return { receipt_id: null, text: unread.text };
}

module.exports = {
  enqueueNotice, enqueueAttention, rebuildFromDb, drainNotices, pendingParents, noticeText,
  // The helpers the batcher and the tests read directly.
  noticeState, noticeLineState, workerTitleOf, resolveWorkerTitle, stripLanePrefix, TITLE_MAX,
  markWorkerLive, liveWorkers, noteLeadToolUse, stopNudge, nudgeSetKey, _resetForTest,
  noteLeadWork, leadWorkSnapshot, BREAK_EVEN_CALLS, LEAD_WORK_MAX_PARENTS,
  noteLeadReferences, noteLeadReferencesFromHook, unreadResults, stopUnreadNotice, WORKER_ID_RE,
  LEAD_REMIND_WINDOW_MS,
};
