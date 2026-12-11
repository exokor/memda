'use strict';

const crypto = require('node:crypto');
const remoteCommandStore = require('./remote-command-store');
const rootPromptIntent = require('./root-prompt-intent');
const { getCommittedRootAdmission } = require('./root-prompt-admission');
const { selectRootDeliveryAttempt } = require('./root-delivery-selection');
const { ROOT_DELIVERY_ACTION } = require('./remote-command-purpose');

const permits = new WeakMap();
const permitStates = new WeakMap();
const writes = new WeakMap();
const jobLifetimes = new WeakMap();
const lifetimeStates = new WeakMap();
const retiredJobs = new WeakSet();
const retiredTargets = new WeakSet();
const PREFLIGHT = new Set([
  'session_not_live', 'session_input_in_flight', 'session_resume_not_ready',
  'session_waiting_for_approval', 'command_deferred_until_idle', 'dsh_turn_in_flight',
  'lead_model_switching',
  // The agent TUI has not drawn its
  // composer yet. Same ownership-transient class as the reasons above -- nothing was written to
  // the PTY, so the job is held autoPending and re-driven on the ready transition. Listed here so
  // the runtime hands the verdict through as `preflight_no_effect` evidence instead of flattening
  // it into the non-retryable `root_delivery_preflight_unavailable`.
  'provider_not_ready',
]);
const TRANSIENT = new Set(['session_input_in_flight', 'session_resume_not_ready', 'command_deferred_until_idle', 'dsh_turn_in_flight', 'lead_model_switching', 'provider_not_ready']);

function unavailable(code = 'root_job_unavailable', retryable = false) {
  return Object.freeze({ ok: false, error: code, code, retryable });
}

function sameMetadata(actual, expected) {
  return !!actual && actual.receiptId === expected.receiptId
    && actual.namespaceHash === expected.namespaceHash && actual.commandId === expected.commandId
    && actual.instanceId === expected.instanceId && actual.sessionId === expected.sessionId
    && actual.intentHash === expected.intentHash && actual.textHash === expected.textHash
    && actual.textBytes === expected.textBytes && actual.source === expected.source
    && actual.createdAt === expected.createdAt
    && actual.expiresAt === expected.expiresAt
    && Number.isSafeInteger(actual.attempts) && actual.attempts >= 0
    && typeof actual.status === 'string';
}

function cleanDeliveryResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'root_delivery_failed', retryable: false };
  const clean = { ...value };
  delete clean.delivery_evidence;
  if (clean.result && typeof clean.result === 'object' && !Array.isArray(clean.result)) {
    clean.result = { ...clean.result };
    delete clean.result.delivery_evidence;
  }
  return clean;
}

