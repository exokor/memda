'use strict';

const crypto = require('node:crypto');
const agentSessionKernel = require('./agent-session-kernel');
const remoteRelayStore = require('./remote-relay-store');
const remoteCommandStore = require('./remote-command-store');
const { ROOT_PROMPT_ACTION } = require('./remote-command-purpose');
const promptSubmissionContract = require('./prompt-submission-contract');
const rootPromptIntent = require('./root-prompt-intent');
const promptAdmissionTrace = require('./prompt-admission-trace');

const committedAdmissions = new WeakMap();
const HASH_RE = /^[a-f0-9]{64}$/u;
const CANONICAL_READ_ERROR_CODES = new Set([
  'CTM_MAIN_THREAD_WRITE_FORBIDDEN', 'CTM_MAIN_WRITE_ESCAPE', 'SQLITE_READONLY', 'SQLITE_WRITE_LOCK_BUSY',
  'SQLITE_ERROR', 'SQLITE_MISUSE', 'SQLITE_BUSY', 'SQLITE_SCHEMA', 'CTM_MAIN_DB_REQUEST_FORBIDDEN',
]);
const CANONICAL_ERROR_KINDS = new Set(['ReferenceError', 'TypeError', 'RangeError', 'SqliteError', 'Error']);
const CANONICAL_CALLSITE_FILES = new Set([
  'root-prompt-admission.js', 'remote-relay-store.js', 'server.js', 'db.js', 'sqlite-driver.js',
  'domain-schema-init.js', 'domain-split-boot.js', 'domain-db-paths.js', 'domain-writer-router.js',
  'main-db-census.js',
]);
const CANONICAL_SQLITE_FAILURES = new Map([
  ['The database connection is not open', 'connection_not_open'],
  ['This database connection is busy executing a query', 'connection_busy'],
  ['Too few parameter values were provided', 'binding_count_mismatch'],
  ['Too many parameter values were provided', 'binding_count_mismatch'],
]);

function canonicalReadError(error, db) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const errorName = typeof error?.name === 'string' ? error.name : '';
  const kind = CANONICAL_ERROR_KINDS.has(errorName) ? errorName : 'Error';
  let nativeHandleOpen = false;
  let nativeHandleClosed = false;
  try {
    nativeHandleOpen = db?.open === true;
    nativeHandleClosed = db?.open === false;
  } catch { nativeHandleOpen = false; nativeHandleClosed = false; }
  const failureClass = code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN' ? 'request_zone_main_db_forbidden'
    : CANONICAL_SQLITE_FAILURES.get(typeof error?.message === 'string' ? error.message : '');
  let callsite = null;
  for (const line of String(error?.stack || '').split('\n')) {
    const match = line.match(/(?:\(|at )([^()]+\/packages\/ctm\/(?:lib\/)?([^/()]+\.js)):(\d+):\d+\)?$/u);
    if (!match || !CANONICAL_CALLSITE_FILES.has(match[2])) continue;
    callsite = { sourceFile: match[2], sourceLine: Number(match[3]) };
    break;
  }
  return {
    code: CANONICAL_READ_ERROR_CODES.has(code) ? code : 'record_read_failed',
    errorKind: kind,
    nativeHandleOpen,
    nativeHandleClosed,
    ...(failureClass ? { failureClass } : {}),
    ...(callsite ? callsite : {}),
  };
}

function reportDiagnosticSafely(reportDiagnostic, event) {
  if (typeof reportDiagnostic !== 'function') return false;
  try { reportDiagnostic(Object.freeze(event)); return true; }
  catch { return false; }
}

function blocked(code, status = 400) {
  return Object.freeze({ ok: false, code, status });
}

function boundedContextDenial(value) {
  const code = typeof value?.code === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(value.code)
    ? value.code : 'unauthorized';
  const status = Number.isInteger(value?.status) && value.status >= 400 && value.status <= 599 ? value.status : 401;
  return blocked(code, status);
}

