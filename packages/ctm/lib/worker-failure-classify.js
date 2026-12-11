'use strict';

// Every worker failure carries a machine-readable reason instead of a bare exit
// code. Pure, no I/O -- fed http_status/code/subtype/message already parsed off the worker's
// event stream (worker-turn-counter.js's WorkerStreamObserver) or off the process exit, and
// returns the class the delegate skill templates key off of: transient/quota are
// retried by the CLI itself and should be reported, not relaunched; terminal means stop and
// report.

// os is required for the signal-name reverse lookup below.
const os = require('os');

// http_status is parsed from the terminal message text, or from an explicit status the
// caller already resolved off-band (Claude's system/api_retry.error_status).
const HTTP_STATUS_RE = /\b(4\d\d|5\d\d)\b/;
// The upstream body's error.code, when the message text includes a stringified body
// (Z.AI's proxy embeds it as `"code":<n>` inside the CLI's own error text).
const CODE_RE = /"code"\s*:\s*"?(\d{3,5})"?/;
// A quota error's reset time, when the upstream body includes one (unix seconds).
const NEXT_FLUSH_RE = /"next_flush_time"\s*:\s*(\d+)/;
// Only accept human-readable reset timestamps when the message itself supplies a zone.
// A local-looking `YYYY-MM-DD HH:mm:ss` is deliberately ambiguous across hosts.
const ZONED_RESET_RE = /\b(?:reset(?:s|ting)?\s+at|reset\s+time\s*[:=])\s*(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}|\s+UTC(?!\s*[+-]\s*\d)))\b/i;

// Z.AI (GLM) proxy error codes.
const TERMINAL_CODES = new Set(['1309', '1311', '1313']);
const QUOTA_CODES = new Set(['1308', '1310']);
const TRANSIENT_CODES = new Set(['1301', '1302', '1305']);

// A stop at a configured limit (turns, requests, output tokens, deadline, no-progress guard):
// the worker did not fail, it ran out of room, and a focused resume routinely finishes the work.
const BUDGET_CODES = new Set(['error_max_turns', 'provider_request_budget', 'provider_output_budget', 'worker_deadline_exceeded',
  'worker_absolute_deadline_exceeded', 'worker_no_verified_write_action', 'model_output_limit_exhausted',
  // The generation already spent its one finalizing request. Nothing is broken -- the
  // cap it was allowed to use is simply used up -- so a resume under the carried task budget is the
  // remedy and the code classifies as budget.
  'worker_finalization_exhausted']);

// The host's OS awake clock could not be read (an unsupported platform, a failed
// native load, a nonfinite or regressing sample). The generation stopped rather than charge wall
// time, so the stop is named -- and it is terminal: the same host will fail the same way.
const CLOCK_CODES = new Set(['worker_clock_unavailable']);

// The request's own protocol minimum (a valid manual thinking budget needs
// budget_tokens+1 output tokens) cannot fit the output cap CTM could admit. CTM refused before any
// provider call and never changed the caller's thinking or the ceiling, so the same launch on the
// same configuration fails the same way: terminal, and fixed by correcting the configuration.
const ALLOWANCE_INCOMPATIBLE_CODES = new Set(['worker_output_allowance_incompatible']);

// A stop the lead asked for (memda_stop_worker): the transcript is intact, resume is the remedy.
const STOPPED_CODES = new Set(['worker_lead_stop']);

// The worker's SESSION HOST was
// shut down under it -- the manager declares the host dead and emits `hostClosed: true` for every
// session it held (lib/session-host-manager.js, lib/adopted-host-redial.js). Nothing is wrong with
// the worker or its CLI, and the transcript is intact, so a resume is the remedy. Without this the
// exit was a bare `worker_exit_1`, indistinguishable from a CLI crash, and the lead could only
// guess.
const HOST_LOST_CODES = new Set(['worker_host_lost']);

// A stop on repetition (same action + same observation, or the same action erroring): a blind resume repeats the loop.
const REPETITION_CODES = new Set(['worker_repeated_action', 'worker_repeated_error']);