function createRootDeliveryRuntime(deps = {}) {
  const {
    coordinator, readLatestDelivery, readJobText, preflight, buildWritePayload,
    deliverTerminal, isDeliveryCurrent = () => true, now = Date.now,
    reportDiagnostic = () => {},
  } = deps;
  const required = { 'coordinator.execute': coordinator?.execute, readLatestDelivery, readJobText,
    preflight, buildWritePayload, deliverTerminal };
  for (const [name, callback] of Object.entries(required)) {
    if (typeof callback !== 'function') throw new TypeError(`Root delivery runtime requires ${name}`);
  }

  // One bounded diagnostic per rejected handoff stage. `phase` is the exact
  // stage the driver gave up at and `code` is a static, non-parameterized token --
  // no prompt text, attachment, auth fact, path, receipt id, or raw exception text
  // ever rides along, and a throwing sink can never change an outcome.
  const report = (phase, code) => {
    if (typeof reportDiagnostic !== 'function') return;
    try { reportDiagnostic(Object.freeze({ phase, code })); return true; }
    catch { return false; } // Diagnostics are advisory; their failure cannot change delivery.
  };

  async function drive(admissionHandle, { automatic = false, nowMs = now() } = {}) {
    const committed = getCommittedRootAdmission(admissionHandle);
    if (!committed || typeof committed.isCurrent !== 'function' || !committed.selector
        || !committed.metadata || !committed.target || typeof committed.target.isCurrent !== 'function') {
      report('admission_metadata', 'root_admission_metadata_unavailable');
      return unavailable();
    }
    const intent = rootPromptIntent.getCapturedRootPromptIntent(committed.intentHandle);
    const parent = committed.metadata;
    const deliveryCurrent = () => {
      try { return isDeliveryCurrent(admissionHandle, parent) === true; } catch { return false; }
    };
    if (!intent || intent.sessionId !== parent.sessionId || intent.source !== parent.source
        || !committed.isCurrent()) {
      retiredJobs.add(admissionHandle);
      report('admission_metadata', 'root_admission_metadata_unavailable');
      return unavailable();
    }
    if (!deliveryCurrent()) return unavailable('root_delivery_expired');
    if (retiredJobs.has(admissionHandle)) return unavailable();
    const stillJobCurrent = () => {
      if (retiredJobs.has(admissionHandle)) return false;
      let current = false;
      try {
        const candidate = rootPromptIntent.getCapturedRootPromptIntent(committed.intentHandle);
        current = committed.isCurrent() === true && candidate === intent
          && candidate.sessionId === parent.sessionId && candidate.source === parent.source
          && candidate.text === intent.text;
      } catch { current = false; }
      if (!current) retiredJobs.add(admissionHandle);
      return current;
    };
    const stillTargetCurrent = () => {
      if (!stillJobCurrent()) return false;
      let current = false;
      try { current = committed.target.isCurrent() === true; } catch { current = false; }
      if (!current) {
        retiredTargets.add(admissionHandle);
        retiredJobs.add(admissionHandle);
      }
      return current;
    };
    const selector = committed.selector;
    let snapshot;
    try { snapshot = await readLatestDelivery(selector); } catch {
      report('delivery_snapshot', 'root_delivery_snapshot_unavailable');
      return unavailable();
    }
    if (!stillJobCurrent()) return unavailable();
    if (!deliveryCurrent()) return unavailable('root_delivery_expired');
    if (!snapshot || !snapshot.parent || !sameMetadata(snapshot.parent, parent)) {
      report('delivery_snapshot', 'root_delivery_snapshot_unavailable');
      return unavailable();
    }
    const selected = selectRootDeliveryAttempt(snapshot, { automatic, nowMs });
    if (!selected?.ok) {
      report('delivery_selection', 'root_delivery_selection_refused');
      return selected || unavailable();
    }

    let workerResult;
    try { workerResult = await readJobText(selector, parent.textBytes); } catch {
      report('delivery_text', 'root_delivery_text_unavailable');
      return unavailable();
    }
    if (!stillJobCurrent()) return unavailable();
    if (!deliveryCurrent()) return unavailable('root_delivery_expired');
    const buffer = workerResult?.__resultBuffer;
    const metadata = workerResult?.__resultMetadata;
    if (!Buffer.isBuffer(buffer) || !sameMetadata(metadata, parent) || buffer.byteLength !== parent.textBytes
        || crypto.createHash('sha256').update(buffer).digest('hex') !== parent.textHash
        || !buffer.equals(Buffer.from(intent.text, 'utf8'))) {
      report('delivery_text', 'root_delivery_text_unavailable');
      return unavailable();
    }
    const text = buffer.toString('utf8');

    const expectedChildId = remoteCommandStore.remoteCommandReceiptId(selector.namespaceHash, selected.commandId);
    const authorize = async () => stillJobCurrent() && deliveryCurrent()
      ? { ok: true } : { ok: false, code: 'remote_command_auth_unavailable', status: 503 };
    let issuedPermit = null;
    let result;
    try {
      result = await coordinator.execute({
        namespace: Object.freeze({ instanceId: parent.instanceId, namespaceHash: selector.namespaceHash }),
        message: { id: selected.commandId, type: ROOT_DELIVERY_ACTION, version: 1, body: selected.body },
        authorize,
        dispatch: async (message) => {
          if (message?.id !== expectedChildId || message?.type !== ROOT_DELIVERY_ACTION || message?.version !== 1
              || !message.body || JSON.stringify(message.body) !== JSON.stringify(selected.body)) {
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable();
          }
          if (!stillJobCurrent()) return unavailable();
          let blocker;
          try { blocker = preflight(parent.sessionId, committed.target.session, text); } catch {
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable('root_delivery_preflight_unavailable');
          }
          if (blocker && typeof blocker?.then === 'function') {
            // A promise violates the synchronous preflight contract; consume either settlement without exposing it.
            void Promise.resolve(blocker).then(() => false, () => false);
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable('root_delivery_preflight_unavailable');
          }
          if (blocker !== null) {
            if (!blocker || typeof blocker !== 'object' || Array.isArray(blocker)
                || blocker.ok !== false || !PREFLIGHT.has(blocker.error)) {
              report('delivery_dispatch', 'root_delivery_dispatch_failed');
              return unavailable('root_delivery_preflight_unavailable');
            }
            const blockerCode = blocker.error;
            return { ok: false, error: blockerCode, retryable: TRANSIENT.has(blockerCode), delivery_evidence: {
              version: 1, kind: 'preflight_no_effect', parent_receipt_id: parent.receiptId,
              intent_hash: parent.intentHash, text_hash: parent.textHash, session_id: parent.sessionId,
              delivery_sequence: selected.sequence, blocker: blockerCode,
            } };
          }
          if (!deliveryCurrent()) return unavailable('root_delivery_expired');
          if (!stillTargetCurrent()) {
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable('terminal_target_replaced');
          }
          let payload;
          try { payload = buildWritePayload(committed.target.session, text); } catch {
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable('root_delivery_payload_unavailable');
          }
          if (payload && typeof payload?.then === 'function') {
            // Payload construction is synchronous by contract; consume async contract violations safely.
            void Promise.resolve(payload).then(() => false, () => false);
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable('root_delivery_payload_unavailable');
          }
          if (typeof payload !== 'string' || !payload || !stillJobCurrent()) {
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable('root_delivery_payload_unavailable');
          }
          if (!stillTargetCurrent()) {
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return unavailable('terminal_target_replaced');
          }
          const permit = Object.freeze({});
          const permitState = { admissionHandle, committed, target: committed.target, parent, deliveryCurrent,
            text, payload, active: true, phase: 'text', pending: null };
          const permitRecord = Object.freeze({ target: committed.target, sessionId: parent.sessionId,
            parentReceiptId: parent.receiptId, source: intent.source,
            isCurrent: () => currentPermit(permitState) });
          permits.set(permit, permitRecord);
          permitStates.set(permit, permitState);
          issuedPermit = permit;
          let delivered;
          try {
            delivered = await deliverTerminal({ permit, target: committed.target, sessionId: parent.sessionId,
              text, submissionId: parent.receiptId, source: intent.source,
              attachments: intent.attachments });
          } catch {
            report('delivery_dispatch', 'root_delivery_dispatch_failed');
            return { ok: false, error: 'root_delivery_failed', retryable: false };
          }
          if (!deliveryCurrent()) return unavailable('root_delivery_expired');
          return cleanDeliveryResult(delivered);
        },
      });
    } catch {
      report('delivery_dispatch', 'root_delivery_dispatch_failed');
      result = unavailable('remote_command_unresolved');
    }
    finally {
      if (issuedPermit) retirePermit(issuedPermit);
    }
    if (retiredTargets.has(admissionHandle)) return unavailable('terminal_target_replaced');
    if (!stillJobCurrent()) return unavailable();
    if (!deliveryCurrent()) return unavailable('root_delivery_expired');
    return result;
  }

  return Object.freeze({ drive });
}

