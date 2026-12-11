//@provides: CTMSendOutcome
//
// The phone outbox's state machine and its ONE reason
// sentence, kept OUT of public/m/app.js because that file sits at its frozen size ceiling.
//
// States: 'queued' | 'sending' | 'retrying' | 'reconciling' | 'not_delivered' | 'server_owned' | 'invalid'.
//   | 'server_owned': the server stored this refusal as its own `blocked` submission row
//   | and will re-drive it, so the phone only TRACKS it (no re-POST, no re-mint) and its line says so.
//   needs_attention is NOT one of them. A row stored with it is migrated on load (
//   migrateStoredEntry) — so the literal string lives only in this file under public/m/.
//
// THE CONTRACT:
//   settle(entry, response, { status, transportError, now }) -> decision
//   apply(entry, response, opts) -> decision        (same, then writes the decision onto the row)
//   statusLine(entry, { clientCopy, now }) -> string ('' when the caller's own copy still owns the row)
//   migrateStoredEntry(raw) -> raw'                 (load-time migration)
//
// Dual-mode exactly like public/m/command-outcome-policy.js: a browser global for the phone shell
// (`public/m/index.html` loads /js/core/remote-outcome-codes.js then this, both before app.js) and
// `module.exports` for the node tests. The registry is the ONE code→{effect,retry,action,copy,fallback}
// table; this module never keeps a second copy of it.

// ── ONE owner per refusal: the two rules of the phone's side of it ──────────────────
// Both live OUTSIDE `attachSendOutcome`'s own body — that state machine sits at its frozen own-line
// budget — in this file's own scope, the same pattern `busyTimeoutCopy` documents below: one copy of
// each rule, and every dependency passed in as an argument. A top-level `const` (unlike a top-level
// `function`) is a script binding, never a `window` property, so no browser global is added.

/**
 * ONE owner per refusal: did the server STORE this refusal as a `blocked` submission row
 * it will re-drive itself?
 *
 * The field is the answer's own `submission_status` PLUS the server's explicit `server_autosend` flag.
 * `lib/api/remote-sessions/parts/01-functions.js`'s `_sendRemoteTerminalSubmission` writes `blocked` and
 * (only when the reason is the drain's own allowed set, `server/init/06.js`'s
 * CTM_QUEUE_AUTOSEND_ALLOWED_REASONS) marks the queue dirty in the SAME branch, and now answers
 * `server_autosend:true` from it. So the phone NEVER has to GUESS "will the server re-drive this?" from
 * the code — it reads the server's own decision. A refusal the server stored but will NOT re-drive (a
 * `retry:'user'` approval/choice wait, a dead session) carries no flag and keeps today's phone behaviour.
 *
 * `deps` carries this module's own readers: `{ isRecord, text }`.
 */
const responseHoldsServerRow = (response, spec, effect, { isRecord, text }) => {
  if (!isRecord(response)) return false;
  const result = isRecord(response.result) ? response.result : {};
  const details = isRecord(result.result) ? result.result : {};
  const status = text(response.submission_status) || text(result.submission_status) || text(details.submission_status);
  if (status !== 'blocked') return false;
  if (effect !== 'none' || !spec) return false;
  return response.server_autosend === true || result.server_autosend === true || details.server_autosend === true;
};

/**
 * The ONE line for a row the SERVER owns and will send itself. Nothing was typed on the
 * phone, but the message is NOT lost — so it never takes the "Not sent — nothing was typed." lead-in
 * (that is the vocabulary of a refusal the phone gave up on). Same copy resolution as notDeliveredLine,
 * minus the effect prefix. `deps` carries this module's own reader and tail:
 * `{ specFor, text, unknownTail }`.
 */
const serverOwnedLine = (entry, opts, { specFor, text, unknownTail }) => {
  const code = String(entry?.reason || '');
  const spec = specFor(code);
  const rawClientCopy = typeof opts.clientCopy === 'function' ? text(opts.clientCopy(code, entry)) : '';
  const clientCopy = rawClientCopy && rawClientCopy !== code ? rawClientCopy : '';
  const ownCopy = spec && spec.copy === 'client' ? clientCopy : '';
  return ownCopy || text(entry?.message) || text(entry?.lastError) || (spec ? spec.fallback : '') || unknownTail;
};