// Claude `result` subtypes that are always terminal regardless of any http_status/code.
const TERMINAL_SUBTYPES = new Set(['error_max_turns', 'error_during_execution']);

// Every failure says what to do next. One frozen table per
// code (never copied into the failure-building sites); the two lease-guard codes carry a
// next_step per budget.reason, so a no-progress stop and a ceiling stop never share wording.
const NEXT_STEPS = Object.freeze({
  provider_request_budget: { no_progress: 'No file write since the last renewal: read the diff, then resume once with a corrective message or report.',
                             ceiling: 'It used every lease it may use on progress alone: read the diff, then resume if work remains (a resume never uses a lease and is accepted while lease.headroom_requests > 0).' },
  provider_output_budget:  { no_progress: 'No file write since the last renewal: read the diff, then resume once with a corrective message or report.',
                             ceiling: 'It used every lease it may use on progress alone: read the diff, then resume if work remains (a resume never uses a lease and is accepted while lease.headroom_requests > 0).' },
  worker_deadline_exceeded: 'Read the diff; resume once with a corrective message if the remaining work is concrete, otherwise report.',
  worker_absolute_deadline_exceeded: 'The generation reached its absolute lifetime (24 h; host sleep counts here, unlike the active deadline): read the diff, then resume (a resume starts a fresh generation) or report.',
  worker_clock_unavailable: 'CTM could not read this host\'s OS awake clock (unsupported platform, failed native load, or a nonfinite/regressing sample), so the generation stopped instead of charging wall time. Report this to the user; do not resume.',
  worker_finalization_exhausted: 'This generation already used its one final report request: read the final message and the diff, then report; if work remains, resume once (a resume starts a fresh generation under the same carried task budget).',
  worker_output_allowance_incompatible: 'CTM refused this request before any provider call: the request\'s own output/thinking configuration (a manual thinking budget needs budget_tokens+1 output tokens) cannot fit the cap it could admit. Review the partial work, then correct the output/thinking configuration before a new launch; do not blindly resume, and do not raise the allowance to make it fit.',
  model_output_limit_exhausted: 'The model truncated twice without acting: resume once asking for smaller steps, or report.',
  worker_repeated_action: 'Read what it repeated, fix the brief or the environment, then resume with a corrective message; never resume blind.',
  worker_repeated_error: 'Read the repeated error, fix its cause, then resume with a corrective message; never resume blind.',
  worker_budget_storage_error: 'CTM could not record the stop; report this to the user and do not resume.',
  worker_lead_stop: 'You stopped this worker; read its diff, then resume it with a corrective message or delegate a new brief.',
  worker_host_lost: 'The worker\'s session host was shut down under it (not a worker bug). Resume it with memda_resume_worker; its transcript is intact.',
  // The finding: the stop lib/session-create/worker-boot-retire.js:127 writes when it
  // releases a worker's proxy credential (`kind:'worker_exited'`, `requestedBy:'ctm-exit'`) is a
  // CREDENTIAL RELEASE, not a worker failure -- the process ended and CTM let the binding go. Class
  // `terminal` reaches this entry only through
  // lib/model-proxy/request-budget.js#terminalBudgetFailure's forced-terminal override, whose
  // generic sentence ("Relaunching will not help") is false here: the transcript and the report are
  // on disk and a focused resume routinely finishes the work. Observed:
  // a worker that wrote its report and exited 0 read back as `failed worker_exited` with that
  // sentence.
  worker_exited: 'CTM released this worker\'s model-proxy credential because its process ended -- a credential release, not a failure. Its transcript and report are intact: read the report and the diff, then resume with memda_resume_worker if work remains.',
  ctm_restarted: 'CTM restarted under the worker; resume it with memda_resume_worker.',
  task_lease_ceiling: 'This helper has used every request it may use without the owner (lease.headroom_requests is 0). Tell the user in one plain sentence what the helper is working on, what it has finished, and what it has cost (spend_usd), and ask whether to keep it running; only on their yes, resume with extra_leases.',
  // Door refusals: the three caller-side refusal sentences, surfaced
  // on 403 caller_unresolved (worker-launch-sandbox), 401 caller_unauthenticated
  // (lib/api/sessions.js requireRuntimeBearer) and 403 worker_not_owned (resume/wait).
  caller_unresolved: 'Delegate through the Memda MCP stdio proxy on this machine (a CTM-launched lead or a local Claude Code / Codex session); the proxy supplies your identity, so never pass one.',
  caller_unauthenticated: 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.',
  worker_not_owned: 'Only the lead that created this worker can resume or wait on it; ask that lead, or delegate your own worker.',
});
// The class-level fallbacks, keyed off the failure's class when the code names nothing.
const CLASS_NEXT_STEPS = Object.freeze({
  transient: 'The CLI already retried; report the reason and retry_after_ms to the user and wait for their word.',
  quota: 'The route is out of quota; report retry_after_ms to the user and do not relaunch on this route.',
  terminal: 'Relaunching will not help; report the failure and its message to the user.',
  budget: 'Read the diff and report.',
  stopped: 'You stopped this worker; read its diff, then resume it with a corrective message or delegate a new brief.',
});
// Exit-sourced deaths (a signal or a bare exit code) with no code-specific entry.
const EXIT_NEXT_STEP = 'The process exited unexpectedly; read the diff, then resume once if the work is incomplete.';