function currentIdentity(getDb, getInstanceId, db, instanceId) {
  try { return getDb() === db && getInstanceId() === instanceId; }
  catch { return false; }
}

function sameNamespace(actual, expected, instanceId) {
  return actual && actual.instanceId === instanceId && actual.namespaceHash === expected.namespaceHash;
}

function validateMetadata(metadata, selector, expected) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  if (metadata.receiptId !== expected.receiptId || metadata.namespaceHash !== selector.namespaceHash
      || metadata.commandId !== selector.commandId || metadata.instanceId !== selector.instanceId
      || metadata.sessionId !== selector.sessionId || metadata.intentHash !== selector.intentHash
      || metadata.textHash !== expected.textHash || metadata.textBytes !== expected.textBytes
      || metadata.source !== expected.source
      || !Number.isSafeInteger(metadata.createdAt) || metadata.createdAt < 0
      || metadata.createdAt !== expected.createdAt
      || !Number.isSafeInteger(metadata.expiresAt) || metadata.expiresAt <= metadata.createdAt
      || metadata.expiresAt !== expected.expiresAt
      || !Number.isSafeInteger(metadata.attempts) || metadata.attempts < 0
      || typeof metadata.status !== 'string') return null;
  return Object.freeze({
    receiptId: metadata.receiptId, namespaceHash: metadata.namespaceHash,
    commandId: metadata.commandId, instanceId: metadata.instanceId,
    sessionId: metadata.sessionId, intentHash: metadata.intentHash,
    textHash: metadata.textHash, textBytes: metadata.textBytes,
    source: metadata.source, createdAt: metadata.createdAt,
    expiresAt: metadata.expiresAt,
    attempts: metadata.attempts, status: metadata.status,
  });
}

