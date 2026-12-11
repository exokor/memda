'use strict';

const agentSessionKernel = require('./agent-session-kernel');
const remoteCommandStore = require('./remote-command-store');
const rootPromptIntent = require('./root-prompt-intent');
const promptSubmissionContract = require('./prompt-submission-contract');
const { createRootPromptAdmission, getCommittedRootAdmission } = require('./root-prompt-admission');
const {
  createRootDeliveryRuntime, getRootDeliveryJobLifetime, isRootDeliveryJobLifetimeCurrent,
} = require('./root-delivery-runtime');
const { ROOT_PROMPT_ACTION } = require('./remote-command-purpose');
const { selectRootDeliveryAttempt, selectRootDeliveryRecovery } = require('./root-delivery-selection');
const { REMOTE_SUBMISSION_OBSERVE_DELAYS_MS } = require('./submission-ack');
const { applyReplayDeliveringEvidence } = require('./root-prompt-delivery-evidence');
const promptAdmissionTrace = require('./prompt-admission-trace');
// the controlled-delivery qualifier. Its singleton is a PASS-THROUGH until
// lib/agent-memory-bootstrap.js#configureForServer configures it, so this seam changes no delivery
// until the memory runtime is configured -- and even then it only OBSERVES.
const promptOriginRuntime = require('./prompt-origin-runtime');
// the pure honour
// step for a relayed frame's origin stamp. A stamp is honoured ONLY over a machine-principal socket
// (lib/relay-peer-sources.js#isMachinePrincipal); any other door discards it and is counted.
const { honourOriginStamp } = require('./prompt-origin-stamp');

const TERMINAL_STATUSES = new Set([
  'sent', 'accepted_by_terminal', 'durable_user_message_seen', 'response_started', 'queued_by_agent',
]);
const PREFLIGHT_RETRYABLE = new Set([
  'session_input_in_flight', 'session_resume_not_ready', 'command_deferred_until_idle', 'dsh_turn_in_flight',
  // the agent TUI has not drawn
  // its composer yet. Nothing was written, so the job stays autoPending and is re-driven
  // (drivePendingForSession) on the ready transition -- no new timer.
  'provider_not_ready',
  // A prompt submitted while the lead-model switch is relaunching (the session is parked and
  // the old CLI generation is about to be TERMed) writes nothing to the target: the job is
  // held autoPending and re-driven once the switch settles (`awaiting_turn`), so the user's
  // text is preserved and sent on the model they chose.
  'lead_model_switching',
]);
const PREFLIGHT_USER_ACTION = new Set(['session_not_live', 'session_waiting_for_approval']);

// (D2): how long a
// web prompt may still be inside the delivery observer's confirmation ladder. A SUCCESSFUL drive
// retires its write job the moment the text and Enter reach the PTY (`driveJob` -> `retire()`),
// while the observer keeps confirming for longer than that; a reconcile sweep inside this window is
// looking at a prompt that was already delivered, not at a lost one. Computed from the observer's
// own ladder (lib/submission-ack.js) plus a 30 s margin -- never a hard-coded total, so changing
// the ladder moves this horizon with it.
const OBSERVATION_HORIZON_MS = REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)
  + 30_000;

// The pre-acknowledgement in-progress statuses: every status `lib/prompt-submission-contract.js`
// (TERMINAL_STATUS_MAP) projects to `accepted` -- the terminal has taken the bytes, the agent has
// not been seen to start the turn: today `received`, `typed_to_pty`, `observing`. Read through the
// contract's own projection rather than copied, so a status added there cannot drift out of the
// sweep. `launched_with_prompt` also projects to `accepted`, but it is a program-LANE launch status
// (lib/program/lane-launch.js writes it on a `session.send_message` row), never a root web prompt
// status, and reconcileRows only ever sees ROOT_PROMPT_ACTION rows: excluded here.
function isPreAcknowledgementStatus(status) {
  return typeof status === 'string' && status !== 'launched_with_prompt'
    && promptSubmissionContract.publicSubmissionStatus(status, {}).status === 'accepted';
}

// A row whose `created_at` cannot be established is not inside a window: it falls through to
// today's escalation rather than being skipped on a guess.
function withinObservationHorizon(row, nowMs) {
  const createdAt = row?.created_at;
  return Number.isSafeInteger(createdAt) && createdAt >= 0
    && Number.isSafeInteger(nowMs) && nowMs - createdAt < OBSERVATION_HORIZON_MS;
}
// one wording per recovery action, so the persisted
// row, the broadcast frame and the direct reply cannot describe the same verdict
// differently. Both describe the preserved prompt and the action the user owns;
// neither claims the prompt was not sent while its effect is unknown.
const RESEND_MESSAGE = 'Your prompt is saved and was not sent. Choose Resend to try again.';
const REVIEW_MESSAGE = 'CTM could not safely confirm this desktop delivery. Review the submission before resending.';
// one wording per certified PREFLIGHT_USER_ACTION refusal -- the ownership verdict that says the
// prompt is still the user's to send, not that anything about it is uncertain. Nothing but an
// already-bounded code (the flow's own set membership) selects a sentence, and the fallback
// claims nothing beyond "nothing was sent", so a refusal never reads as a lost prompt.
const BLOCKED_MESSAGES = Object.freeze({
  session_waiting_for_approval: 'This session is waiting for an approval or choice, so nothing was sent. Answer it, then choose Send Next.',
  session_not_live: 'This session is not accepting terminal input, so nothing was sent. Revive it, then choose Send Next.',
});
const BLOCKED_FALLBACK_MESSAGE = 'Nothing was sent. Choose Send Next to try again.';
const SAFE_DIAGNOSTIC_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u;

function blockedMessage(code) {
  return Object.prototype.hasOwnProperty.call(BLOCKED_MESSAGES, code) ? BLOCKED_MESSAGES[code] : BLOCKED_FALLBACK_MESSAGE;
}

function safeDiagnosticId(value) {
  return typeof value === 'string' && SAFE_DIAGNOSTIC_ID_RE.test(value) ? value : '';
}

// (pool-peer prompt admission,
// the fixed wording of a refusal, one sentence per known code. Nothing but an
// already-bounded code is ever interpolated, so a hostile or truncated code cannot
// steer the sentence, and the client never has to string-match a code to say what
// happened.
const REFUSAL_MESSAGES = Object.freeze({
  unauthorized: "The session's machine refused this sender (unauthorized). Nothing was sent.",
  remote_command_auth_unavailable: "The session's machine could not check this sender right now. Nothing was sent.",
});
const BOUNDED_REFUSAL_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/u;

function refusalMessage(code) {
  if (typeof code === 'string' && Object.prototype.hasOwnProperty.call(REFUSAL_MESSAGES, code)) {
    return REFUSAL_MESSAGES[code];
  }
  const bounded = typeof code === 'string' && BOUNDED_REFUSAL_CODE_RE.test(code) ? code : 'refused';
  return `The session's machine refused this prompt (${bounded}). Nothing was sent.`;
}