/** The one next_step resolver. Precedence: a string entry for the code; an object entry
 *  keyed by the budget reason (a null reason reads as no_progress); the exit fallback for
 *  codes naming a signal or exit code; the class entry; the terminal class as the last resort.
 *  Never returns an empty string.
 *  @param {object} [input] @param {string} [input.code] @param {string} [input.klass] @param {string|null} [input.reason]
 *  @returns {string} */
function nextStepFor({ code = '', klass = '', reason = null } = {}) {
  const entry = NEXT_STEPS[code];
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') return entry[reason === null || reason === undefined ? 'no_progress' : String(reason)] || CLASS_NEXT_STEPS[klass] || CLASS_NEXT_STEPS.terminal;
  if (typeof code === 'string' && (code.startsWith('worker_signal_') || code.startsWith('worker_exit_'))) return EXIT_NEXT_STEP;
  return CLASS_NEXT_STEPS[klass] || CLASS_NEXT_STEPS.terminal;
}

/** The one lead_next_step text on a
 *  non-terminal wait answer. The stall was a lead that read a wake with its worker still
 *  live ("I'm waiting for its report") and ended its turn with no wait in flight, so the text
 *  names the still-live worker and the two verbs that keep the lead attached to it.
 * A lead the worker-watch
 *  hook wakes (`leadWake === 'hook'`) is told to END ITS TURN instead -- parking again is exactly
 *  the 450k-token no-fact wake ending the turn removes. Wait-mode text is unchanged.
 *  @param {object} [input] @param {string} [input.workerId] the still-live worker
 *  @param {string} [input.status] that worker's status string
 *  @param {'hook'|'wait'} [input.leadWake] how this lead is woken (default 'wait')
 *  @returns {string|null} null when no worker is named (no live worker to wait on) */
function waitNextStep({ workerId, status, leadWake = 'wait' } = {}) {
  if (!workerId) return null;
  if (leadWake === 'hook') return `Worker ${workerId} is still ${status}. End your turn; CTM wakes you when a worker finishes.`;
  return `Worker ${workerId} is still ${status}. Call memda_worker_wait again to keep waiting -- ending your turn with no wait in flight leaves you idle until your user types -- or memda_stop_worker if you no longer need it.`;
}