(function attachSendOutcome(root) {
  'use strict';

  const Codes = (root && root.CTMRemoteOutcomeCodes)
    || (typeof require === 'function' ? require('../js/core/remote-outcome-codes') : null);
  if (!Codes) throw new Error('CTMRemoteOutcomeCodes must load before CTMSendOutcome');

  const SCHEDULE = Codes.RECONCILE_SCHEDULE_MS;
  const SETTLE_DEADLINE_MS = Codes.SETTLE_DEADLINE_MS;
  const SEND_DEADLINE_MS = Codes.SEND_DEADLINE_MS;
  const AUTO_RETRY_MAX_ATTEMPTS = Codes.AUTO_RETRY_MAX_ATTEMPTS;
  const AUTO_RETRY_MAX_MS = Codes.AUTO_RETRY_MAX_MS;

  // The exact lead-in words; a raw code is never shown on its own.
  const NOTHING_TYPED = 'Not sent — nothing was typed.';
  const NOT_SENT = 'Not sent.';
  const CONFIRMING = 'Confirming delivery…';
  const UNKNOWN_TAIL = 'Open the session to see its current state.';
  const BUSY_TIMEOUT_SENTENCE = 'The session stayed busy for 10 minutes.';
  const SAVED_UNCONFIRMED_SENTENCE = "This reply was saved before it was sent and can't be confirmed. Send it again or dismiss.";
  // The one sentence a not_delivered row shows when neither a client copy nor the row's own
  // message/lastError names a cause. Never a bare generic failure — it names the next step.
  const EMPTY_REASON_SENTENCE = "Not confirmed — no reason came back. Open the session to see whether it arrived, then send again if it didn't.";

  const busyTimeoutCopy = (() => {
    // The capped auto-retry
    // give-up. It lives OUTSIDE `attachSendOutcome`'s own body — that state machine sits at its frozen
    // own-line budget — as one closure in this file's own scope, so no browser global is added and there
    // is still exactly ONE copy resolution in the module.
    const CTM_GAVE_UP = (tries) => `CTM stopped retrying after ${tries} ${tries === 1 ? 'try' : 'tries'}.`;

    /**
     * The sentence the phone WOULD have shown for `code` — the SAME resolution
     * notDeliveredLine uses (the caller's copy for a copy:'client' row, else the response/row message,
     * else the registry fallback, else the where-to-look tail). Read at mint time so a `busy_timeout`
     * row carries the real refusal across the reload.
     */
    function lastReasonSentence(code, entry, opts, responseMessage) {
      const spec = specFor(code);
      const rawClientCopy = typeof opts?.clientCopy === 'function' ? text(opts.clientCopy(code, entry)) : '';
      const clientCopy = rawClientCopy && rawClientCopy !== code ? rawClientCopy : '';
      const ownCopy = spec && spec.copy === 'client' ? (clientCopy || text(entry?.lastError)) : '';
      const serverMessage = text(responseMessage) || text(entry?.message) || text(entry?.lastError);
      return ownCopy || serverMessage || (spec ? spec.fallback : '') || UNKNOWN_TAIL;
    }

    /**
     * The honest give-up BODY of a `busy_timeout` row — the sentence WITHOUT the lead-in,
     * which is what `lastError` carries (public/m/app.js's composer fallback reads it through
     * `remoteSendErrorMessage({ message: failed.lastError })`):
     *   - the TIME cap on `session_busy`, or no last reason recorded (a row persisted by an older build)
     *     → the honest "stayed busy for 10 minutes" sentence, unchanged;
     *   - every other combination → the LAST real refusal plus the number of tries the phone made. The
     *     word "busy" / the ten minutes never appear here.
     */
    function giveUpBody(entry) {
      const lastReason = text(entry?.busyLastReason);
      if (!lastReason || (text(entry?.busyCapFired) === 'time' && lastReason === 'session_busy')) {
        return BUSY_TIMEOUT_SENTENCE;
      }
      const spec = specFor(lastReason);
      const sentence = text(entry?.busyLastMessage) || (spec ? spec.fallback : '') || UNKNOWN_TAIL;
      const tries = Math.max(1, Math.round(num(entry?.busyAttempts, 1)));
      return `${sentence} ${CTM_GAVE_UP(tries)}`.trim();
    }

    /** The ONE give-up LINE for a `busy_timeout` row — the lead-in plus giveUpBody(). */
    function giveUpLine(entry) {
      return `${NOTHING_TYPED} ${giveUpBody(entry)}`.trim();
    }

    /** Drop the carried refusal — the row is no longer a capped busy give-up. A delete (not an
     *  empty write) so a row that never minted one keeps no `busy*` keys to persist. */
    function clear(entry) {
      if (!isRecord(entry)) return entry;
      delete entry.busyLastReason;
      delete entry.busyLastMessage;
      delete entry.busyAttempts;
      delete entry.busyCapFired;
      return entry;
    }

    // The `busy*` outcome fields are the LAST REAL REFUSAL a busy_timeout row stopped on (reason
    // code + the sentence the phone would have shown for it), plus the try count and which cap fired.
    // They carry the honest give-up line across a reload instead of the constant "stayed busy for 10
    // minutes", and they are declared HERE because this factory owns them end to end.
    return {
      outcomeFields: { busyLastReason: 'string', busyLastMessage: 'string', busyAttempts: 'number', busyCapFired: 'string' },
      lastReasonSentence, giveUpBody, giveUpLine, clear,
    };
  })();

  // The outcome fields apply()/notDispatched()
  // write. command-outcome-policy.js's normalizeEntry carries them back over on reload, so a
  // persisted row keeps its own outcome instead of reloading as a causeless failure.
  const OUTCOME_FIELDS = Object.freeze({
    reason: 'string', message: 'string', effect: 'string', action: 'string',
    autoRequeued: 'boolean', autoRetries: 'number', firstAttemptAt: 'number',
    reconcileStartedAt: 'number', reconcileStep: 'number',
    ...busyTimeoutCopy.outcomeFields,
  });

  // The temporary-auth family: an auth LOOKUP that could not run, not a refusal — the same id is
  // safe to retry (`<x>_lookup_failed` is matched by suffix, exactly like the registry's specFor).
  // `remote_target_unavailable` is the phone's own 503 ("no CTM server identity yet"): nothing was sent,
  // so the same id is safe there too (app.js's sendRemoteMessage mints it).
  const SAME_ID_AUTH_CODES = Object.freeze(new Set([
    'remote_command_auth_unavailable', 'device_token_lookup_failed', 'owner_auth_unavailable', 'owner_session_unavailable',
    'remote_target_unavailable',
  ]));
  // (lib/phone-owner-route.js): a box the coordinator could not reach or that is restarting —
  // nothing executed anywhere, so the SAME id (whose receipt the box dedups) is safe (unchanged).
  const SAME_ID_MACHINE_CODES = Object.freeze(new Set(['machine_unreachable', 'machine_restarting']));

  // Reasons this module mints that are not server codes. `busy_timeout` and `remote_target_unavailable` are
  // not registry rows (the registry lists only not_dispatched/typed_not_sent/restart_mid_command/confirm_unreachable/
  // principal_changed), so the rows live here and `specFor` falls back to them. Both carry a sentence:
  // a raw code is never shown on its own.
  const MINTED_CODES = Object.freeze({
    busy_timeout: Object.freeze({ effect: 'none', retry: 'user', action: 'resend', copy: 'server', fallback: BUSY_TIMEOUT_SENTENCE }),
    // The phone's own 503 ("no CTM server identity yet"): nothing was sent, so the same id retries and the
    // sentence says so. `settle` returns `retry_same` for it via SAME_ID_AUTH_CODES before any line
    // is drawn; the row exists so a later settle can never render the bare code.
    remote_target_unavailable: Object.freeze({ effect: 'none', retry: 'auto', action: 'wait', copy: 'server', fallback: "The session's computer is not reachable from this phone yet. CTM will keep trying the same message." }),
  });

  // The SERVER's own submission status stays on the server; the phone
  // names it here so the literal never has to appear beside a client row state under public/m/.
  const SERVER_ATTENTION_STATUS = 'needs_attention';
  function isServerAttentionStatus(status) {
    return String(status || '') === SERVER_ATTENTION_STATUS;
  }
  /** The input effect the phone reads off the server's own submission status row — the
   * registry row for its `last_error`, else 'unknown'. */
  function submissionEffect(lastError) {
    const spec = specFor(String(lastError || '').toLowerCase());
    return spec ? spec.effect : 'unknown';
  }

  function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }
  function text(value) {
    return typeof value === 'string' ? value.trim() : '';
  }
  function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  function specFor(code) {
    return Codes.specFor(code) || MINTED_CODES[String(code || '')] || null;
  }

  /** The refusal code an answer names, across the envelopes POST /api/remote/messages can answer with. */
  function answerCode(response) {
    if (!isRecord(response)) return '';
    const result = isRecord(response.result) ? response.result : {};
    const details = isRecord(result.result) ? result.result : {};
    return text(response.auth_error || response.code || response.error || result.error || details.error).toLowerCase();
  }
  function answerMessage(response) {
    if (!isRecord(response)) return '';
    const result = isRecord(response.result) ? response.result : {};
    return text(response.message) || text(result.message);
  }
  function answerOk(response) {
    return isRecord(response) && response.ok === true;
  }
  function retryAfterMs(response) {
    if (!isRecord(response)) return 0;
    const inner = isRecord(response.result) ? response.result : {};
    const declared = Number.isFinite(response.retry_after_ms) ? response.retry_after_ms : inner.retry_after_ms;
    return Number.isFinite(declared) ? Math.max(0, declared) : 0;
  }

  /** The HUB answered the phone's
   * POST with its OWN forwarded-unreachable 503 — `lib/phone-owner-route.js`'s `_unreachablePayload`
   * (status 503 + `retryable:true` + a machine_unreachable/machine_restarting code naming the box it could
   * not reach). That answer is the ONLY evidence the phone can have that the hub was reached while the box
   * has not confirmed, which is exactly what the hub_forwarding sentence claims.
   *
   * It is never a transport/relay failure: a request that never produced an HTTP answer carries no status
   * at all (`settle` step 1 turns it into `reconciling`). A RELAYED box answer (`forwarded:true`,
   * phone-owner-route.js `_forward`) is the box itself speaking — the hub already forwarded successfully —
   * so it is not this stage either.
   */
  function isForwardedUnreachable(response, status) {
    if (num(status, 0) !== 503) return false;
    if (!isRecord(response) || response.forwarded === true) return false;
    if (response.retryable !== true) return false;
    const code = answerCode(response);
    return code === 'machine_unreachable' || code === 'machine_restarting';
  }

  /** `session_not_live` "deferred → existing re-mint": does the answer already carry evidence
   * that bytes reached the PTY (a submission row)? If not, nothing was typed, so the id may be re-minted. */
  function responseEvidence(response) {
    const result = isRecord(response?.result) ? response.result : {};
    const details = isRecord(result.result) ? result.result : {};
    return ['submission_id', 'submission_status', 'delivered', 'typed', 'queued']
      .some((key) => Object.hasOwn(response || {}, key) || Object.hasOwn(result, key) || Object.hasOwn(details, key));
  }

  function decision(next, reason, message, effect, action, extra) {
    return { next, reason: reason || '', message: message || '', effect: effect || 'unknown', action: action || 'none', ...(extra || {}) };
  }

  /** The next re-ask instant while a row is reconciling — the schedule, or the server's own value. */
  function nextReconcileAt(entry, now, serverRetryAfterMs) {
    const step = Math.max(0, num(entry?.reconcileStep, 0));
    const scheduled = num(SCHEDULE[Math.min(step, SCHEDULE.length - 1)], 0);
    return now + Math.max(scheduled, num(serverRetryAfterMs, 0));
  }

  /** The one decision function. Pure — it reads the row, never writes it. */
  function settle(entry, response, opts = {}) {
    const now = num(opts.now, Date.now());
    const status = num(opts.status, 0);
    const e = isRecord(entry) ? entry : {};

    // 1. no HTTP answer at all (transport loss) or a client deadline: the server may well have run
    //    it, so reconcile rather than park (never needs_attention).
    if (opts.transportError || !isRecord(response)) {
      return decision('reconciling', 'remote_command_unresolved', '', 'unknown', 'wait', { nextAttemptAt: nextReconcileAt(e, now, 0) });
    }

    const code = answerCode(response);
    const message = answerMessage(response);
    const declaredOutcome = text(response.outcome);
    const spec = specFor(code);
    const declaredEffect = text(response.input_effect);
    const effect = declaredEffect || (answerOk(response) ? 'full' : (spec ? spec.effect : 'unknown'));

    // 2. the stamp when the server sent one; otherwise classify through the registry (an
    //    older box relaying an unstamped answer).
    const outcome = declaredOutcome || Codes.outcomeFor({
      ok: answerOk(response), code, inputEffect: effect, receiptState: text(response.receipt_state),
    });

    // 3. delivered — the row is removed and the local echo is confirmed.
    if (outcome === 'delivered') return decision('delete', code, message, effect, 'none');

    // 4. pending — in flight / reserved / unknown: reconcile on the schedule.
    if (outcome === 'pending') {
      return decision('reconciling', code || 'remote_command_unresolved', message, effect, 'wait',
        { nextAttemptAt: nextReconcileAt(e, now, retryAfterMs(response)) });
    }

    // 5. not_delivered. The three retry policies of the registry spec:
    const retry = spec ? spec.retry : 'never';
    const action = spec ? spec.action : 'open_session';
    const machineCode = text(response.code).toLowerCase();
    const sameIdAuth = SAME_ID_AUTH_CODES.has(code) || code.endsWith('_lookup_failed');
    const sameIdMachine = SAME_ID_MACHINE_CODES.has(code) || SAME_ID_MACHINE_CODES.has(machineCode);
    // An explicitly retryable box 503 retries the same id (unchanged). The box dedups per
    // (namespace, id), so a replay is safe even when the answer also carries submission evidence —
    // the `retryable` flag is the box's own statement that nothing was executed anywhere.
    if (status === 503 && sameIdAuth) return decision('retry_same', code, message, effect, action);
    if (status === 503 && response.retryable === true && sameIdMachine) return decision('retry_same', code, message, effect, action);

    // `session_not_live` ("deferred → existing re-mint"): the pre-dispatch "session is asleep"
    // answer names no input effect and carries no submission evidence, so nothing reached the PTY and
    // the id is re-minted with the existing backoff. An answer WITH evidence is a real refusal.
    if (code === 'session_not_live' && status !== 401 && status !== 403 && !responseEvidence(response)) {
      return decision('requeue_new_id', code, message, 'none', 'activate', { attempt: Math.max(0, num(e.autoRetries, 0)) + 1 });
    }

    // ONE owner per refusal. When the server stored this refusal as a
    // `blocked` row it re-drives itself, the phone PARKS instead of re-minting: re-POSTing under a new
    // id would type the same logical command a second time, and that second copy lands wherever the
    // first copy left the screen (e.g. a command that opened a panel, re-typed into the panel).
    if (responseHoldsServerRow(response, spec, effect, { isRecord, text })) {
      return decision('server_owned', code, message, effect, 'wait');
    }

    // The bounded automatic re-queue. Only a no-effect, retry:'auto' code re-mints — never a
    // partial/unknown effect (that is how duplicate input happens).
    if (retry === 'auto' && effect === 'none') {
      const autoRetries = Math.max(0, num(e.autoRetries, 0));
      const firstAttemptAt = num(e.firstAttemptAt, now);
      if (autoRetries < AUTO_RETRY_MAX_ATTEMPTS && now - firstAttemptAt < AUTO_RETRY_MAX_MS) {
        return decision('requeue_new_id', code, message, effect, 'wait', { attempt: autoRetries + 1 });
      }
      // KEEP the refusal that pushed us over the cap. The row is not "busy" — it names the last real
      // code, the sentence the phone would have shown for it (the same resolution statusLine uses), how
      // many POSTs were made (the first send + one per re-mint), and which cap actually fired.
      const capFired = autoRetries >= AUTO_RETRY_MAX_ATTEMPTS ? 'attempts' : 'time';
      return decision('not_delivered', 'busy_timeout', BUSY_TIMEOUT_SENTENCE, 'none', 'resend', {
        busyLastReason: code,
        busyLastMessage: busyTimeoutCopy.lastReasonSentence(code, e, opts, message),
        busyAttempts: autoRetries + 1,
        busyCapFired: capFired,
      });
    }

    // An unregistered code is not_delivered with unknown effect, the server's words plus where to
    // look — never a review state.
    if (!spec) return decision('not_delivered', code, message, 'unknown', 'open_session', { unregistered: true });

    // 6. a row that has reconciled past the settle deadline with no answer.
    if (Number(e.reconcileStartedAt || 0) > 0 && now - Number(e.reconcileStartedAt) >= SETTLE_DEADLINE_MS
      && (retry === 'auto' || effect === 'unknown')) {
      return decision('not_delivered', 'confirm_unreachable', message, 'unknown', 'wait');
    }
    return decision('not_delivered', code, message, effect, action);
  }

  /** Write a decision onto the row (the app's own mutation path). Returns the decision. */
  function apply(entry, response, opts = {}) {
    const now = num(opts.now, Date.now());
    const found = settle(entry, response, opts);
    if (!isRecord(entry) || found.next === 'delete') return found;
    entry.reason = found.reason;
    entry.message = found.message;
    entry.effect = found.effect;
    entry.action = found.action;
    // The busy_timeout give-up line reads these back (statusLine). Any other reason means the
    // row is no longer a capped re-queue, so the carried refusal is cleared with reason/message.
    if (found.reason === 'busy_timeout') {
      entry.busyLastReason = text(found.busyLastReason);
      entry.busyLastMessage = text(found.busyLastMessage);
      entry.busyAttempts = Math.max(0, num(found.busyAttempts, 0));
      entry.busyCapFired = text(found.busyCapFired);
    } else {
      busyTimeoutCopy.clear(entry);
    }
    // The row keeps its OWN sentence. When the phone has wording for this code — its own copy for a
    // copy:'client' registry row, or a refusal sentence for a code the registry has not caught up with —
    // that wording (not the server's raw `message`) is what the row stores: app.js reads `lastError` when a
    // non-terminal row has no statusLine (remoteOutboxEntryStatusLine / updateRemoteOutboxStatus).
    const rowCopy = typeof opts.clientCopy === 'function' ? text(opts.clientCopy(found.reason, entry)) : '';
    // A `busy_timeout` row's own sentence is the honest give-up BODY — never the constant
    // "stayed busy for 10 minutes" claim. app.js paints `lastError` on the composer
    // (`remoteSendErrorMessage({ message: failed.lastError })`), so the red composer line and the row card
    // must be the same sentence (giveUpLine is exactly this body with the lead-in).
    entry.lastError = found.next === 'server_owned'
      // A row the SERVER owns is not a phone-side failure — no red `lastError` (app.js
      // marks a row `attention: !!entry.lastError`). Its sentence is statusLine's honest
      // "CTM will send this when its prompt is ready" line.
      ? ''
      : (found.reason === 'busy_timeout'
        ? busyTimeoutCopy.giveUpBody(entry)
        : (rowCopy && rowCopy !== found.reason ? rowCopy : (found.message || '')));
    if (found.next === 'reconciling') {
      entry.status = 'reconciling';
      if (!(Number(entry.reconcileStartedAt || 0) > 0)) entry.reconcileStartedAt = now;
      entry.reconcileStep = Math.max(0, num(entry.reconcileStep, 0)) + 1;
      entry.nextAttemptAt = num(found.nextAttemptAt, now);
    } else if (found.next === 'requeue_new_id') {
      // The counters carry over to the re-minted row (the caller re-mints from this object).
      entry.status = 'queued';
      entry.autoRetries = Math.max(0, num(entry.autoRetries, 0)) + 1;
      if (!(Number(entry.firstAttemptAt || 0) > 0)) entry.firstAttemptAt = now;
      entry.autoRequeued = true;
      entry.reason = ''; entry.message = ''; entry.effect = ''; entry.action = '';
      entry.lastError = '';
      entry.nextAttemptAt = 0;
    } else if (found.next === 'server_owned') {
      // The phone's row is a TRACKER for the server's own submission row — the server
      // re-drives it. The status is deliberately NOT in command-outcome-policy.js's AUTO_RETRY_STATUSES,
      // so this row is never auto-drained (no second POST), and app.js removes it by the same command id
      // once the server reports that row accepted/durable (applyRemoteSubmissionStatus).
      entry.status = 'server_owned';
      entry.autoRequeued = false;
      entry.nextAttemptAt = 0;
      entry.reconcileStartedAt = 0;
      entry.reconcileStep = 0;
    } else if (found.next === 'retry_same') {
      entry.status = 'retrying';
      // A same-id retry is no longer a busy re-queue — clear the flag so statusLine stops drawing
      // the line and the row's own retrying sentence shows instead. autoRetries/firstAttemptAt stay.
      entry.autoRequeued = false;
      entry.nextAttemptAt = num(opts.retryDelayMs, 0) ? now + num(opts.retryDelayMs, 0) : 0;
    } else {
      entry.status = 'not_delivered';
      entry.nextAttemptAt = 0;
      entry.reconcileStartedAt = 0;
      entry.reconcileStep = 0;
      entry.autoRequeued = false;
    }
    return found;
  }

  /**
   * The reason sentence for a row, or '' when the caller's own copy still owns it (a plain
   * queued/sending row). `opts.clientCopy(code, entry)` supplies the app's wording for a copy:'client'
   * code (public/m/app.js's remoteSendErrorMessage); without it the registry `fallback` is used.
   */
  function statusLine(entry, opts = {}) {
    const status = String(entry?.status || '');
    if (status === 'reconciling') return CONFIRMING;
    if (status === 'server_owned') return serverOwnedLine(entry, opts, { specFor, text, unknownTail: UNKNOWN_TAIL });
    if (status === 'not_delivered') return notDeliveredLine(entry, opts);
    if (entry?.autoRequeued && ['queued', 'sending', 'retrying'].includes(status)) return busyRequeueLine(entry, opts.now);
    return '';
  }

  function notDeliveredLine(entry, opts) {
    const code = String(entry?.reason || '');
    // The capped auto-retry give-up has its own line — it names the LAST real refusal, never a
    // constant "busy for 10 minutes" (that claim survives only when the time cap fired on session_busy).
    if (code === 'busy_timeout') return busyTimeoutCopy.giveUpLine(entry);
    const spec = specFor(code);
    const effect = String(entry?.effect || (spec ? spec.effect : 'unknown'));
    // An EMPTY code is "no client copy" outright — a row whose reason was lost must never
    // pick up app.js's bare fallback. Its own message/lastError IS the sentence, else EMPTY_REASON_SENTENCE.
    if (!code) {
      const own = text(entry?.message) || text(entry?.lastError) || EMPTY_REASON_SENTENCE;
      if (effect === 'none') return `${NOTHING_TYPED} ${own}`.trim();
      if (effect === 'partial') return `${NOT_SENT} ${own}`.trim();
      return own.trim();
    }
    // A raw code is never shown on its own. app.js's client copy falls back to the code itself
    // for a code it has no sentence for (remoteSendErrorMessage -> responseErrorMessage -> payload.error),
    // so a copy equal to the code counts as "no client copy" and the registry fallback is used instead.
    const rawClientCopy = typeof opts.clientCopy === 'function' ? text(opts.clientCopy(code, entry)) : '';
    const clientCopy = rawClientCopy && rawClientCopy !== code ? rawClientCopy : '';
    // A copy:'client' row shows the phone's OWN sentence — the caller's copy, else the wording
    // `apply` stored on `lastError` — never the server's raw `message`. Every other row takes `message`
    // (a fresh `apply`), else the sentence a load-time normalization stored on `lastError`.
    const ownCopy = spec && spec.copy === 'client' ? (clientCopy || text(entry?.lastError)) : '';
    const serverMessage = text(entry?.message) || text(entry?.lastError);
    const body = ownCopy || serverMessage || (spec ? spec.fallback : '') || UNKNOWN_TAIL;
    if (!spec) {
      // The server's own words plus where to look. A code the phone words itself but the registry
      // has not caught up with still shows that sentence (never a raw code or a bare server string).
      const named = clientCopy || `${serverMessage ? `${serverMessage} ` : ''}${UNKNOWN_TAIL}`.trim();
      return effect === 'none' ? `${NOTHING_TYPED} ${named}` : named.trim();
    }
    if (effect === 'none') return `${NOTHING_TYPED} ${body}`.trim();
    if (effect === 'partial') return `${NOT_SENT} ${body}`.trim();
    return body.trim();
  }

  /**
   * The ONE action label a row offers ('' = none; Dismiss is always drawn beside it). 'Check now'
   * replays the SAME id immediately (the reconciling row and the `wait` row); 'Send again'
   * mints a NEW id and is offered only when nothing reached the terminal (never a new id
   * after a partial or unknown effect) and only for a row that actually carries typed text — a
   * choice/approval refusal clears on the card change instead.
   */
  function rowAction(entry, opts = {}) {
    const status = String(entry?.status || '');
    if (status === 'reconciling') return 'Check now';
    if (status !== 'not_delivered') return status === 'retrying' && entry?.lastError ? 'Retry' : '';
    const action = String(entry?.action || '');
    if (action === 'wait') return 'Check now';
    if (action === 'resend' || action === 'pair') return opts.isMessage ? 'Send again' : '';
    return '';
  }

  /**
   * The short status WORD the in-session message card draws above a row's sentence. It follows the
   * same vocabulary the composer uses, so a reconciling row is never labelled "queued": a reconciling row
   * says "Confirming delivery…" and a settled refusal says "Not sent". Only the states not named above
   * keep the older words.
   */
  function rowStatusLabel(entry) {
    const status = String(entry?.status || '');
    if (status === 'reconciling') return CONFIRMING;
    // The server holds this row and will send it — never the "Not sent" word, and never
    // "Phone send issue" (there was no phone-side failure).
    if (status === 'server_owned') return 'Waiting for the agent';
    if (status === 'not_delivered') return 'Not sent';
    return entry?.lastError ? 'Phone send issue' : 'Queued on this phone';
  }

  /** The bounded-requeue line, on the composer AND the row card. `autoRetries` is the try number
   * (apply increments it as it re-queues), so the first re-queued row reads "Try 1 of 6". */
  function busyRequeueLine(entry, now) {
    const attempt = Math.min(AUTO_RETRY_MAX_ATTEMPTS, Math.max(1, num(entry?.autoRetries, 0)));
    const delay = Math.max(0, num(entry?.nextAttemptAt, 0) - num(now, Date.now()));
    return `Queued — the agent is busy. Try ${attempt} of ${AUTO_RETRY_MAX_ATTEMPTS}, next in ${Math.max(1, Math.ceil(delay / 1000))}s.`;
  }

  /**
   * The ONE composer line for a session, or null when app.js's own offline/sending/
   * lastError branches should speak. `entries` are the active session's outbox rows; `claimId` is
   * state.composerClaim.entryId when its session matches, else ''.
   *   1. the claimed row, if present, owns the composer -> its statusLine;
   *   2. else the NEWEST in-flight row with a line (status !== 'not_delivered') wins;
   *   3. else null — an unclaimed not_delivered row never paints the composer (its card carries it).
   * Returns { entryId, text, kind } where kind is 'error' or '' (a reconciling row is not an error).
   */
  function composerLine(entries, opts = {}) {
    const list = Array.isArray(entries) ? entries : [];
    const claimId = String(opts.claimId || '');
    const lineOpts = { clientCopy: opts.clientCopy, now: opts.now };
    // A server-owned row is not an error — the server has the message and will send it.
    const kindFor = (entry) => (['reconciling', 'server_owned'].includes(String(entry?.status || '')) ? '' : 'error');
    if (claimId) {
      const claimed = list.find((entry) => String(entry?.id || '') === claimId);
      if (claimed) {
        const text = statusLine(claimed, lineOpts);
        return text ? { entryId: claimed.id, text, kind: kindFor(claimed) } : null;
      }
    }
    const inFlight = list.filter((entry) => entry && entry.status !== 'not_delivered' && statusLine(entry, lineOpts));
    if (!inFlight.length) return null;
    const newest = inFlight.reduce((best, entry) => (Number(entry.enqueuedAt || 0) >= Number(best.enqueuedAt || 0) ? entry : best));
    return { entryId: newest.id, text: statusLine(newest, lineOpts), kind: kindFor(newest) };
  }

  /** Copy each OUTCOME_FIELDS key from raw onto entry when its typeof matches (strings bounded to
   *  2000 chars). A wrong-typed field is dropped — the tolerant reader a reload needs. */
  function carryOutcomeFields(raw, entry) {
    if (!isRecord(raw) || !isRecord(entry)) return entry;
    for (const key of Object.keys(OUTCOME_FIELDS)) {
      const value = raw[key];
      if (typeof value !== OUTCOME_FIELDS[key]) continue;
      entry[key] = OUTCOME_FIELDS[key] === 'string' ? value.slice(0, 2000) : value;
    }
    return entry;
  }

  /**
   * A row with no frozen command — nothing was ever sent, so this is an honest not_delivered.
   * One call site in app.js (`deliverRemoteOutboxEntry`), which is at its frozen size ceiling.
   */
  function notDispatched(entry) {
    if (!isRecord(entry)) return entry;
    entry.status = 'not_delivered';
    entry.reason = 'not_dispatched';
    entry.effect = 'unknown';
    entry.action = 'resend';
    entry.lastError = SAVED_UNCONFIRMED_SENTENCE;
    entry.nextAttemptAt = 0;
    busyTimeoutCopy.clear(entry);
    return entry;
  }

  /**
   * The load-time migration. A row stored as the deleted review state is re-expressed as one of
   * real states. With a frozen command it reconciles (one same-id replay settles it from the
   * stamped stored result); without one nothing was ever sent, so it is an honest not_delivered.
   */
  function migrateStoredEntry(raw) {
    if (!isRecord(raw) || raw.status !== 'needs_attention') return raw;
    if (raw.command) {
      // `lastError` is carried by the deleted review state's own sentence, so it is cleared here: nothing
      // under public/m/ may keep (or later re-render) that literal, and a reconciling row draws its
      // own "Confirming delivery…" line.
      return busyTimeoutCopy.clear({ ...raw, status: 'reconciling', reason: '', message: '', lastError: '', effect: '', action: 'wait', nextAttemptAt: 0 });
    }
    return busyTimeoutCopy.clear({ ...raw, status: 'not_delivered', reason: 'not_dispatched',
      message: SAVED_UNCONFIRMED_SENTENCE, lastError: SAVED_UNCONFIRMED_SENTENCE, effect: 'unknown', action: 'resend', nextAttemptAt: 0 });
  }

  const api = Object.freeze({
    NOTHING_TYPED, NOT_SENT, CONFIRMING, UNKNOWN_TAIL, BUSY_TIMEOUT_SENTENCE, SAVED_UNCONFIRMED_SENTENCE,
    EMPTY_REASON_SENTENCE, OUTCOME_FIELDS, carryOutcomeFields, composerLine,
    SERVER_ATTENTION_STATUS, SEND_DEADLINE_MS, SETTLE_DEADLINE_MS, AUTO_RETRY_MAX_ATTEMPTS, AUTO_RETRY_MAX_MS,
    answerCode, settle, apply, statusLine, rowAction, rowStatusLabel, busyRequeueLine, migrateStoredEntry, notDispatched, isServerAttentionStatus, submissionEffect, isForwardedUnreachable,
  });
  root.CTMSendOutcome = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