// what a cached (restart-surviving) parent row plus its scoped delivery
// receipts prove about the prompt, and the exact action the user owns. Delegates
// the proof rules to root-delivery-selection so read evidence and classification
// cannot drift; anything uncertified stays `unknown`/`review`.
function classifyReplayRecovery(snapshot) {
  const verdict = selectRootDeliveryRecovery(snapshot);
  if (verdict.deliveryState === 'sent') {
    const recorded = String(snapshot?.parent?.status || '');
    return Object.freeze({
      recoveryAction: verdict.recoveryAction, deliveryState: verdict.deliveryState,
      reason: '', // Canonical Root confirmation stores 'sent' for provider_transcript_match.
      terminalStatus: recorded === 'sent' ? 'durable_user_message_seen' : recorded,
    });
  }
  if (verdict.recoveryAction === 'resend') {
    // The certified no-effect proof names the exact earlier blocker; keep that
    // specific reason instead of flattening it to the generic refusal code.
    const blocker = snapshot?.latest?.result?.result?.delivery_evidence?.blocker;
    const specific = typeof blocker === 'string'
      && (PREFLIGHT_RETRYABLE.has(blocker) || PREFLIGHT_USER_ACTION.has(blocker)) ? blocker : '';
    return Object.freeze({
      recoveryAction: verdict.recoveryAction, deliveryState: verdict.deliveryState,
      reason: specific, terminalStatus: '',
    });
  }
  return Object.freeze({
    recoveryAction: verdict.recoveryAction, deliveryState: verdict.deliveryState,
    reason: '', terminalStatus: '',
  });
}
const SAFE_DIAGNOSTIC_ERROR_KINDS = new Set(['ReferenceError', 'TypeError', 'RangeError', 'SqliteError', 'Error']);
const SAFE_DIAGNOSTIC_SOURCE_FILES = new Set([
  'root-prompt-admission.js', 'remote-relay-store.js', 'server.js', 'main-db-census.js',
]);
const SAFE_DIAGNOSTIC_FAILURE_CLASSES = new Set([
  'connection_not_open', 'connection_busy', 'binding_count_mismatch', 'request_zone_main_db_forbidden',
]);

function denial(code, status = 503) {
  return { ok: false, status: 'blocked', code, httpStatus: status, retryable: false };
}

function safeResult(response, publicId, sessionId, fallbackSource = 'unknown') {
  const detail = response?.result && typeof response.result === 'object' ? response.result : response;
  const remoteStatus = Number.isInteger(detail?.status) ? 'blocked'
    : detail?.status === 'accepted' ? 'received'
      : (typeof detail?.status === 'string' ? detail.status : (detail?.ok === true ? 'received' : 'blocked'));
  const mapped = promptSubmissionContract.publicSubmissionStatus(remoteStatus, {
    ...(detail && typeof detail === 'object' ? detail : {}),
    source: detail?.source || promptSubmissionContract.normalizeSubmissionSource(fallbackSource),
  });
  if (detail?.ok === true) {
    return {
      ok: true,
      status: mapped.status,
      clientMessageId: publicId,
      sessionId,
      signal: mapped.signal,
      reason: mapped.reason,
      source: mapped.source,
      retryable: mapped.retryable,
      recoveryAction: mapped.recoveryAction,
      ...(mapped.message ? { message: mapped.message } : {}),
      ...(detail.duplicate === true || response?.duplicate === true ? { duplicate: true } : {}),
      ...(detail.retrying === true || response?.retrying === true ? { retrying: true } : {}),
    };
  }
  let code = typeof detail?.code === 'string' ? detail.code : 'submit_failed';
  if (code === 'remote_command_conflict') code = 'idempotency_conflict';
  const httpStatus = Number(detail?.httpStatus || detail?.statusCode
    || (Number.isInteger(detail?.status) ? detail.status : 0));
  return {
    ok: false,
    status: mapped.status,
    clientMessageId: publicId,
    sessionId,
    code,
    signal: mapped.signal,
    reason: mapped.reason,
    source: mapped.source,
    retryable: mapped.retryable,
    recoveryAction: mapped.recoveryAction,
    ...(mapped.message ? { message: mapped.message } : {}),
    ...(Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 ? { httpStatus } : {}),
  };
}