function createRootPromptAdmission(deps = {}) {
  const {
    coordinator, freshRootPromptContext, getDb, getInstanceId, captureTerminalTarget,
    createSubmissionRecord, recordRuntimeAccepted, readCreatedSubmissionRecord = (db, messageId) =>
      remoteRelayStore.getRemoteSubmission(db, messageId),
    readAcceptedMetadata, reportDiagnostic = () => {}, maxPromptBytes,
  } = deps;
  const required = {
    'coordinator.execute': coordinator?.execute,
    freshRootPromptContext, getDb, getInstanceId, captureTerminalTarget,
    createSubmissionRecord, recordRuntimeAccepted, readAcceptedMetadata,
  };
  for (const [name, callback] of Object.entries(required)) {
    if (typeof callback !== 'function') throw new TypeError(`Root prompt admission requires ${name}`);
  }

  async function submit(client, sessionId, text, options = {}) {
    const publicId = agentSessionKernel.normalizeClientMessageId(options?.clientMessageId);
    if (!publicId) return { response: blocked('client_message_id_required'), admission: null };
    if (publicId.startsWith('remote-v2:')) return { response: blocked('invalid_client_message_id'), admission: null };

    let intentHandle;
    let captured;
    try {
      intentHandle = rootPromptIntent.captureRootPromptIntent({
        sessionId, text, source: options?.source, attachments: options?.attachments,
      }, { maxPromptBytes });
      captured = rootPromptIntent.getCapturedRootPromptIntent(intentHandle);
    } catch (error) {
      const code = error?.code === 'message_required' ? 'message_required'
        : error?.code === 'prompt_too_large' ? 'prompt_too_large' : 'invalid_root_prompt';
      return { response: blocked(code), admission: null };
    }
    if (!captured || !captured.sessionId) return { response: blocked('session_id_required'), admission: null };

    let initialContext;
    try { initialContext = await promptAdmissionTrace.time('auth.initial', () => freshRootPromptContext(client, null)); }
    catch { return { response: blocked('remote_command_auth_unavailable', 503), admission: null }; }
    if (!initialContext?.ok) return { response: boundedContextDenial(initialContext), admission: null };

    let originalDb;
    let instanceId;
    try { originalDb = getDb(); instanceId = getInstanceId(); }
    catch { return { response: blocked('remote_command_auth_unavailable', 503), admission: null }; }
    const namespace = initialContext.namespace;
    if (!originalDb || typeof originalDb.prepare !== 'function' || typeof instanceId !== 'string'
        || !instanceId || !namespace || typeof namespace.namespaceHash !== 'string'
        || !HASH_RE.test(namespace.namespaceHash)
        || namespace.instanceId !== instanceId || initialContext.actualInstanceId !== instanceId) {
      return { response: blocked('remote_command_auth_unavailable', 503), admission: null };
    }
    const pinnedNamespace = Object.freeze({ instanceId, namespaceHash: namespace.namespaceHash });
    const expectedReceiptId = remoteCommandStore.remoteCommandReceiptId(pinnedNamespace.namespaceHash, publicId);
    if (!currentIdentity(getDb, getInstanceId, originalDb, instanceId)) {
      return { response: blocked('remote_command_auth_unavailable', 503), admission: null };
    }

    let target;
    try { target = captureTerminalTarget(captured.sessionId); }
    catch { return { response: blocked('remote_command_auth_unavailable', 503), admission: null };
    }
    if (target?.session?.type === 'memda' || target?.session?.type === 'memda') {
      return { response: blocked('wrong_transport', 409), admission: null };
    }

    const authorize = async () => {
      if (!currentIdentity(getDb, getInstanceId, originalDb, instanceId)) {
        return blocked('remote_command_auth_unavailable', 503);
      }
      let context;
      try { context = await promptAdmissionTrace.time('auth.recheck', () => freshRootPromptContext(client, pinnedNamespace)); }
      catch { context = null; }
      if (!currentIdentity(getDb, getInstanceId, originalDb, instanceId)) {
        return blocked('remote_command_auth_unavailable', 503);
      }
      if (!context?.ok) return boundedContextDenial(context);
      if (context.actualInstanceId !== instanceId || !sameNamespace(context.namespace, pinnedNamespace, instanceId)) {
        return blocked('remote_command_auth_unavailable', 503);
      }
      return { ok: true };
    };

    let didDispatch = false;
    let confirmed = false;
    let expectedJob = null;
    let response;
    try {
      response = await promptAdmissionTrace.time('coordinator', () => coordinator.execute({
        namespace: pinnedNamespace,
        message: { id: publicId, type: ROOT_PROMPT_ACTION, version: 1, body: intentHandle.body },
        authorize,
        dispatch: async (message) => {
          didDispatch = true;
          if (!currentIdentity(getDb, getInstanceId, originalDb, instanceId)) {
            return blocked('remote_command_auth_unavailable', 503);
          }
          const dispatchIntent = rootPromptIntent.getCapturedRootPromptIntent(intentHandle);
          if (!dispatchIntent || dispatchIntent.sessionId !== captured.sessionId
              || dispatchIntent.source !== captured.source || dispatchIntent.text !== captured.text) {
            return blocked('root_prompt_unavailable', 503);
          }
          const privateId = message?.id;
          if (privateId !== expectedReceiptId) return blocked('root_prompt_unavailable', 503);
          let record;
          try {
            record = await promptAdmissionTrace.time('record.create', () => createSubmissionRecord(captured.sessionId, captured.text, {
              messageId: privateId, messageType: ROOT_PROMPT_ACTION, source: captured.source,
            }));
          } catch { throw new Error('root submission record unavailable'); }
          if (!currentIdentity(getDb, getInstanceId, originalDb, instanceId)) return blocked('remote_command_auth_unavailable', 503);
          let confirmedRecord;
          let canonicalReadDiagnostic = null;
          try { confirmedRecord = await promptAdmissionTrace.time('record.confirm', () => readCreatedSubmissionRecord(originalDb, privateId, captured.sessionId)); }
          catch (error) {
            confirmedRecord = null;
            canonicalReadDiagnostic = canonicalReadError(error, originalDb);
          }
          if (!currentIdentity(getDb, getInstanceId, originalDb, instanceId)) {
            return blocked('remote_command_auth_unavailable', 503);
          }
          let returnedRecordConfirmed = false;
          let canonicalRecordConfirmed = false;
          let recordFieldsMatch = false;
          try {
            const expectedRecord = {
              messageId: privateId, sessionId: captured.sessionId,
              messageType: ROOT_PROMPT_ACTION, text: captured.text,
            };
            returnedRecordConfirmed = promptSubmissionContract.isConfirmedSubmissionRecord(record, expectedRecord,
              remoteRelayStore.remoteSubmissionConflict)
            canonicalRecordConfirmed = promptSubmissionContract.isConfirmedSubmissionRecord(confirmedRecord, expectedRecord,
              remoteRelayStore.remoteSubmissionConflict);
          } catch {
            returnedRecordConfirmed = false;
            canonicalRecordConfirmed = false;
          }
          recordFieldsMatch = record?.message_id === confirmedRecord?.message_id
            && record?.session_id === confirmedRecord?.session_id
            && record?.message_type === confirmedRecord?.message_type
            && record?.created_at === confirmedRecord?.created_at
            && record?.expires_at === confirmedRecord?.expires_at
            && record?.text_hash === confirmedRecord?.text_hash;
          if (!returnedRecordConfirmed || !canonicalRecordConfirmed || !recordFieldsMatch) {
            reportDiagnosticSafely(reportDiagnostic, {
              phase: 'canonical_record_proof',
              code: canonicalReadDiagnostic?.code || 'record_proof_mismatch',
              returnedRecordConfirmed,
              canonicalRecordConfirmed,
              recordFieldsMatch,
              ...(canonicalReadDiagnostic ? {
                errorKind: canonicalReadDiagnostic.errorKind,
                nativeHandleOpen: canonicalReadDiagnostic.nativeHandleOpen,
                nativeHandleClosed: canonicalReadDiagnostic.nativeHandleClosed,
                ...(canonicalReadDiagnostic.failureClass ? { failureClass: canonicalReadDiagnostic.failureClass } : {}),
                ...(canonicalReadDiagnostic.sourceFile ? { sourceFile: canonicalReadDiagnostic.sourceFile } : {}),
                ...(canonicalReadDiagnostic.sourceLine ? { sourceLine: canonicalReadDiagnostic.sourceLine } : {}),
              } : {}),
            });
            return promptSubmissionContract.unconfirmedRecordResult();
          }
          const originalCreatedAt = confirmedRecord.created_at;
          const originalExpiresAt = confirmedRecord.expires_at;
          if (!Number.isSafeInteger(originalCreatedAt) || originalCreatedAt < 0
              || !Number.isSafeInteger(originalExpiresAt) || originalExpiresAt <= originalCreatedAt) {
            return blocked('root_prompt_unavailable', 503);
          }

          const input = {
            inputId: `web:${privateId}`, source: captured.source, mode: 'inline',
            action: 'submit-prompt', text: captured.text, attachments: captured.attachments,
            metadata: { clientMessageId: privateId, transport: 'terminal-submit-contract' },
          };
          let accepted;
          try { accepted = await promptAdmissionTrace.time('runtime.accepted', () => recordRuntimeAccepted(captured.sessionId, target?.session || null, input)); }
          catch { throw new Error('root runtime acceptance unavailable'); }
          if (!currentIdentity(getDb, getInstanceId, originalDb, instanceId)) return blocked('remote_command_auth_unavailable', 503);
          if (!accepted) return blocked('root_runtime_acceptance_unavailable', 503);

          const textHash = crypto.createHash('sha256').update(captured.text, 'utf8').digest('hex');
          expectedJob = Object.freeze({
            receiptId: privateId, sessionId: captured.sessionId,
            intentHash: intentHandle.body.intent_hash, textHash,
            textBytes: Buffer.byteLength(captured.text, 'utf8'), source: captured.source,
            createdAt: originalCreatedAt, expiresAt: originalExpiresAt,
          });
          confirmed = true;
          return {
            ok: true, status: 'accepted', submission_id: privateId,
            root_job: {
              version: 1, session_id: captured.sessionId,
              intent_hash: intentHandle.body.intent_hash, text_hash: textHash,
              text_bytes: expectedJob.textBytes, source: captured.source,
              expires_at: originalExpiresAt,
            },
          };
        },
      }));
    } catch {
      return { response: blocked('remote_command_unresolved', 503), admission: null };
    }

    if (!didDispatch || !confirmed || !expectedJob) return { response, admission: null };
    const selector = Object.freeze({
      namespaceHash: pinnedNamespace.namespaceHash, commandId: publicId,
      instanceId, sessionId: captured.sessionId, intentHash: intentHandle.body.intent_hash,
    });
    const expected = Object.freeze({ ...expectedJob });
    let metadata = null;
    let metadataReadDiagnostic = null;
    try {
      if (currentIdentity(getDb, getInstanceId, originalDb, instanceId)) {
        const candidate = await promptAdmissionTrace.time('metadata.read', () => readAcceptedMetadata(selector));
        if (currentIdentity(getDb, getInstanceId, originalDb, instanceId)) {
          metadata = validateMetadata(candidate, selector, expected);
        }
      }
    } catch (error) {
      metadata = null;
      metadataReadDiagnostic = canonicalReadError(error, originalDb);
    }
    if (!metadata) {
      // Criterion 5: this admission dispatched a FRESH parent and confirmed
      // its durable record, but the bounded metadata read did not reproduce the
      // committed descriptor. That is a typed handoff failure -- the caller must
      // never see the cached acceptance without a committed in-memory handle. The
      // committed historical record is left untouched: no permission is recreated
      // from the database, and nothing is written back. A plain cached replay
      // never reaches here (it does not dispatch), so it is not mislabelled.
      if (didDispatch && confirmed && expectedJob) {
        reportDiagnosticSafely(reportDiagnostic, {
          phase: 'admission_metadata',
          code: 'root_admission_metadata_unavailable',
          ...(metadataReadDiagnostic ? {
            errorKind: metadataReadDiagnostic.errorKind,
            nativeHandleOpen: metadataReadDiagnostic.nativeHandleOpen,
            nativeHandleClosed: metadataReadDiagnostic.nativeHandleClosed,
            ...(metadataReadDiagnostic.failureClass ? { failureClass: metadataReadDiagnostic.failureClass } : {}),
            ...(metadataReadDiagnostic.sourceFile ? { sourceFile: metadataReadDiagnostic.sourceFile } : {}),
            ...(metadataReadDiagnostic.sourceLine ? { sourceLine: metadataReadDiagnostic.sourceLine } : {}),
          } : {}),
        });
        return { response: { ...blocked('root_admission_metadata_unavailable', 503),
          recoveryAction: 'resend',
          message: 'CTM saved your prompt but could not start delivery. Resend to try again.',
        }, admission: null };
      }
      return { response, admission: null };
    }
    const handle = Object.freeze({});
    const record = Object.freeze({
      selector, metadata, intentHandle, target: target || null,
      databaseHandle: originalDb, instanceId,
      isCurrent: () => currentIdentity(getDb, getInstanceId, originalDb, instanceId),
    });
    committedAdmissions.set(handle, record);
    return { response, admission: handle };
  }

  return Object.freeze({ submit });
}

function getCommittedRootAdmission(handle) {
  if (!handle || typeof handle !== 'object') return null;
  return committedAdmissions.get(handle) || null;
}

module.exports = { createRootPromptAdmission, getCommittedRootAdmission };