function retirePermit(permit) {
  const record = permitStates.get(permit);
  if (!record) return false;
  record.active = false;
  if (record.pending) {
    const writeRecord = writes.get(record.pending);
    if (writeRecord) writeRecord.active = false;
    record.pending = null;
  }
  return true;
}

function currentPermit(record) {
  if (!record?.active || retiredJobs.has(record.admissionHandle)) return false;
  let deliveryCurrent = false;
  try { deliveryCurrent = record.deliveryCurrent() === true; } catch { deliveryCurrent = false; }
  if (!deliveryCurrent) {
    record.active = false;
    if (record.pending) {
      const pending = writes.get(record.pending);
      if (pending) pending.active = false;
      record.pending = null;
    }
    return false;
  }
  let jobCurrent = false;
  let targetCurrent = false;
  try { jobCurrent = record.committed.isCurrent() === true; } catch { jobCurrent = false; }
  if (!jobCurrent) {
    retiredJobs.add(record.admissionHandle);
    record.active = false;
    return false;
  }
  try { targetCurrent = record.target.isCurrent() === true; } catch { targetCurrent = false; }
  if (!targetCurrent) {
    retiredTargets.add(record.admissionHandle);
    retiredJobs.add(record.admissionHandle);
    record.active = false;
  }
  return targetCurrent;
}

function getRootDeliveryPermit(handle) {
  if (!handle || typeof handle !== 'object') return null;
  return permits.get(handle) || null;
}