function createRootPromptFlow(deps = {}) {
  const {
    commandRuntime, getDb, getInstanceId, runReadPoolOp, captureTerminalTarget,
    createSubmissionRecord, runtimeInputBase, recordRuntimeAccepted,
    preflight, buildWritePayload, deliverTerminal, storeStatus, markUnresolved,
    sendWsJson, markDirty, reportDiagnostic = () => {}, maxPromptBytes, now = Date.now,
    confirmDurablePrompt: confirmDurablePromptDep,
  } = deps;
  // the ONE optional read-only evidence seam for the replay branch. It is a
  // provider-transcript match (server/init wires S._remoteSubmissionDurability.match),
  // never a delivery authority, so its absence is a valid configuration: an absent or
  // non-function dep answers "no durable turn seen" and the replay stays non-terminal.
  const confirmDurablePrompt = typeof confirmDurablePromptDep === 'function'
    ? confirmDurablePromptDep
    : async () => ({ matched: false });
  for (const [name, callback] of Object.entries({
    commandRuntime, getDb, getInstanceId, runReadPoolOp, captureTerminalTarget,
    createSubmissionRecord, runtimeInputBase, recordRuntimeAccepted,
    preflight, buildWritePayload, deliverTerminal, storeStatus, markUnresolved, sendWsJson,
  })) {
    if (!callback || (name !== 'commandRuntime' && typeof callback !== 'function')) {
      throw new TypeError(`Root prompt flow requires ${name}`);
    }
  }

  const registries = new WeakMap();
  const observerLifetimes = new WeakMap();
  const sessionDrains = new WeakMap();
  const httpRequestScopes = new WeakMap();
  // the normalized session/client-message correlation for the operation
  // currently running on a captured scope, so every diagnostic that scope emits
  // (admission, driver, delivery stage, replay recovery) can be joined to the one
  // user-visible submission. Both values are bounded ids, never receipt ids.
  const scopeCorrelation = new WeakMap();

  function registryFor(db) {
    let registry = registries.get(db);
    if (!registry) {
      registry = new Map();
      registries.set(db, registry);
    }
    return registry;
  }

  function observerRegistryFor(db) {
    let registry = observerLifetimes.get(db);
    if (!registry) {
      registry = new Map();
      observerLifetimes.set(db, registry);
    }
    return registry;
  }

  function requestCurrent(scope, current) {
    try { return scope.isCurrent() === true && current() === true; } catch { return false; }
  }

  function reportFailure(scope, phase, code, details = {}) {
    if (!scope?.isCurrent()) return;
    const event = { category: 'root-prompt-flow', phase, code };
    const correlation = scopeCorrelation.get(scope);
    if (correlation?.sessionId) event.sessionId = correlation.sessionId;
    if (correlation?.clientMessageId) event.clientMessageId = correlation.clientMessageId;
    for (const key of ['returnedRecordConfirmed', 'canonicalRecordConfirmed', 'recordFieldsMatch']) {
      if (typeof details[key] === 'boolean') event[key] = details[key];
    }
    if (SAFE_DIAGNOSTIC_ERROR_KINDS.has(details.errorKind)) event.errorKind = details.errorKind;
    if (SAFE_DIAGNOSTIC_SOURCE_FILES.has(details.sourceFile)) event.sourceFile = details.sourceFile;
    if (Number.isSafeInteger(details.sourceLine) && details.sourceLine > 0) event.sourceLine = details.sourceLine;
    if (details.nativeHandleOpen === true || details.nativeHandleOpen === false) {
      event.nativeHandleOpen = details.nativeHandleOpen;
    }
    if (details.nativeHandleClosed === true || details.nativeHandleClosed === false) {
      event.nativeHandleClosed = details.nativeHandleClosed;
    }
    if (SAFE_DIAGNOSTIC_FAILURE_CLASSES.has(details.failureClass)) event.failureClass = details.failureClass;
    try { reportDiagnostic(Object.freeze(event)); return true; }
    catch { return false; }
  }

  // the one refusal frame. Both WS reply sites in submit() guard
  // their normal reply with the SAME context check that refused the admission, so a
  // refused prompt used to produce no frame at all and the sender waited out the
  // 20 s confirmation window and then the 600 s attention cap (seen in practice).
  // Only an OPEN, AUTHENTICATED socket whose request is still current
  // gets this frame -- the verdict reveals nothing new to it -- and the frame
  // carries only the request's own correlation ids and the bounded verdict.
  function replyRefusal(scope, current, client, phase, sessionId, publicId, safe) {
    if (safe?.ok !== false || client?.readyState !== 1 || client?.auth?.authenticated !== true
        || !requestCurrent(scope, current)) return;
    try {
      sendWsJson(client, {
        type: 'submit-prompt-status', id: sessionId, clientMessageId: publicId || '',
        status: safe.status, signal: safe.signal, reason: safe.reason, source: safe.source,
        code: safe.code || '', retryable: false, recoveryAction: 'none',
        message: refusalMessage(safe.code),
      });
    } catch { reportFailure(scope, phase, 'socket_write_failed'); }
  }

  function transportMetadata(auth, instanceId) {
    return Object.freeze({
      account_id: typeof auth?.accountId === 'string' ? auth.accountId : '',
      instance_id: instanceId,
      device_id: typeof auth?.deviceId === 'string' ? auth.deviceId : '',
    });
  }

  // one provenance row
  // per prompt delivered through this ws submit door. OBSERVATION ONLY -- it runs AFTER the delivery is
  // committed and is wholly subordinate to it: a writer fault is a fixed reason on the existing
  // diagnostic ring and can never throw into (or delay, or retry) the prompt the user already had
  // delivered (REPORT disposition). Ctm_prompt_origins is not touched.
  function reportProvenanceFailure(scope, code) {
    try { reportFailure(scope, 'prompt_provenance_write', code, {}); }
    catch { /* expected: a throwing diagnostic sink is contained -- it never changes a delivery outcome */ }
  }

  function recordDeliveredProvenance({ scope, originalAuth, transportKind, committed, text, originStamp, deliveryPath, queued }) {
    try {
      let textSha256 = null;
      try { textSha256 = require('@memda/shared/agent-memory-source').sourceTextSha256(text); }
      catch { textSha256 = null; /* REPORT: no hash -> the row carries a NULL text_sha256, never a guess */ }
      let selfInstanceId = null;
      try { selfInstanceId = require('./instance-identity-access').getCachedInstanceId() || null; }
      catch { selfInstanceId = null; /* REPORT: no machine identity -> the local surface is not named */ }
      // a relayed frame may carry the owner door's origin stamp. It is honoured ONLY
      // when the fresh auth is a machine-principal link; anything else discards it and is COUNTED
      // (`origin_stamp_ignored` with the reason), leaving claimed_*/surface_*/attestation NULL. The
      // local door verdict (local_actor/local_source) is unchanged either way (never authority).
      let stamp = originStamp === undefined ? null : originStamp;
      if (stamp !== null && stamp !== undefined) {
        const honoured = honourOriginStamp({ stamp, auth: originalAuth, selfInstanceId });
        if (honoured && honoured.ignored) {
          reportFailure(scope, 'origin_stamp_ignored', honoured.ignored);
          stamp = null;
        }
      }
      // verify the per-hop chain BEFORE the row is written. A failure NEVER blocks
      // or delays delivery — the row keeps today's local/direct/relayed verdict and only the
      // chain_verified/verify_code record differs. The verify runs only when the flag is on and the
      // stamp carries a signed chain; an absent chain is simply `chain_verified = 0`, not a refusal.
      let chainVerified = 0;
      let verifyCode = null;
      if (stamp !== null && stamp !== undefined && Array.isArray(stamp.sigs) && stamp.sigs.length
        && require('./env-flags').provenanceSignEnabled()) {
        const sign = require('./prompt-origin-sign');
        const verdict = sign.verifyOriginChain(stamp, {
          targetSessionId: committed?.metadata?.sessionId ?? null,
          textSha256,
          // The frame's client message id — the value the origin signed over (the box-local receipt id
          // is not knowable to the origin; both sides read the normalized client message id here).
          submissionId: committed?.metadata?.commandId ?? null,
          memberKeyOf: sign.pinnedMemberKeyOf(),
          deliveringPeerId: typeof originalAuth?.peerInstanceId === 'string' ? originalAuth.peerInstanceId : null,
          // authority follows the SAME trust boundary as presence. A hop that is
          // not a machine this receiver trusts `always` (or one of this hub's own boxes) makes the whole
          // chain `untrusted`, so `chain_verified = 1` can only ever come from inside the boundary. A
          // throwing predicate (no link registry) trusts nothing — fail closed.
          trustedHop: (id) => {
            try { return require('./owner-presence-link').presenceRecipient(id) === true; }
            catch { return false; /* expected: no link registry -> an unknown hop is untrusted (fail closed) */ }
          },
        });
        if (verdict && verdict.ok === true) chainVerified = 1;
        else { verifyCode = String((verdict && verdict.code) || 'malformed'); reportFailure(scope, 'provenance_chain_refused', verifyCode); }
      }
      const payload = {
        ctmSessionId: committed?.metadata?.sessionId ?? null,
        submissionId: committed?.metadata?.receiptId ?? null,
        textSha256,
        // (C5): the delivery path of THIS row. Callers pass one explicitly (the ROOT PENDING
        // QUEUE's automatic re-drive is 'queue'); otherwise the LEXICAL transport decides -- the ws
        // composer door is 'ws-submit', the runtime HTTP door (lib/api/sessions' POST
        // /api/sessions/:id/submit-prompt) is 'runtime-api'. `queued` is the C5 wrapper flag.
        deliveryPath: deliveryPath || (transportKind === 'http' ? 'runtime-api' : 'ws-submit'),
        transportKind,
        stamp,
        queued: queued === true,
        chainVerified,
        verifyCode,
        selfInstanceId,
        // The FRESH authenticated context, never request JSON: the writer's classifyDoor verdict is
        // derived from it off the serving thread (the db-owner worker), exactly as writeOrigin does.
        auth: originalAuth,
        deviceId: typeof originalAuth?.deviceId === 'string' ? originalAuth.deviceId : null,
      };
      const pending = require('./agent-memory-bootstrap').recordPromptProvenance(payload);
      if (pending && typeof pending.then === 'function') {
        pending.then(null, () => reportProvenanceFailure(scope, 'writer_rejected'));
      }
    } catch {
      reportProvenanceFailure(scope, 'writer_threw');
    }
  }

  function rootJobDriver({ scope, admissionHandle, originalAuth, transport, transportKind, committed, rememberObserverLifetime, originStamp = null }) {
    const deliveryFacade = scope.deliveryFor(admissionHandle);
    if (!deliveryFacade) return null;
    const coordinator = Object.freeze({
      execute: (request) => deliveryFacade.execute({
        ...request,
        auth: originalAuth,
        trustedTransport: transport,
      }),
    });
    // (C5): a drive with `automatic:true` is the ROOT PENDING QUEUE re-driving an admission
    // whose first (interactive) drive was blocked -- the same committed prompt, the same owner door, one
    // row with delivery_path 'queue' and the C5 `queue(<inner label>)` wrapper. The runtime's own
    // `deliverTerminal` never sees the flag, so it is captured here, per job (job.inFlight serializes
    // drives of one job, so this closure variable can never race a second drive).
    let queuedDrive = false;
    const runtime = createRootDeliveryRuntime({
      coordinator,
      readLatestDelivery: (selector) => runReadPoolOp('getLatestRootJobDeliveryReceipt', {
        dbPath: scope.dbPath, selector,
      }, { telemetryReason: 'root-prompt-latest-delivery' }),
      readJobText: (selector, expectedTextBytes) => runReadPoolOp('getAcceptedRootJobText', {
        dbPath: scope.dbPath, selector, expectedTextBytes,
      }, { telemetryReason: 'root-prompt-text' }),
      preflight: (sessionId, session, text) => preflight(sessionId, session, text),
      buildWritePayload,
      deliverTerminal: (delivery) => {
        const lifetime = getRootDeliveryJobLifetime(delivery.permit);
        if (lifetime) rememberObserverLifetime(lifetime);
        // the exact old controlled delivery becomes the runtime's `deliver` callback --
        // same call, same arguments, same result/error. The origin input is built HERE, from the
        // committed admission and the LEXICAL door, never from request JSON: `auth` is the fresh
        // authenticated context and `transportKind` is the ws/http keyword this submission arrived on.
        const deliveryPromise = promptOriginRuntime.deliverRoot({
          session: committed.target?.session || null,
          target: committed.target,
          sessionId: committed.metadata.sessionId,
          submissionId: committed.metadata.receiptId,
          text: delivery.text,
          auth: originalAuth,
          transportKind,
          // The Root wrapper's own controlled payload builder: the runtime compares the ACTUAL outbound
          // frame against this exact string. Passing it (rather than re-deriving one in bootstrap) keeps
          // a single payload builder, which is the brief's "callback capture" preference.
          buildWritePayload,
          isCurrent: () => scope.isCurrent() === true,
        }, () => deliverTerminal({
          auth: originalAuth,
          transport,
          permit: delivery.permit,
          target: committed.target,
          sessionId: committed.metadata.sessionId,
          text: delivery.text,
          parentReceiptId: committed.metadata.receiptId,
          source: committed.metadata.source,
          attachments: rootPromptIntent.getCapturedRootPromptIntent(committed.intentHandle)?.attachments || [],
        }));
        // observe the committed delivery on a SEPARATE branch. The promise the runtime itself
        // awaits is returned UNTOUCHED -- provenance is recorded only after a genuine commit, and the
        // recording can never change the delivered result, its timing, or the runtime's own observer
        // bookkeeping (REPORT disposition).
        if (deliveryPromise && typeof deliveryPromise.then === 'function') {
          deliveryPromise.then(
            (result) => {
              if (result && typeof result === 'object' && result.ok === true) {
                recordDeliveredProvenance({
                  scope, originalAuth, transportKind, committed, text: delivery.text, originStamp,
                  deliveryPath: queuedDrive ? 'queue' : undefined,
                  queued: queuedDrive,
                });
              }
            },
            () => { /* expected: a delivery failure is already reported by the runtime; provenance is observation only */ },
          );
        }
        return deliveryPromise;
      },
      isDeliveryCurrent: (_handle, metadata) => scope.isCurrent() === true && now() < metadata.expiresAt,
      now,
      // criterion 6: the driver reports the exact rejected handoff stage
      // (delivery_snapshot / delivery_text / delivery_selection / delivery_dispatch /
      // admission_metadata) with a static code. reportFailure bounds the event and
      // swallows a throwing sink, so diagnostics can never change an outcome.
      reportDiagnostic: (event) => reportFailure(scope, event?.phase, event?.code, {}),
    });
    return Object.freeze({
      ...runtime,
      drive: (handle, opts = {}) => {
        queuedDrive = opts && opts.automatic === true;
        return runtime.drive(handle, opts);
      },
    });
  }

  function retire(registry, job) {
    if (registry.get(job.receiptId) === job) registry.delete(job.receiptId);
    job.writeActive = false;
  }

  function driveJob(registry, job, automatic) {
    if (!job.writeActive || (automatic && !job.autoPending)) return Promise.resolve(denial('root_job_unavailable'));
    if (job.inFlight) return Promise.resolve(denial('root_job_in_flight', 409));
    if (!job.scope.isCurrent() || now() >= job.expiresAt) {
      retire(registry, job);
      return Promise.resolve(denial('root_job_unavailable'));
    }
    job.inFlight = true;
    let pending;
    try { pending = job.driver.drive(job.admissionHandle, { automatic, nowMs: now() }); }
    catch (error) { pending = Promise.reject(error); }
    return Promise.resolve(pending).then(async (result) => {
      const outcome = result?.result && typeof result.result === 'object' ? result.result : result;
      job.lastResult = outcome;
      if (outcome?.ok === true) {
        retire(registry, job);
        return outcome;
      }
      const code = String(outcome?.code || outcome?.error || 'root_job_unavailable');
      let snapshot = null;
      try {
        snapshot = await runReadPoolOp('getLatestRootJobDeliveryReceipt', {
          dbPath: job.scope.dbPath, selector: job.selector,
        }, { telemetryReason: 'root-prompt-latest-delivery' });
      } catch { reportFailure(job.scope, 'latest_delivery_proof', 'read_failed'); }
      const certified = snapshot?.latest?.state === 'completed'
        && selectRootDeliveryAttempt(snapshot, { automatic: false, nowMs: now() })?.ok === true;
      if (certified && job.scope.isCurrent() && now() < job.expiresAt) {
        const blocker = snapshot.latest.result?.result?.delivery_evidence?.blocker;
        const autoDecision = selectRootDeliveryAttempt(snapshot, { automatic: true, nowMs: now() });
        job.autoPending = PREFLIGHT_RETRYABLE.has(blocker) && autoDecision?.ok === true;
        if (job.autoPending) {
          try { markDirty?.(job.sessionId, blocker); }
          catch { reportFailure(job.scope, 'schedule_retry', 'dirty_schedule_failed'); }
        } else if (PREFLIGHT_USER_ACTION.has(blocker)) {
          // a CERTIFIED no-effect refusal whose owner is the USER (an approval/choice is on screen,
          // or the session is not accepting input) is a verdict, not a hold: nothing was written to
          // the PTY, and no automatic re-drive may run, so this drive is the only place the outcome
          // can ever be published. Without this write the WS reply stays the admission's `accepted`,
          // the client waits out its confirmation window, and the reconcile sweep skips the row as
          // pre-acknowledgement for the whole observation horizon (lib/submission-ack.js's ladder +
          // its margin) -- the queue item then shows no last-attempt line at all.
          //
          // The verdict is the contract's non-sent outcome (`blocked`) with the runtime's own
          // cause and `retryable: false`, and the recovery action is `retry`, NOT `review`: the
          // prompt is preserved and unsent, so the next Send Next must re-drive THIS admission
          // identity. The job is deliberately NOT retired -- `retire()` here would drop the local
          // write marker and hand the same-id retry to the replay classifier, which can only answer
          // a certified no-effect child with `resend` (a NEW identity) and would therefore break the
          // same-clientMessageId contract.
          job.autoPending = false;
          try {
            await storeStatus(job.sessionId, job.receiptId, 'blocked', {
              reason: blocker, retryable: false, recoveryAction: 'retry',
              message: blockedMessage(blocker), source: job.source,
            });
          } catch { reportFailure(job.scope, 'publish_blocked', 'status_write_failed'); }
          // REPORT: same bounded shape as the unresolved refusal line below, so a nightly run can
          // always name the blocker that produced the verdict.
          try {
            console.log(`[root-prompt] blocked session=${String(job.sessionId || '').slice(0, 8)} reason=${blocker}`);
          } catch { /* expected: the refusal line is advisory and must never fail a drive */ }
        }
        return outcome;
      }
      {
        retire(registry, job);
        if (job.scope.isCurrent()) {
          // criterion 7: the certificate is gone without a completion proof,
          // so the effect of this prompt is UNKNOWN. Say so, and keep the
          // conservative review action rather than claiming nothing was sent.
          const expired = code === 'root_delivery_expired';
          // `reason` is a client contract (`root_job_unresolved`), so the runtime's
          // own code would otherwise survive only in memory. Store it beside the
          // contract, bounded to the same token shape the refusal wording already
          // accepts, so a stored row can always name WHY the prompt never reached a
          // certificate -- and never carries an attacker/upstream-shaped string.
          const runtimeCode = BOUNDED_REFUSAL_CODE_RE.test(code) ? code : 'unknown';
          try {
            await storeStatus(job.sessionId, job.receiptId, 'needs_attention', {
              reason: expired ? code : 'root_job_unresolved',
              runtime_code: runtimeCode,
              retryable: false,
              recoveryAction: 'review',
              message: expired
                ? 'The desktop delivery permission expired before CTM could confirm this delivery. Review the submission before resending.'
                : REVIEW_MESSAGE,
              source: job.source,
            });
          } catch { reportFailure(job.scope, 'publish_unresolved', 'status_write_failed'); }
          // REPORT: without this the refusal is unnamed in the log — the stored status alone says only
          // that the job is unresolved, not why. Bounded tokens only --
          // short session id, the same code stored above, and the drive mode.
          try {
            console.log(`[root-prompt] unresolved session=${String(job.sessionId || '').slice(0, 8)}`
              + ` runtime_code=${runtimeCode} automatic=${automatic === true}`);
          } catch { /* expected: the refusal line is advisory and must never fail a drive */ }
        }
      }
      return outcome;
    }, (error) => {
      retire(registry, job);
      reportFailure(job.scope, 'drive', 'unexpected_failure');
      return denial('root_job_unavailable');
    }).finally(() => { job.inFlight = false; });
  }

  function makeAdmission({ scope, current, freshContext, authState, sessionId, text, options }) {
    let nativeProofEligible = false;
    const proofCurrent = () => nativeProofEligible ? scope.isCurrent() === true : requestCurrent(scope, current);
    const parentCoordinator = Object.freeze({
      execute: (request) => scope.parent.execute({
        ...request,
        auth: authState.auth,
        trustedTransport: transportMetadata(authState.auth, scope.instanceId),
      }),
    });
    return createRootPromptAdmission({
      coordinator: parentCoordinator,
      freshRootPromptContext: async (client, expectedNamespace) => {
        if (!requestCurrent(scope, current)) return denial('remote_command_auth_unavailable');
        let context;
        try { context = await freshContext(client, expectedNamespace); }
        catch { context = denial('remote_command_auth_unavailable'); }
        if (!requestCurrent(scope, current)) return denial('remote_command_auth_unavailable');
        if (context?.ok) {
          if (!authState.auth) authState.auth = context.auth;
          if (!authState.namespace) authState.namespace = context.namespace;
        }
        return context;
      },
      getDb: () => proofCurrent() ? getDb() : null,
      getInstanceId: () => proofCurrent() ? getInstanceId() : null,
      captureTerminalTarget,
      createSubmissionRecord,
      readCreatedSubmissionRecord: async (databaseHandle, messageId, createdSessionId) => {
        if (databaseHandle !== scope.databaseHandle || createdSessionId !== sessionId || !scope.isCurrent()) return null;
        const rows = await runReadPoolOp('listRemoteSubmissions', {
          dbPath: scope.dbPath,
          options: { sessionId: createdSessionId, messageIds: [messageId], limit: 1 },
        }, { telemetryReason: 'root-prompt-created-record-proof' });
        if (!scope.isCurrent()) return null;
        return Array.isArray(rows)
          ? rows.find(row => row?.message_id === messageId && row?.session_id === createdSessionId) || null
          : null;
      },
      recordRuntimeAccepted: (originalSessionId, targetSession, input) => {
        if (!requestCurrent(scope, current)) return null;
        const acceptedInput = runtimeInputBase(originalSessionId, targetSession, input);
        const accepted = recordRuntimeAccepted(originalSessionId, targetSession, acceptedInput);
        if (accepted && typeof accepted.then === 'function') {
          return Promise.resolve(accepted).then((value) => {
            if (value) nativeProofEligible = true;
            return value;
          });
        }
        if (accepted) nativeProofEligible = true;
        return accepted;
      },
      readAcceptedMetadata: (selector) => proofCurrent()
        ? runReadPoolOp('getAcceptedRootJobMetadata', { dbPath: scope.dbPath, selector }, {
          telemetryReason: 'root-prompt-parent-metadata',
        })
        : null,
      reportDiagnostic: ({ phase, code, returnedRecordConfirmed, canonicalRecordConfirmed,
        recordFieldsMatch, errorKind, sourceFile, sourceLine, nativeHandleOpen, nativeHandleClosed, failureClass }) =>
        reportFailure(scope, phase, code, { returnedRecordConfirmed, canonicalRecordConfirmed,
          recordFieldsMatch, errorKind, sourceFile, sourceLine, nativeHandleOpen, nativeHandleClosed, failureClass }),
      maxPromptBytes,
    });
  }

  async function submit({ client, sessionId, text, options = {}, transportKind, req = null, url = null, current,
    operationScope = null }) {
    const scope = operationScope || commandRuntime.captureRootPromptCoordinator();
    if (!scope || !requestCurrent(scope, current)) return denial('remote_command_auth_unavailable');
    const publicId = agentSessionKernel.normalizeClientMessageId(options.clientMessageId);
    // correlate every diagnostic this operation emits with its normalized
    // session/client-message identity (bounded ids only -- never a receipt id).
    scopeCorrelation.set(scope, {
      sessionId: safeDiagnosticId(sessionId), clientMessageId: safeDiagnosticId(publicId),
    });
    const authState = { auth: null, namespace: null };
    const freshContext = transportKind === 'ws'
      ? (socket, namespace) => commandRuntime.freshRootPromptContext(socket, namespace)
      : (_request, namespace) => commandRuntime.freshHttpContext(req, url, namespace);
    if (!publicId || publicId.startsWith('remote-v2:')) {
      const invalidResponse = denial(publicId ? 'invalid_client_message_id' : 'client_message_id_required', 400);
      const safeInvalid = safeResult(invalidResponse, publicId || '', sessionId, options.source || 'unknown');
      if (transportKind === 'ws' && requestCurrent(scope, current)) {
        let replyContext = null;
        try { replyContext = await freshContext(client, null); } catch { replyContext = null; }
        if (replyContext?.ok && requestCurrent(scope, current)) {
          try { sendWsJson(client, {
            type: 'submit-prompt-status', id: sessionId, clientMessageId: publicId || '',
            status: safeInvalid.status, signal: safeInvalid.signal, reason: safeInvalid.reason,
            source: safeInvalid.source, code: safeInvalid.code || '', retryable: false,
            ...(safeInvalid.message ? { message: safeInvalid.message } : {}),
          }); } catch { reportFailure(scope, 'validation_reply', 'socket_write_failed'); }
        } else replyRefusal(scope, current, client, 'validation_reply', sessionId, publicId, safeInvalid);
      }
      if (transportKind === 'http' && requestCurrent(scope, current)) {
        let replyContext = null;
        try { replyContext = await freshContext(client, null); } catch { replyContext = null; }
        if (!scope.isCurrent()) return denial('remote_command_auth_unavailable');
        if (!replyContext?.ok) return denial(replyContext?.code || 'unauthorized', replyContext?.status || 401);
      }
      return safeInvalid;
    }
    const admission = makeAdmission({ scope, current, freshContext, authState, sessionId, text, options });
    let admitted;
    try {
      admitted = await promptAdmissionTrace.time('admission', () => admission.submit(client, sessionId, text, options));
    } catch {
      admitted = { response: denial('remote_command_unresolved'), admission: null };
    }
    const registry = registryFor(scope.databaseHandle);
    let job = null;
    const committed = getCommittedRootAdmission(admitted?.admission);
    if (committed && committed.databaseHandle === scope.databaseHandle
        && committed.instanceId === scope.instanceId && committed.isCurrent()) {
      const receiptId = committed.metadata.receiptId;
      job = registry.get(receiptId) || null;
      if (!job) {
        const observerRegistry = observerRegistryFor(scope.databaseHandle);
        const rememberObserverLifetime = (lifetime) => {
          if (lifetime.sessionId === committed.metadata.sessionId
              && lifetime.parentReceiptId === committed.metadata.receiptId
              && lifetime.databaseHandle === scope.databaseHandle && lifetime.instanceId === scope.instanceId) {
            observerRegistry.set(committed.metadata.receiptId, lifetime);
          }
        };
        const driver = rootJobDriver({ scope, admissionHandle: admitted.admission,
          originalAuth: authState.auth, transport: transportMetadata(authState.auth, scope.instanceId),
          transportKind, committed, rememberObserverLifetime,
          originStamp: options && options.originStamp !== undefined ? options.originStamp : null }); // the relayed frame's stamp, honoured only over the machine-principal link it arrived on
        if (driver) {
          job = {
            receiptId, sessionId: committed.metadata.sessionId, publicId,
            expiresAt: committed.metadata.expiresAt, scope, selector: committed.selector,
            admissionHandle: admitted.admission,
            source: committed.metadata.source,
            driver, writeActive: true, autoPending: true, inFlight: false, lastResult: null,
          };
          registry.set(receiptId, job);
        } else {
          // criterion 4: a committed admission whose delivery facade cannot be
          // registered is a typed handoff failure, never a silent acceptance. The
          // committed historical record is left exactly as it is.
          reportFailure(scope, 'driver_registration', 'root_driver_registration_unavailable');
          admitted = { ...admitted, response: { ...denial('root_driver_registration_unavailable', 503),
            recoveryAction: 'resend',
            message: 'CTM saved your prompt but could not start delivery. Resend to try again.',
          } };
        }
      }
      if (job) {
        // Registration precedes any reply authorization. Accepted work remains independent
        // when the original UI credential expires before its response can be published.
        const firstDrive = driveJob(registry, job, false);
        void firstDrive.catch(() => reportFailure(scope, 'drive', 'unexpected_failure'));
      }
    } else if (admitted?.response?.ok === true) {
      // A cached parent is not a process-local write marker. Never adopt it after
      // restart, and never answer with its cached acceptance: a reply is truthful
      // only when this process holds the job, or when a scoped read proves what
      // actually happened to the prompt.
      let context = null;
      let contextFailed = false;
      try { context = await freshContext(client, null); }
      catch { contextFailed = true; }
      if (!contextFailed && (!context?.ok || !requestCurrent(scope, current))) contextFailed = true;
      if (contextFailed) {
        // criterion 4: no current authority and no proof -- refuse, never
        // fall through to the cached `received`/`accepted` response.
        reportFailure(scope, 'replay_recovery', 'root_replay_context_unavailable');
        return denial(context?.code || 'remote_command_auth_unavailable', context?.status || 503);
      }
      const receiptId = remoteCommandStore.remoteCommandReceiptId(context.namespace.namespaceHash, publicId);
      const resident = registry.get(receiptId);
      let requestedIntentHash = '';
      try {
        const intentHandle = rootPromptIntent.captureRootPromptIntent({
          sessionId, text, source: options.source, attachments: options.attachments,
        }, { maxPromptBytes });
        requestedIntentHash = intentHandle.body.intent_hash;
      } catch { requestedIntentHash = ''; reportFailure(scope, 'replay_recovery', 'root_replay_intent_unavailable'); }
      const residentProof = resident && getCommittedRootAdmission(resident.admissionHandle);
      if (resident?.writeActive && now() < resident.expiresAt && resident.scope.isCurrent()
          && residentProof?.selector?.sessionId === sessionId
          && residentProof.selector.namespaceHash === context.namespace.namespaceHash
          && residentProof.selector.intentHash === requestedIntentHash) {
        // A same-id manual retry with a live local job keeps the existing child
        // selection semantics; no read evidence is consulted for it.
        job = resident;
        const retry = driveJob(registry, resident, false);
        void retry.catch(() => reportFailure(scope, 'drive', 'unexpected_failure'));
      } else {
        // criterion 3: the delivery permission is gone (restart, lost
        // registry). Ask the scoped store what the prompt's own receipts prove --
        // authenticated namespace + session + command id + a freshly captured
        // intent hash -- and recheck the request scope after every await.
        let snapshot = null;
        let readFailed = false;
        try {
          snapshot = await runReadPoolOp('getLatestRootJobDeliveryReceipt', {
            dbPath: scope.dbPath,
            selector: {
              namespaceHash: context.namespace.namespaceHash, commandId: publicId,
              instanceId: scope.instanceId, sessionId, intentHash: requestedIntentHash,
            },
          }, { telemetryReason: 'root-prompt-replay-recovery' });
        } catch { readFailed = true; }
        if (!requestCurrent(scope, current)) return denial('remote_command_auth_unavailable');
        if (readFailed) reportFailure(scope, 'replay_recovery', 'root_delivery_replay_unavailable');
        const proof = classifyReplayRecovery(readFailed ? null : snapshot);
        if (proof.deliveryState === 'sent') {
          // Read evidence proves the prompt was already delivered: report the
          // recorded sent signal as a duplicate. No new delivery, no new
          // authority, and the preserved row is not downgraded.
          admitted = { ...admitted, response: {
            ok: true, status: proof.terminalStatus, duplicate: true,
            source: options.source || 'web',
          } };
        } else if (proof.deliveryState === 'delivering') { // (D1): a completed ok child is delivering, never a false review -- the read-only durable check and outcome live in lib/root-prompt-delivery-evidence.js.
          const applied = await applyReplayDeliveringEvidence({ admitted, sessionId, text, receiptId, snapshot, scope, current, reportFailure, requestCurrent, source: options.source || 'web', confirmDurablePrompt, storeStatus });
          if (applied.denied) return denial('remote_command_auth_unavailable');
          admitted = applied.admitted;
        } else {
          const action = proof.recoveryAction === 'resend' ? 'resend' : 'review';
          const status = action === 'resend' ? 'needs_attention' : 'blocked';
          const details = {
            reason: proof.reason || 'root_job_unresolved', retryable: false,
            recoveryAction: action,
            message: action === 'resend' ? RESEND_MESSAGE : REVIEW_MESSAGE,
            source: options.source || 'web',
          };
          reportFailure(scope, 'replay_recovery', 'root_job_unresolved');
          try {
            await storeStatus(sessionId, receiptId, status, details);
          } catch { reportFailure(scope, 'proof_loss_status', 'status_write_failed'); }
          if (!requestCurrent(scope, current)) return denial('remote_command_auth_unavailable');
          admitted = { ...admitted, response: {
            ok: false, status, code: 'root_job_unresolved', httpStatus: 409,
            reason: details.reason, message: details.message, retryable: false,
            recoveryAction: action, source: details.source,
          } };
        }
      }
    }

    if (!scope.isCurrent()) return denial('remote_command_auth_unavailable');
    if (transportKind === 'http' && requestCurrent(scope, current)) {
      let replyContext = null;
      try { replyContext = await freshContext(client, authState.namespace); } catch { replyContext = null; }
      if (!scope.isCurrent()) return denial('remote_command_auth_unavailable');
      if (!replyContext?.ok) return denial(replyContext?.code || 'unauthorized', replyContext?.status || 401);
    }

    const committedSource = getCommittedRootAdmission(admitted?.admission)?.metadata.source;
    const safe = safeResult(admitted?.response, publicId, sessionId, committedSource || options.source || 'unknown');
    if (transportKind === 'ws' && requestCurrent(scope, current)) {
      let replyContext = null;
      try { replyContext = await freshContext(client, authState.namespace); } catch { replyContext = null; }
      if (replyContext?.ok && requestCurrent(scope, current)) {
        const frame = {
          type: 'submit-prompt-status', id: sessionId, clientMessageId: publicId,
          status: safe.status, signal: safe.signal, reason: safe.reason, source: safe.source,
          code: safe.code || '', retryable: safe.retryable === true,
          recoveryAction: safe.recoveryAction || 'none',
          ...(safe.message ? { message: safe.message } : {}),
        };
        try { sendWsJson(client, frame); } catch { reportFailure(scope, 'status_reply', 'socket_write_failed'); }
      } else replyRefusal(scope, current, client, 'status_reply', sessionId, publicId, safe);
    }
    return safe;
  }

  function submitWs(ws, sessionId, text, options = {}) {
    const authReference = ws?.auth;
    const current = () => ws?.readyState === 1 && ws?.auth === authReference;
    return promptAdmissionTrace.run({ sessionId, source: options.source, transport: 'ws', receivedAt: options.wsReceivedAt },
      () => submit({ client: ws, sessionId, text, options, transportKind: 'ws',
        current, req: null, url: null }));
  }

  function submitHttp(req, url, sessionId, options = {}) {
    const state = options.scopeHandle && httpRequestScopes.get(options.scopeHandle);
    if (!state || state.req !== req || state.response !== options.response) {
      return Promise.resolve(denial('remote_command_auth_unavailable'));
    }
    const expectedPath = `/api/sessions/${encodeURIComponent(String(sessionId || ''))}/submit-prompt`;
    if (state.originalMethod !== 'POST' || state.url.pathname !== expectedPath
        || url?.pathname !== state.url.pathname || url?.search !== state.url.search) {
      return Promise.resolve(denial('invalid_request', 400));
    }
    return promptAdmissionTrace.run({ sessionId, source: options.source, transport: 'http' },
      () => submit({ client: req, sessionId, text: options.text, options,
        transportKind: 'http', req, url: state.url, current: state.current, operationScope: state.scope }));
  }

  function captureHttpScope(req, url, response) {
    let capturedUrl;
    let scope;
    try {
      capturedUrl = new URL(url.href);
      scope = commandRuntime.captureRootPromptCoordinator();
    } catch { return null; }
    if (!scope) return null;
    const originalMethod = String(req?.method || '');
    const originalRequestUrl = `${capturedUrl.pathname}${capturedUrl.search}`;
    const originalSocket = req?.socket || null;
    const socketCurrent = () => originalSocket
      ? req?.socket === originalSocket && originalSocket.destroyed !== true
      : req?.socket == null;
    const current = () => originalMethod === 'POST' && req?.method === originalMethod
      && String(req?.url || originalRequestUrl) === originalRequestUrl
      // IncomingMessage may be destroyed by normal stream auto-destruction after body EOF.
      && req?.aborted !== true && !(req?.destroyed === true && req?.complete !== true)
      && socketCurrent()
      && response?.destroyed !== true && response?.writableEnded !== true;
    const handle = Object.freeze({});
    httpRequestScopes.set(handle, { req, response, url: capturedUrl, originalMethod, scope, current });
    return handle;
  }

  async function reconcileMissingMarkers({ sessionId = '', databaseHandle = null, instanceId = null, scope: capturedScope = null } = {}) {
    const scope = capturedScope || commandRuntime.captureRootPromptCoordinator();
    if (!scope || (databaseHandle && scope.databaseHandle !== databaseHandle)
        || (instanceId && scope.instanceId !== instanceId) || !scope.isCurrent()) return 0;
    scopeCorrelation.set(scope, { sessionId: safeDiagnosticId(sessionId) });
    let rows;
    // this module's read of the session's remote submissions runs on the
    // read POOL, never on the main handle. reconcileMissingMarkers is reached
    // from the session-create path, i.e. inside the request zone, where a
    // synchronous main-DB read trips the request-zone guard in `throw` mode and
    // the catch below silently drops the reconcile (observed as
    // CTM_MAIN_DB_REQUEST_FORBIDDEN). The same op and payload shape the created-
    // record proof above already uses keeps this read off the request thread.
    try {
      rows = await runReadPoolOp('listRemoteSubmissions', {
        dbPath: scope.dbPath,
        options: { sessionId, limit: 200 },
      }, { telemetryReason: 'root-prompt-reconcile-markers' });
    } catch {
      // REPORT: a failed read leaves the session's root-prompt markers
      // unreconciled. Nothing is returned to the request from here, so this is
      // a recorded, non-fatal degradation — the caller still gets 0.
      reportFailure(scope, 'missing_marker_reconcile', 'read_failed');
      return 0;
    }
    if (!scope.isCurrent()) return 0;
    return reconcileRows(rows, scope);
  }

  async function reconcileRows(rows, scope) {
    if (!scope || typeof scope.isCurrent !== 'function' || !scope.isCurrent()) return 0;
    const registry = registryFor(scope.databaseHandle);
    const escalated = [];
    for (const row of (Array.isArray(rows) ? rows : [])) {
      if (!row || row.message_type !== ROOT_PROMPT_ACTION || TERMINAL_STATUSES.has(row.status)) continue;
      if (row.status === 'needs_attention'
          && ['root_job_unresolved', 'root_delivery_expired'].includes(row.result?.reason)) continue;
      if (Array.from(registry.values()).some(job => job.writeActive && now() < job.expiresAt
          && job.scope.isCurrent()
          && (job.receiptId === row.message_id || job.publicId === row.message_id))) continue;
      // (a read never demotes). Two of the DELIVERY's own facts, never a guess from the
      // row, decide whether this candidate is one CTM has already lost:
      //   1. a lifetime this process registered for this very row (the observer's own permit) is
      //      still current -- the observer that owns the row has not stopped, so it is NOT
      //      unresolved. The check is pure: the lifetime is read, never consumed (the observer
      //      still needs it) and never re-minted from a read path.
      //   2. the row is still inside the observation window and holds a pre-acknowledgement
      //      status -- the prompt was typed and is being confirmed.
      // Past the window with no current lifetime today's escalation stands unchanged: a bare
      // durable row proves nothing, and no read-pool op can resolve the parent/latest receipts or
      // the submitted text from a row's receipt id alone (getLatestRootJobDeliveryReceipt's
      // selector needs namespaceHash/commandId/intentHash, which the row does not carry), so no
      // evidence step is invented here -- the sweep still refuses to promote on a guess.
      const observerLifetime = observerRegistryFor(scope.databaseHandle).get(row.message_id);
      if (isRootDeliveryJobLifetimeCurrent(observerLifetime, row.session_id, row.message_id)) continue;
      if (isPreAcknowledgementStatus(row.status) && withinObservationHorizon(row, now())) continue;
      if (!scope.isCurrent()) break;
      const details = {
        reason: 'root_job_unresolved', retryable: false,
        // criterion 7: a missing process-local marker is not proof that the
        // prompt was never sent (a restart can lose the marker after delivery).
        // Only a scoped no-effect certificate would justify "resend"; none is
        // reachable from a bare durable row, so the action is review.
        recoveryAction: 'review',
        message: REVIEW_MESSAGE,
        source: row.result?.source || 'web',
      };
      try {
        await markUnresolved(scope.databaseHandle, row, details);
        if (!scope.isCurrent()) break;
        escalated.push({
          ...row,
          status: 'needs_attention',
          result: {
            ...(row.result && typeof row.result === 'object' ? row.result : {}),
            ...details,
          },
        });
      } catch { reportFailure(scope, 'missing_marker_status', 'status_write_failed'); }
    }
    return escalated;
  }

  async function drivePendingForSession(sessionId, trigger = 'ready') {
    const id = String(sessionId || '').trim();
    if (!id) return { driven: 0, escalated: 0 };
    const scope = commandRuntime.captureRootPromptCoordinator();
    if (!scope || !scope.isCurrent()) return { driven: 0, escalated: 0 };
    scopeCorrelation.set(scope, { sessionId: safeDiagnosticId(id) });
    const registry = registryFor(scope.databaseHandle);
    const inFlight = sessionDrains.get(scope.databaseHandle) || new Set();
    if (!sessionDrains.has(scope.databaseHandle)) sessionDrains.set(scope.databaseHandle, inFlight);
    if (inFlight.has(id)) return { driven: 0, escalated: 0 };
    inFlight.add(id);
    let driven = 0;
    try {
      const escalatedRows = await reconcileMissingMarkers({ sessionId: id,
        databaseHandle: scope.databaseHandle, instanceId: scope.instanceId });
      const escalated = Array.isArray(escalatedRows) ? escalatedRows.length : 0;
      if (!scope.isCurrent()) return { driven, escalated };
      for (const job of registry.values()) {
        if (job.sessionId !== id || !job.writeActive || !job.autoPending || job.inFlight) continue;
        if (now() >= job.expiresAt) {
          retire(registry, job);
          try {
            await storeStatus(job.sessionId, job.receiptId, 'needs_attention', {
              reason: 'root_delivery_expired', retryable: false,
              recoveryAction: 'review',
              message: 'The desktop delivery permission expired before CTM could confirm this delivery. Review the submission before resending.',
            });
          } catch { reportFailure(job.scope, 'expiry_status', 'status_write_failed'); }
          continue;
        }
        if (!scope.isCurrent()) break;
        driven += 1;
        const result = await driveJob(registry, job, true);
        const blocker = result?.code || result?.error;
        if (result?.retryable === true && PREFLIGHT_RETRYABLE.has(blocker) && job.autoPending) {
          try { markDirty?.(id, blocker, trigger); }
          catch { reportFailure(job.scope, 'schedule_retry', 'dirty_schedule_failed'); }
        }
      }
      return { driven, escalated };
    } finally {
      inFlight.delete(id);
    }
  }

  function hasPendingForSession(sessionId) {
    const id = String(sessionId || '').trim();
    const scope = commandRuntime.captureRootPromptCoordinator();
    if (!id || !scope || !scope.isCurrent()) return false;
    return Array.from(registryFor(scope.databaseHandle).values())
      .some(job => job.sessionId === id && job.writeActive);
  }

  function takeReadOnlyLifetime(sessionId, parentReceiptId) {
    const scope = commandRuntime.captureRootPromptCoordinator();
    if (!scope || !scope.isCurrent()) return null;
    const registry = observerRegistryFor(scope.databaseHandle);
    const lifetime = registry.get(parentReceiptId);
    if (!lifetime) return null;
    registry.delete(parentReceiptId);
    return isRootDeliveryJobLifetimeCurrent(lifetime, sessionId, parentReceiptId)
      && lifetime.databaseHandle === scope.databaseHandle
      && lifetime.instanceId === scope.instanceId ? lifetime : null;
  }

  function releaseReadOnlyLifetime(parentReceiptId, lifetime) {
    if (!lifetime || typeof lifetime !== 'object' || typeof parentReceiptId !== 'string') return false;
    const registry = observerLifetimes.get(lifetime.databaseHandle);
    if (!registry || registry.get(parentReceiptId) !== lifetime) return false;
    registry.delete(parentReceiptId);
    return true;
  }

  return Object.freeze({ submitWs, submitHttp, captureHttpScope, drivePendingForSession, reconcileMissingMarkers,
    reconcileRows, hasPendingForSession, takeReadOnlyLifetime, releaseReadOnlyLifetime });
}

module.exports = { createRootPromptFlow };