// Every worker death gets a name: an exit-sourced failure used to
// carry `code: ''` -- exit 129 (SIGHUP) had no field explaining it. This names the signal
// behind an exit: from `exit.signal` (a node-pty string like 'SIGHUP', or a positive numeric OS
// signal value resolved back through os.constants.signals), or from the shell's 128+signal
// exit-code convention (128 < code < 160 -> code - 128). Returns null when no signal can be named.
// node-pty reports "no signal" as a NUMERIC 0 (and null/undefined means absent), so only a
// positive numeric signal resolves by reverse lookup -- 0 falls through to the exit-code branch.
function signalName(exit) {
  if (!exit || typeof exit !== 'object') return null;
  const signal = exit.signal;
  if (typeof signal === 'string' && signal) {
    const upper = signal.toUpperCase();
    return os.constants.signals[upper] !== undefined ? upper : upper.startsWith('SIG') ? upper : null;
  }
  if (typeof signal === 'number' && signal > 0) {
    for (const [name, value] of Object.entries(os.constants.signals)) {
      if (value === signal) return name; // keys already carry the SIG prefix ('SIGHUP', not 'HUP')
    }
    return null;
  }
  const code = typeof exit.code === 'number' ? exit.code : null;
  if (code != null && code > 128 && code < 160) {
    const name = Object.entries(os.constants.signals).find(([, value]) => value === code - 128)?.[0];
    return name || null;
  }
  return null;
}

function extractHttpStatus(message, explicitStatus) {
  if (explicitStatus != null) {
    const n = Number(explicitStatus);
    if (Number.isFinite(n)) return n;
  }
  const m = String(message || '').match(HTTP_STATUS_RE);
  return m ? Number(m[1]) : null;
}

function extractCode(message) {
  const m = String(message || '').match(CODE_RE);
  return m ? m[1] : '';
}

function extractRetryAfterMs(message, now = Date.now) {
  const m = String(message || '').match(NEXT_FLUSH_RE);
  const nowMs = typeof now === 'function' ? now() : Number(now);
  if (m) return Math.max(0, Number(m[1]) * 1000 - nowMs);
  const zoned = String(message || '').match(ZONED_RESET_RE);
  if (!zoned) return null;
  const timestamp = zoned[1].replace(/\s+UTC$/i, 'Z').replace(' ', 'T');
  const resetAtMs = Date.parse(timestamp);
  return Number.isFinite(resetAtMs) ? Math.max(0, resetAtMs - nowMs) : null;
}

/**
 * @param {object} input
 * @param {'stream'|'exit'|'proxy'} [input.source]
 * @param {number|null} [input.http_status] pre-resolved status (e.g. Claude api_retry.error_status)
 * @param {string} [input.code] pre-resolved upstream error code
 * @param {string} [input.message] the terminal error text
 * @param {string} [input.subtype] the terminal event's subtype ('error_max_turns', 'turn.failed', …)
 * @param {{code:number|null, signal:number|string|null, kill_reason:string|null}|null} [input.exit]
 *        the raw exit facts for source:'exit'; echoed on the result.
 * @param {() => number} [input.now]
 * @param {number|null} [input.retry_after_ms] the provider's Retry-After (ms) when known (a proxy-recorded 429); wins over the quota-message extraction
 * @param {number|null} [input.limit] configured limit of a budget stop
 * @param {number|null} [input.used] amount used when a budget stop fired
 * @param {string|null} [input.unit] unit of limit/used
 * @param {number|null} [input.lease] the lease at the stop
 * @param {number|null} [input.leaseCeiling] the lease ceiling
 * @returns {{ source:'stream'|'exit'|'proxy', class:'transient'|'quota'|'terminal'|'budget', http_status:number|null,
 *             code:string, message:string, retry_after_ms:number|null, resumable:boolean, next_step:string,
 *             budget:{kind:string, limit:number|null, used:number|null}|null,
 *             exit:{code:number|null, signal:number|string|null, kill_reason:string|null}|null }}
 */