function getRootDeliveryJobLifetime(handle) {
  const state = handle && typeof handle === 'object' ? permitStates.get(handle) : null;
  if (!state || !state.committed || !state.parent || !state.target) return null;
  let lifetime = jobLifetimes.get(handle);
  if (lifetime) return lifetime;
  const lifetimeState = { retired: false };
  const current = () => {
    if (lifetimeState.retired) return false;
    let jobCurrent = false;
    let targetCurrent = false;
    try { jobCurrent = state.committed.isCurrent() === true; } catch { jobCurrent = false; }
    try { targetCurrent = state.target.isCurrent() === true; } catch { targetCurrent = false; }
    if (!jobCurrent || !targetCurrent || retiredJobs.has(state.admissionHandle)
        || retiredTargets.has(state.admissionHandle)) {
      lifetimeState.retired = true;
      retiredJobs.add(state.admissionHandle);
      if (!targetCurrent) retiredTargets.add(state.admissionHandle);
      return false;
    }
    return true;
  };
  // A pure-read breakdown of WHY the
  // lifetime is or is not current, for the observer's stopped diagnostic. It never sets
  // `lifetimeState.retired` and never adds to `retiredJobs`/`retiredTargets`, so explaining a live
  // job cannot retire it -- the observer keeps writing afterwards.
  const explain = () => {
    let committed = false;
    try { committed = state.committed.isCurrent() === true; } catch { committed = false; }
    let target = null;
    try { target = typeof state.target.explain === 'function' ? state.target.explain() : null; } catch { target = null; }
    return Object.freeze({
      retired: lifetimeState.retired === true,
      committed,
      targetSession: !!(target && target.session === true),
      targetProcess: !!(target && target.process === true),
      targetGeneration: !!(target && target.generation === true),
      retiredJob: retiredJobs.has(state.admissionHandle),
      retiredTarget: retiredTargets.has(state.admissionHandle),
    });
  };
  lifetime = Object.freeze({
    databaseHandle: state.committed.databaseHandle,
    instanceId: state.committed.instanceId,
    session: state.target.session,
    sessionId: state.parent.sessionId,
    parentReceiptId: state.parent.receiptId,
    isCurrent: current,
    explain,
  });
  jobLifetimes.set(handle, lifetime);
  lifetimeStates.set(lifetime, lifetimeState);
  return lifetime;
}

function isRootDeliveryJobLifetimeCurrent(lifetime, sessionId, receiptId) {
  if (!lifetime || typeof lifetime !== 'object' || !lifetimeStates.has(lifetime)
      || lifetime.sessionId !== sessionId || lifetime.parentReceiptId !== receiptId) return false;
  try { return lifetime.isCurrent() === true; } catch { return false; }
}

function beginRootDeliveryWrite(handle, payload) {
  const record = handle && typeof handle === 'object' ? permitStates.get(handle) : null;
  if (!record || !currentPermit(record) || record.pending || typeof payload !== 'string') return null;
  const expected = record.phase === 'text' ? record.payload : record.phase === 'enter' ? '\r' : null;
  if (payload !== expected) return null;
  const writeHandle = Object.freeze({});
  const writeRecord = { permit: handle, record, payload, phase: record.phase, active: true };
  writes.set(writeHandle, writeRecord);
  record.pending = writeHandle;
  return writeHandle;
}

function isRootDeliveryWriteCurrent(writeHandle, sessionId, session, payload) {
  if (!writeHandle || typeof writeHandle !== 'object') return false;
  const write = writes.get(writeHandle);
  if (!write || !write.active || write.record.pending !== writeHandle || sessionId !== write.record.parent.sessionId
      || session !== write.record.target.session || payload !== write.payload || !currentPermit(write.record)) return false;
  return true;
}

function finishRootDeliveryWrite(writeHandle, accepted) {
  if (!writeHandle || typeof writeHandle !== 'object') return false;
  const write = writes.get(writeHandle);
  if (!write || !write.active || write.record.pending !== writeHandle) return false;
  write.active = false;
  write.record.pending = null;
  if (!currentPermit(write.record) || accepted !== true) {
    retirePermit(write.permit);
    return false;
  }
  if (write.phase === 'text') write.record.phase = 'enter';
  else retirePermit(write.permit);
  return true;
}

module.exports = { createRootDeliveryRuntime, getRootDeliveryPermit, beginRootDeliveryWrite,
  isRootDeliveryWriteCurrent, finishRootDeliveryWrite, getRootDeliveryJobLifetime,
  isRootDeliveryJobLifetimeCurrent };