function classifyFailure({ source, http_status = null, code = '', message = '', subtype = '', exit = null, now = Date.now, limit = null, used = null, unit = null, lease = null, leaseCeiling = null, retry_after_ms = null, stop = null } = {}) {
  const status = http_status != null ? http_status : extractHttpStatus(message);
  const zaiCode = code || extractCode(message);

  const budgetCode = subtype === 'error_max_turns' ? subtype : (code || '');
  let klass;
  if (STOPPED_CODES.has(budgetCode)) {
    klass = 'stopped';
  } else if (HOST_LOST_CODES.has(budgetCode)) {
    klass = 'transient';
  } else if (BUDGET_CODES.has(budgetCode)) {
    klass = 'budget';
  } else if (REPETITION_CODES.has(budgetCode) || TERMINAL_SUBTYPES.has(subtype) || CLOCK_CODES.has(budgetCode)
    || ALLOWANCE_INCOMPATIBLE_CODES.has(budgetCode)) {
    klass = 'terminal';
  } else if (status === 401 || status === 403 || TERMINAL_CODES.has(zaiCode)) {
    klass = 'terminal';
  } else if (QUOTA_CODES.has(zaiCode)) {
    klass = 'quota';
  } else {
    // 429 (with a transient code, or none) and any 5xx are transient; an unclassified
    // failure with no recognizable status/code also defaults to transient -- the safest
    // reading is "the CLI's own retry may still succeed," never a false terminal verdict.
    klass = 'transient';
  }

  // Preserve the specific Claude CLI startup diagnosis while retaining the terminal
  // classification provided by error_during_execution.
  let resolvedCode = subtype === 'error_during_execution' && code === 'worker_prompt_missing'
    ? code
    : (TERMINAL_SUBTYPES.has(subtype) ? subtype : (klass === 'budget' ? budgetCode : zaiCode));

  // Every worker death gets a name: an exit-sourced failure with
  // no code used to report `code: ''` (exit 129 = SIGHUP had no explaining field). Right before
  // the fallthrough: name the signal behind the exit (worker_signal_<lowercase name>) or, when
  // only a bare non-zero code is known, name the code itself (worker_exit_<code>). A signal
  // death is transient and resumable -- a focused resume routinely finishes the work.
  let exitResumable = null;
  if (source === 'exit' && !resolvedCode) {
    const sig = signalName(exit);
    if (sig) {
      resolvedCode = `worker_signal_${sig.toLowerCase()}`;
      exitResumable = true;
    } else if (typeof exit?.code === 'number' && exit.code !== 0) {
      resolvedCode = `worker_exit_${exit.code}`;
      exitResumable = true;
    }
  }
  if (exitResumable !== null) klass = 'transient';
  // Any exit-sourced transient (a CTM kill reason, a signal, a bare code) leaves the transcript intact: resume is the remedy.
  if (source === 'exit' && exit && klass === 'transient') exitResumable = true;
  // A host loss is resumable even when the caller carries no exit block -- the transcript on
  // disk is untouched by the host's shutdown.
  if (HOST_LOST_CODES.has(resolvedCode)) exitResumable = true;

  // The budget reason nextStepFor keys the per-reason next_step off -- the same
  // computation the budget record below states, computed once and reused.
  const budgetReason = (Number.isInteger(lease) && Number.isInteger(leaseCeiling)) ? (lease < leaseCeiling ? 'no_progress' : 'ceiling') : null;

  return {
    source: source === 'exit' || source === 'proxy' ? source : 'stream',
    class: klass,
    http_status: status,
    code: resolvedCode || '',
    message: String(message || ''),
    retry_after_ms: Number.isSafeInteger(retry_after_ms) && retry_after_ms >= 0 ? retry_after_ms : (klass === 'quota' ? extractRetryAfterMs(message, now) : null),
    resumable: exitResumable === true || klass === 'budget' || klass === 'stopped',
    next_step: nextStepFor({ code: resolvedCode, klass, reason: budgetReason }),
    budget: klass === 'budget' ? {
      kind: resolvedCode, limit: limit ?? null, used: used ?? null, unit: unit ?? null, lease: lease ?? null, lease_ceiling: leaseCeiling ?? null,
      reason: budgetReason,
    } : null,
    ...(klass === 'stopped' && stop ? { stop } : {}),
    ...(exit ? { exit } : {}), // only exit-sourced failures carry the exit block; other shapes stay as before
  };
}

module.exports = { classifyFailure, signalName, extractHttpStatus, extractCode, extractRetryAfterMs, nextStepFor, waitNextStep, NEXT_STEPS, CLASS_NEXT_STEPS };
