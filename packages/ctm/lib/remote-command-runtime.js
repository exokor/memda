'use strict';

const crypto = require('crypto');
const promptAdmissionTrace = require('./prompt-admission-trace');
const { AsyncLocalStorage } = require('node:async_hooks');
const remoteRelayProtocol = require('./remote-relay-protocol');
const { createRemoteCommandCoordinator, projectIdentity } = require('./remote-command-coordinator');
const { authorize: authorizeByRule, getHttpAuthRule, getWsAuthRule } = require('./auth-rules');
const { deriveRemoteCommandNamespace, isRelayPeer } = require('./remote-command-context');
const { getDeviceCredentialProof } = require('./ws-device-credential-proof');
const instanceIdentityAccess = require('./instance-identity-access');
const mobileAuthStore = require('./mobile-auth-store');
const { CARRIED_INPUT_ACTION, ROOT_PROMPT_ACTION, ROOT_DELIVERY_ACTION, submissionTypeForAction } = require('./remote-command-purpose');
const remoteCommandStore = require('./remote-command-store');
// The receipt completer — injected into the coordinator so a replay (and the boot
// sweep) can settle a stale `reserved`/`unknown` receipt from the submission ledger.
const remoteCommandSettle = require('./remote-command-settle');
const { getCommittedRootAdmission } = require('./root-prompt-admission');
// The outcome stamp lives in its own small module so the phone-forward path
// (lib/phone-owner-route.js#_forward) can stamp a relayed box answer without requiring this runtime.
// Re-exported unchanged at the bottom for existing callers.
const { stampRemoteOutcome } = require('./remote-outcome-stamp');

function sessionIdFromBody(body = {}) {
  return String(body.session_id || body.sessionId || body.id || '');
}

function hasWellFormedUtf16(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function carriedInputPublicId(message) {
  const body = message?.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
  const textAliases = ['pending_text', 'pendingText'].filter((key) => Object.hasOwn(body, key));
  if (textAliases.length === 2 && body.pending_text !== body.pendingText) return null;
  const value = textAliases.length ? body[textAliases[0]] : '';
  if (typeof value !== 'string' || !value.trim()) return '';
  const idAliases = ['pending_message_id', 'pendingMessageId'].filter((key) => Object.hasOwn(body, key));
  if (idAliases.length === 2 && body.pending_message_id !== body.pendingMessageId) return null;
  const publicId = idAliases.length ? body[idAliases[0]] : '';
  if (typeof publicId !== 'string' || publicId.length === 0 || publicId.length > 160
    || publicId.trim() !== publicId || !hasWellFormedUtf16(publicId)
    || /[\u0000-\u001f\u007f]/u.test(publicId) || publicId.startsWith('remote-v2:')
    || publicId === message.id) return null;
  return publicId;
}

function createRemoteCommandRuntime({
  getDb,
  remoteRelayStore,
  runReadPoolOp,
  getDbPath,
  now = Date.now,
  reportAuditFailure = () => {},
  resolveAuthContext,
  authorizeOwnerHttp,
  validateOwnerAuth,
  authorizeOwnerWs,
  readDeviceToken,
  readDeviceRootPromptAuthSnapshot,
  validateLoopbackSocket,
  revalidateEnvAuth,
}) {
  for (const [name, callback] of Object.entries({ getDb, runReadPoolOp, getDbPath, resolveAuthContext, readDeviceToken })) {
    if (typeof callback !== 'function') throw new TypeError(`Remote command runtime requires ${name}`);
  }
  const relayStore = remoteRelayStore || require('./remote-relay-store');
  const coordinatorByDb = new WeakMap();
  const invocationScope = new AsyncLocalStorage();
  function scopeForCoordinator(databaseHandle) {
    const scope = invocationScope.getStore();
    if (!scope || scope.db !== databaseHandle || !scope.isCurrent()) {
      throw new Error('remote command database lifetime unavailable');
    }
    return scope;
  }
  function coordinatorFor(db) {
    let coordinator = coordinatorByDb.get(db);
    if (coordinator) return coordinator;
    coordinator = createRemoteCommandCoordinator({
      reserve: (entry) => {
        const at = now();
        scopeForCoordinator(db);
        return promptAdmissionTrace.time('receipt.reserve', () => relayStore.reserveRemoteCommand(db, entry, at));
      },
      complete: (entry, result) => {
        const at = now();
        scopeForCoordinator(db);
        return promptAdmissionTrace.time('receipt.complete', () => relayStore.completeRemoteCommand(db, entry, result, at));
      },
      markUnknown: (entry, reason) => {
        const at = now();
        scopeForCoordinator(db);
        return relayStore.markRemoteCommandUnknown(db, entry, reason, at);
      },
      lookupLegacyPresence: async (commandId) => {
        const scope = scopeForCoordinator(db);
        const found = await promptAdmissionTrace.time('legacy.presence', () => runReadPoolOp('hasLegacyRemoteCommandPresence', {
          dbPath: scope.dbPath, commandId,
        }, { telemetryReason: 'remote-command-legacy-presence' }));
        if (!scope.isCurrent()) throw new Error('remote command database lifetime unavailable');
        return found;
      },
      // The settle function and the submission lookup the coordinator's replay branch
      // uses to complete a stale phone receipt. The lookup is scoped to this db handle like reserve.
      settleStaleReceipt: (payload) => remoteCommandSettle.settleStaleReceipt(payload),
      lookupSubmission: (commandId) => {
        scopeForCoordinator(db);
        return relayStore.getRemoteSubmission(db, commandId);
      },
      now,
    });
    coordinatorByDb.set(db, coordinator);
    return coordinator;
  }
  function reportAuditSafely(error, operation) {
    try {
      const pending = reportAuditFailure(error, operation);
      if (pending && typeof pending.then === 'function') {
        // Audit reporting is advisory too; attach rejection handling without
        // making command completion wait for an external reporter.
        void Promise.resolve(pending).then(undefined, () => false);
      }
      return true;
    } catch {
      // A synchronous reporter fault cannot replace an already determined result.
      return false;
    }
  }
  async function freshHttpContext(req, url, expectedNamespace = null) {
    let auth;
    try { auth = await resolveAuthContext(req, url); }
    catch (error) {
      reportAuditSafely(error, 'remote-command-auth-resolution');
      return { ok: false, code: 'remote_command_auth_unavailable', status: 503 };
    }
    let decision;
    try {
      if (auth?.source === 'microsoft-owner-session' || auth?.principal?.kind === 'owner') {
        decision = authorizeOwnerHttp?.(auth, req, url)
          || { ok: false, code: 'owner_auth_unavailable', status: 503 };
      } else {
        decision = authorizeByRule(auth, getHttpAuthRule(req.method, url.pathname));
      }
    } catch (error) {
      reportAuditSafely(error, 'remote-command-route-authorization');
      return { ok: false, code: 'remote_command_auth_unavailable', status: 503 };
    }
    if (!decision?.ok) {
      return {
        ok: false,
        code: String(decision?.code || 'unauthorized'),
        status: [400, 401, 403, 429, 503].includes(Number(decision?.status)) ? Number(decision.status) : 403,
      };
    }
    const actualInstanceId = instanceIdentityAccess.getCachedInstanceId();
    if (!actualInstanceId) return { ok: false, code: 'remote_command_auth_unavailable', status: 503 };
    const namespace = deriveRemoteCommandNamespace(auth, actualInstanceId);
    if (!namespace) return { ok: false, code: 'unauthorized', status: 401 };
    if (expectedNamespace && (namespace.namespaceHash !== expectedNamespace.namespaceHash
        || namespace.instanceId !== expectedNamespace.instanceId)) {
      return { ok: false, code: 'unauthorized', status: 401 };
    }
    req.ctmAuth = auth;
    return { ok: true, auth, namespace, actualInstanceId };
  }

  async function freshStatusSocketAuth(client, identity) {
    const originalClientAuth = client?.auth;
    const clientAuthStillCurrent = () => client?.auth === originalClientAuth;
    const actualInstanceId = instanceIdentityAccess.getCachedInstanceId();
    if (!actualInstanceId || identity.instanceId !== actualInstanceId) return null;
    const actualInstanceStillCurrent = () => {
      const current = instanceIdentityAccess.getCachedInstanceId();
      return typeof current === 'string' && current.length > 0
        && current === actualInstanceId && current === identity.instanceId;
    };
    let auth = originalClientAuth || {};
    if (auth.source === 'microsoft-owner-session' || auth.principal?.kind === 'owner') {
      try {
        if (typeof validateOwnerAuth !== 'function') return null;
        auth = await validateOwnerAuth(auth);
      } catch (error) {
        reportAuditSafely(error, 'remote-command-owner-socket-auth');
        return null;
      }
      if (!clientAuthStillCurrent() || !actualInstanceStillCurrent()) return null;
    } else if (auth.source === 'device-token' && auth.authenticated === true && auth.isLoopback === false) {
      let device;
      try { device = await readDeviceToken(auth.deviceId); }
      catch (error) {
        reportAuditSafely(error, 'remote-command-device-socket-auth');
        return null;
      }
      if (!clientAuthStillCurrent() || !actualInstanceStillCurrent()) return null;
      const at = now();
      if (!device || device.revoked_at) return null;
      const absoluteDeadline = Number(device.created_at || 0)
        ? Number(device.created_at || 0) + mobileAuthStore.deviceTokenAbsoluteMaxMs()
        : 0;
      const expiresAt = absoluteDeadline || Number(device.expires_at || 0) || 0;
      if ((absoluteDeadline && at >= absoluteDeadline)
        || (Number(device.expires_at || 0) && Number(device.expires_at || 0) <= at)) return null;
      auth = {
        ...auth,
        scopes: new Set(mobileAuthStore.parseScopes(device.scopes)),
        hardExpiresAt: expiresAt || auth.hardExpiresAt || null,
      };
    } else if (auth.source === 'env-scoped-token' && auth.authenticated === true && auth.isLoopback === false) {
      try {
        if (typeof revalidateEnvAuth !== 'function') return null;
        auth = await revalidateEnvAuth(auth);
      } catch (error) {
        reportAuditSafely(error, 'remote-command-env-socket-auth');
        return null;
      }
      if (!clientAuthStillCurrent() || !actualInstanceStillCurrent()) return null;
      if (!auth || auth.authenticated !== true || auth.isLoopback !== false
          || auth.source !== 'env-scoped-token' || auth.transport !== 'remote') return null;
    } else if (isRelayPeer(auth)) {
      // The hub that relayed a box-owned
      // session's submit-prompt over a peer bearer receives that prompt's later statuses. The peer
      // credential has no revocation store; freshness is the shared
      // clientAuthStillCurrent()/actualInstanceStillCurrent() checks below (as in freshRootPromptContext).
    } else if (!(auth.authenticated === true && auth.source === 'loopback' && auth.isLoopback === true)) {
      return null;
    }

    if (!auth?.authenticated) return null;
    if (!clientAuthStillCurrent() || !actualInstanceStillCurrent()) return null;
    // a peer is authorized by the rule that admitted its submit (a peerControl row); the HTTP
    // submissions read is never widened to peers.
    const statusRule = isRelayPeer(auth)
      ? getWsAuthRule('submit-prompt')
      : getHttpAuthRule('GET', '/api/remote/submissions');
    if (!authorizeByRule(auth, statusRule).ok) return null;
    if (auth.source === 'microsoft-owner-session' || auth.principal?.kind === 'owner') {
      const ownerRead = remoteRelayProtocol.authorizeRemoteEnvelope({
        id: 'remote-status-read', type: 'sessions.get', version: 1,
        created_at: new Date(now()).toISOString(), body: { session_id: identity.sessionId },
      }, auth);
      if (!ownerRead.ok) return null;
    }
    const namespace = deriveRemoteCommandNamespace(auth, instanceIdentityAccess.getCachedInstanceId());
    return clientAuthStillCurrent() && actualInstanceStillCurrent()
      && namespace?.namespaceHash === identity.namespaceHash ? auth : null;
  }

  async function freshRootPromptContext(client, expectedNamespace = null) {
    const originalAuth = client?.auth;
    const actualInstanceId = instanceIdentityAccess.getCachedInstanceId();
    const ready = () => client?.readyState === 1;
    const current = () => ready() && client?.auth === originalAuth
      && instanceIdentityAccess.getCachedInstanceId() === actualInstanceId;
    const currentTime = () => {
      const value = now();
      return Number.isFinite(value) ? value : null;
    };
    const ownerContextIsLive = (value, at) => {
      return at !== null
        && Number.isFinite(value?.ownerExpiresAt) && value.ownerExpiresAt > at
        && Number.isFinite(value?.ownerIdleExpiresAt) && value.ownerIdleExpiresAt > at;
    };
    const deny = (code = 'unauthorized', status = 401) => ({ ok: false, code, status });
    if (!originalAuth || !actualInstanceId || !ready()) return deny();
    const guard = () => current();
    let auth = originalAuth;
    let deviceAbsoluteDeadline = 0;
    let deviceIdleDeadline = 0;
    let stepUpDeadline = null;
    const owner = auth.source === 'microsoft-owner-session' || auth.principal?.kind === 'owner';

    if (owner) {
      try {
        if (typeof validateOwnerAuth !== 'function' || typeof authorizeOwnerWs !== 'function') {
          return deny('remote_command_auth_unavailable', 503);
        }
        auth = await validateOwnerAuth(auth, { wsType: 'submit-prompt' });
      } catch (error) {
        reportAuditSafely(error, 'remote-command-root-owner-auth');
        const status = [401, 403, 503].includes(Number(error?.status)) ? Number(error.status) : 503;
        const code = status === 503 ? 'remote_command_auth_unavailable'
          : (['owner_session_invalid', 'owner_auth_required', 'owner_action_denied', 'owner_scope_required'].includes(error?.code)
            ? error.code : 'unauthorized');
        return deny(code, status);
      }
      if (!guard()) return deny();
      if (!auth || !ownerContextIsLive(auth, currentTime())) return deny('owner_session_invalid');
      let decision;
      try { decision = authorizeOwnerWs(auth, client, 'submit-prompt'); }
      catch (error) {
        reportAuditSafely(error, 'remote-command-root-owner-policy');
        return deny('remote_command_auth_unavailable', 503);
      }
      if (!guard()) return deny();
      if (!decision?.ok) return deny(decision?.code || 'unauthorized', decision?.status || 401);
    } else if (auth.source === 'device-token' && auth.authenticated === true && auth.isLoopback === false) {
      const proof = getDeviceCredentialProof(auth);
      if (!proof || typeof readDeviceRootPromptAuthSnapshot !== 'function') {
        return deny('remote_command_auth_unavailable', 503);
      }
      const stepUpHash = proof.stepUpDigest || '';
      if (stepUpHash !== '' && !/^[a-f0-9]{64}$/u.test(stepUpHash)) return deny('invalid_token');
      let device;
      try { device = await readDeviceRootPromptAuthSnapshot(proof.deviceId, stepUpHash); }
      catch (error) {
        reportAuditSafely(error, 'remote-command-root-auth-snapshot');
        return deny('remote_command_auth_unavailable', 503);
      }
      if (!guard()) return deny();
      if (!device || device.id !== proof.deviceId || device.revoked_at) return deny('token_revoked');
      const storedDigest = typeof device.token_hash === 'string' && /^[a-f0-9]{64}$/u.test(device.token_hash)
        ? Buffer.from(device.token_hash, 'hex') : null;
      const proofDigest = /^[a-f0-9]{64}$/u.test(proof.credentialDigest || '')
        ? Buffer.from(proof.credentialDigest, 'hex') : null;
      if (!storedDigest || !proofDigest || !crypto.timingSafeEqual(storedDigest, proofDigest)) return deny('invalid_token');
      const createdAt = device.created_at;
      const expiresAt = device.expires_at;
      if (!Number.isSafeInteger(createdAt) || createdAt <= 0
          || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) return deny('token_expired');
      const absoluteDeadline = createdAt + mobileAuthStore.deviceTokenAbsoluteMaxMs();
      if (!Number.isSafeInteger(absoluteDeadline) || absoluteDeadline <= 0) return deny('token_expired');
      deviceAbsoluteDeadline = absoluteDeadline;
      deviceIdleDeadline = expiresAt;
      const checkedAt = currentTime();
      if (checkedAt === null) return deny('remote_command_auth_unavailable', 503);
      if (createdAt > checkedAt || deviceAbsoluteDeadline <= checkedAt
          || deviceIdleDeadline <= checkedAt) return deny('token_expired');
      const scopes = new Set(mobileAuthStore.parseScopes(device.scopes));
      let stepUpFresh = false;
      if (stepUpHash) {
        stepUpDeadline = device.step_up_expires_at;
        stepUpFresh = device.step_up_id_hash === stepUpHash
          && device.step_up_device_token_id === proof.deviceId
          && Number.isSafeInteger(stepUpDeadline) && stepUpDeadline > 0 && stepUpDeadline > checkedAt;
      }
      auth = { ...auth, scopes, stepUpFresh,
        hardExpiresAt: absoluteDeadline };
      const decision = authorizeByRule(auth, getWsAuthRule('submit-prompt'));
      if (!decision.ok) return deny(decision.code, decision.status);
    } else if (auth.source === 'env-scoped-token' && auth.authenticated === true && auth.isLoopback === false) {
      try {
        if (typeof revalidateEnvAuth !== 'function') return deny('remote_command_auth_unavailable', 503);
        auth = await revalidateEnvAuth(auth);
      } catch (error) {
        reportAuditSafely(error, 'remote-command-root-env-auth');
        return deny('remote_command_auth_unavailable', 503);
      }
      if (!guard()) return deny();
      if (!auth || auth.authenticated !== true || auth.isLoopback !== false
          || auth.source !== 'env-scoped-token' || auth.transport !== 'remote') return deny();
      const decision = authorizeByRule(auth, getWsAuthRule('submit-prompt'));
      if (!decision.ok) return deny(decision.code, decision.status);
    } else if (isRelayPeer(auth)) {
      // The hub relays a box-owned
      // session's `submit-prompt` over EITHER peer credential class — the env `sync-peer-token`
      // bearer or the pool member dialled with the shared pool secret (`machine-pool`); both carry
      // scopes {'sync','peer-control'} and both are the same principal
      // (lib/remote-command-context.js relayPeerPrincipalKey). Neither credential has a
      // revocation store to re-read, so freshness is exactly the shared `guard()` — this socket is
      // still open, `client.auth` is still this same object, and the instance id is unchanged.
      // Step-up is retired (authorize(), lib/auth-rules.js): every branch below authorizes
      // the peer credential by its rule alone.
      if (!guard()) return deny();
      const decision = authorizeByRule(auth, getWsAuthRule('submit-prompt'));
      if (!decision.ok) return deny(decision.code, decision.status);
    } else if (auth.authenticated === true && auth.source === 'loopback' && auth.isLoopback === true) {
      let isLocal = false;
      try { isLocal = typeof validateLoopbackSocket === 'function' && validateLoopbackSocket(client) === true; }
      catch (error) {
        reportAuditSafely(error, 'remote-command-root-loopback-auth');
        return deny('remote_command_auth_unavailable', 503);
      }
      if (!guard() || !isLocal) return deny();
      const decision = authorizeByRule(auth, getWsAuthRule('submit-prompt'));
      if (!decision.ok) return deny(decision.code, decision.status);
    } else {
      return deny();
    }

    const finalNow = currentTime();
    if (!guard() || finalNow === null) return deny();
    if (owner && !ownerContextIsLive(auth, finalNow)) return deny('owner_session_invalid');
    if (auth.source === 'device-token') {
      if ((deviceAbsoluteDeadline && deviceAbsoluteDeadline <= finalNow)
          || (deviceIdleDeadline && deviceIdleDeadline <= finalNow)) return deny('token_expired');
    }
    const namespace = deriveRemoteCommandNamespace(auth, actualInstanceId);
    if (!namespace) return deny();
    if (expectedNamespace && (namespace.namespaceHash !== expectedNamespace.namespaceHash
        || namespace.instanceId !== expectedNamespace.instanceId)) return deny();
    const publicationNow = currentTime();
    if (!guard() || publicationNow === null) return deny();
    if (owner && !ownerContextIsLive(auth, publicationNow)) return deny('owner_session_invalid');
    if (auth.source === 'device-token') {
      if ((deviceAbsoluteDeadline && deviceAbsoluteDeadline <= publicationNow)
          || (deviceIdleDeadline && deviceIdleDeadline <= publicationNow)) return deny('token_expired');
    }
    return { ok: true, auth, namespace, actualInstanceId };
  }

  async function handleSubmissionsGet({ req, url, sessionId, sinceMs, limit, sendJson, formatSubmission,
    healBeforeReply, isRequestCurrent = () => true }) {
    const scope = captureDatabaseScope({ includeInstance: true });
    const nativeScopeCurrent = () => {
      try { return !!scope && scope.isCurrent() === true; } catch { return false; }
    };
    const requestCurrent = () => {
      try { return !!scope && scope.isCurrent() === true && isRequestCurrent() === true; }
      catch { return false; }
    };
    const reply = (status, payload) => {
      if (!requestCurrent()) return false;
      sendJson(status, payload);
      return nativeScopeCurrent();
    };
    if (!requestCurrent()) {
      sendJson(503, { ok: false, error: 'remote_command_auth_unavailable', code: 'remote_command_auth_unavailable' });
      return;
    }
    const beforeRead = await freshHttpContext(req, url);
    if (!requestCurrent()) return;
    if (!beforeRead.ok) {
      reply(beforeRead.status, { ok: false, error: beforeRead.code, code: beforeRead.code });
      return;
    }
    if (beforeRead.actualInstanceId !== scope.instanceId) return;
    let rows;
    try {
      rows = await runReadPoolOp('listScopedRemoteSubmissions', {
        dbPath: scope.dbPath, namespaceHash: beforeRead.namespace.namespaceHash,
        instanceId: beforeRead.actualInstanceId, sessionId, sinceMs, limit,
      }, { telemetryReason: 'remote-submissions-list' });
    } catch (error) {
      if (requestCurrent()) reportAuditSafely(error, 'remote-submissions-list');
      reply(503, { ok: false, error: 'remote_command_auth_unavailable', code: 'remote_command_auth_unavailable' });
      return;
    }
    if (!requestCurrent()) return;
    const afterRead = await freshHttpContext(req, url, beforeRead.namespace);
    if (!requestCurrent()) return;
    if (!afterRead.ok) {
      reply(afterRead.status, { ok: false, error: afterRead.code, code: afterRead.code });
      return;
    }
    if (afterRead.actualInstanceId !== scope.instanceId || !requestCurrent()) return;
    let submissions = Array.isArray(rows) ? rows : [];
    // The heal WRITES rows and pushes status; it is awaited BEFORE the answer so the response is
    // never older than that push. A heal failure is non-fatal: the unhealed rows are answered.
    if (typeof healBeforeReply === 'function') {
      const healScope = Object.freeze({
        databaseHandle: scope.db, dbPath: scope.dbPath, instanceId: scope.instanceId,
        isCurrent: () => scope.isCurrent(),
      });
      try {
        const healed = await healBeforeReply(submissions, healScope);
        if (Array.isArray(healed)) {
          // A row rewritten by the heal comes back from the store without the scoped identity the
          // read attached; carry it over so the public projection never drops or leaks the row.
          const identityById = new Map(submissions.filter(row => row?._remoteCommand)
            .map(row => [row.message_id, row._remoteCommand]));
          submissions = healed.map(row => (row && !row._remoteCommand && identityById.has(row.message_id)
            ? { ...row, _remoteCommand: identityById.get(row.message_id) } : row));
        }
      } catch (error) {
        if (nativeScopeCurrent()) reportAuditSafely(error, 'remote-submissions-heal');
      }
      if (!requestCurrent()) return;
    }
    const publicRows = submissions.map(formatSubmission).filter(Boolean);
    reply(200, { ok: true, submissions: publicRows });
  }

  function publicSubmission(row) {
    if (!row) return null;
    const identity = row._remoteCommand && typeof row._remoteCommand === 'object' ? row._remoteCommand : null;
    if (!identity && typeof row.message_id === 'string' && row.message_id.startsWith('remote-v2:')) return null;
    const result = identity?.receiptId && identity.commandId
      ? projectIdentity(row.result || null, identity.receiptId, identity.commandId)
      : (row.result || null);
    return {
      message_id: identity?.commandId || row.message_id,
      session_id: row.session_id,
      device_id: row.device_id || '',
      message_type: row.message_type,
      text_hash: row.text_hash || '',
      text_preview: row.text_preview || '',
      status: row.status || '',
      result,
      attempts: Number(row.attempts || 0) || 0,
      created_at: row.created_at || 0,
      updated_at: row.updated_at || 0,
      accepted_at: row.accepted_at || null,
      expires_at: row.expires_at || null,
      last_error: row.last_error || '',
    };
  }

  async function broadcastSubmissionStatus({ identity, sessionId, status, result, row, clients, send, redact, buildRootPromptStatus, isCurrent = () => true }) {
    const callerCurrent = () => {
      try { return isCurrent() === true; } catch { return false; }
    };
    if (!identity || !row || row.message_type !== submissionTypeForAction(identity.action) || row.session_id !== identity.sessionId
      || String(sessionId || '') !== identity.sessionId || !callerCurrent()) return;
    const publicId = identity.commandId;
    const payload = redact({
      type: 'remote-submission-status',
      sessionId: identity.sessionId,
      messageId: publicId,
      status,
      result: projectIdentity(result, identity.receiptId, publicId),
      submission: publicSubmission({ ...row, _remoteCommand: identity }),
    });
    const encoded = JSON.stringify(projectIdentity(payload, identity.receiptId, publicId));
    const rootPrompt = identity.action === ROOT_PROMPT_ACTION && row.message_type === 'web.submit_prompt'
      && typeof buildRootPromptStatus === 'function';
    let rootEncoded = '';
    if (rootPrompt) {
      const rootPayload = buildRootPromptStatus(identity.sessionId, publicId, status,
        projectIdentity(result, identity.receiptId, publicId), { ...row, _remoteCommand: identity });
      rootEncoded = JSON.stringify(projectIdentity(redact(rootPayload), identity.receiptId, publicId));
    }
    for (const client of clients) {
      if (!callerCurrent()) return;
      if (client.readyState !== 1) continue;
      const originalClientAuth = client.auth;
      if (!callerCurrent()) return;
      const auth = await freshStatusSocketAuth(client, identity);
      if (!callerCurrent()) return;
      if (!auth || client.readyState !== 1 || client.auth !== originalClientAuth
          || instanceIdentityAccess.getCachedInstanceId() !== identity.instanceId) continue;
      if (!callerCurrent()) return;
      send(client, encoded);
      if (!callerCurrent()) return;
      if (!rootPrompt || client.readyState !== 1 || client.auth !== originalClientAuth
          || instanceIdentityAccess.getCachedInstanceId() !== identity.instanceId) continue;
      if (!callerCurrent()) return;
      const rootStatusAuth = await freshStatusSocketAuth(client, identity);
      if (!callerCurrent()) return;
      if (!rootStatusAuth || client.readyState !== 1 || client.auth !== originalClientAuth
          || instanceIdentityAccess.getCachedInstanceId() !== identity.instanceId) continue;
      if (!callerCurrent()) return;
      send(client, rootEncoded);
    }
  }

  async function remoteSubmissionIdentity(receiptId, sessionId, row, scope = null) {
    const current = () => {
      try { return typeof scope?.isCurrent === 'function' ? scope.isCurrent() === true : true; }
      catch { return false; }
    };
    if (!current()) return null;
    try {
      const identity = await runReadPoolOp('getRemoteCommandPublicIdentity', {
        dbPath: scope ? scope.dbPath : getDbPath(), receiptId,
      }, { telemetryReason: 'remote-submission-status-identity' });
      if (!current()) return null;
      if (!current()) return null;
      return identity?.instanceId === instanceIdentityAccess.getCachedInstanceId()
        && identity.sessionId === String(sessionId || '')
        && row?.message_type === submissionTypeForAction(identity.action) ? identity : null;
    } catch (error) {
      if (current()) reportAuditSafely(error, 'remote-submission-status-identity');
      return null;
    }
  }

  function broadcastLegacyLoopbackStatus(payload, clients, send) {
    const encoded = JSON.stringify(payload);
    const rule = getHttpAuthRule('GET', '/api/remote/submissions');
    for (const client of clients) {
      const auth = client.auth || {};
      if (client.readyState !== 1 || auth.source !== 'loopback' || auth.isLoopback !== true) continue;
      if (!authorizeByRule(auth, rule).ok) continue;
      send(client, encoded);
    }
  }

  function inputGuard(message) {
    if (typeof message?.id === 'string' && message.id.startsWith('remote-v2:')) {
      return { status: 400, payload: { ok: false, error: 'invalid_message_id', code: 'invalid_message_id' } };
    }
    if (message?.type === CARRIED_INPUT_ACTION) {
      return { status: 400, payload: { ok: false, error: 'unknown_message_type', code: 'unknown_message_type' } };
    }
    if (message?.type === 'session.activate') {
      if (carriedInputPublicId(message) === null) return {
        status: 400,
        payload: { ok: false, error: 'invalid_remote_child_id', code: 'invalid_remote_child_id' },
      };
    }
    return null;
  }

  function captureDatabaseScope({ includeInstance = false } = {}) {
    let originalDb;
    let originalDbPath;
    let originalInstanceId = null;
    try {
      originalDb = getDb();
      originalDbPath = getDbPath();
      if (includeInstance) originalInstanceId = instanceIdentityAccess.getCachedInstanceId();
    } catch { return null; }
    if (!originalDb || (typeof originalDb !== 'object' && typeof originalDb !== 'function')
        || (includeInstance && (typeof originalDbPath !== 'string' || !originalDbPath
          || typeof originalInstanceId !== 'string' || !originalInstanceId))) return null;
    const scope = {
      db: originalDb,
      dbPath: originalDbPath,
      instanceId: originalInstanceId,
      stale: false,
      isCurrent() {
        if (this.stale) return false;
        try {
          if (getDb() !== originalDb
              || (includeInstance && (getDbPath() !== originalDbPath
                || instanceIdentityAccess.getCachedInstanceId() !== originalInstanceId))) this.stale = true;
        } catch { this.stale = true; }
        return !this.stale;
      },
    };
    return scope;
  }

  async function executeInScope(request, capturedScope = null, internalRootAction = false) {
    const { namespace, message, authorize, handlers, trustedTransport = {}, auth = {}, auditMessageId = '' } = request || {};
    if (!internalRootAction) {
      const guarded = inputGuard(message);
      if (guarded) return { ...guarded.payload, status: guarded.status };
    }
    const scope = capturedScope || captureDatabaseScope();
    if (!scope || !scope.isCurrent()) {
      return { ok: false, code: 'remote_command_auth_unavailable', status: 503 };
    }
    const originalDb = scope.db;
    const staleDenial = () => ({ ok: false, code: 'remote_command_auth_unavailable', status: 503 });
    const guardedAuthorize = async () => {
      if (!scope.isCurrent()) return staleDenial();
      let result;
      try { result = await authorize?.(); }
      catch (error) {
        if (!scope.isCurrent()) return staleDenial();
        throw error;
      }
      return scope.isCurrent() ? result : staleDenial();
    };
    const coordinator = coordinatorFor(originalDb);
    const originalActivate = handlers?.activateSession;
    const result = await invocationScope.run(scope, () => coordinator.execute({
      namespace,
      message,
      authorize: guardedAuthorize,
      // The coordinator hands its SECOND argument (its `entry.commandId`) as the
      // origin-signed PUBLIC command id -- the wire id lib/phone-owner-route.js#_phoneOriginStamp signs
      // over. It is carried onto the message the relay protocol dispatches so the phone-forward
      // provenance lane can verify the chain over the SAME id the origin signed, without a second
      // main-db read on the HTTP request path (the pinned `id` below stays the box-local receipt id).
      // A caller that supplies no public id (an older coordinator, or a local action) passes undefined,
      // which the lane treats as null -- today's `binding` `chain_verified = 0`.
      dispatch: (pinned, publicCommandId) => {
        if (!scope.isCurrent()) return staleDenial();
        if (internalRootAction) {
          if (typeof request?.dispatch !== 'function') return { ok: false, error: 'handler_missing' };
          return invocationScope.run(scope, async () => {
            if (!scope.isCurrent()) return staleDenial();
            let dispatched;
            try { dispatched = await request.dispatch(pinned); }
            catch (error) {
              if (!scope.isCurrent()) return staleDenial();
              throw error;
            }
            return scope.isCurrent() ? dispatched : staleDenial();
          });
        }
        const dispatchHandlers = message.type === 'session.activate' && carriedInputPublicId(pinned) !== ''
          ? {
            ...handlers,
            activateSession: async (_sessionId, _body, parentMessage) => {
              if (typeof originalActivate !== 'function') return { ok: false, error: 'handler_missing' };
              const childBody = { ...parentMessage.body };
              const publicChildId = carriedInputPublicId(parentMessage);
              delete childBody.pending_message_id;
              delete childBody.pendingMessageId;
              const childMessage = {
                id: publicChildId,
                type: CARRIED_INPUT_ACTION,
                version: 1,
                body: childBody,
              };
              const child = await coordinator.execute({
                namespace,
                message: childMessage,
                authorize: guardedAuthorize,
                dispatch: (pinnedChild) => {
                  if (pinnedChild.type !== CARRIED_INPUT_ACTION) throw new Error('invalid carried child dispatch');
                  const privateChildBody = { ...pinnedChild.body, pending_message_id: pinnedChild.id };
                  return originalActivate(sessionIdFromBody(privateChildBody), privateChildBody, {
                    ...pinnedChild,
                    ...trustedTransport,
                    id: pinnedChild.id,
                    type: 'session.activate',
                    body: privateChildBody,
                  });
                },
              });
              if (child?.type === CARRIED_INPUT_ACTION && child.result && typeof child.result === 'object') {
                return child.result;
              }
              if (child?.code === 'remote_command_conflict') {
                return { ok: false, error: 'remote_command_conflict', code: 'remote_command_conflict', status: 409 };
              }
              throw new Error('carried child result unresolved');
            },
          }
          : handlers;
        return remoteRelayProtocol.dispatchMessage({
          ...pinned,
          ...trustedTransport,
          // The coordinator pins this id to its private canonical key. Restore it
          // after transport metadata is merged so a client field cannot replace it.
          id: pinned.id,
          // The origin-signed public command id, threaded from the coordinator's dispatch
          // argument. Set LAST so no merged field (or a client envelope field, which normalizeEnvelope
          // already drops) can shadow it. '' when the caller supplied none.
          publicCommandId: publicCommandId == null ? '' : String(publicCommandId),
        }, { handlers: dispatchHandlers });
      },
      reconcile: message.type === 'session.activate' && carriedInputPublicId(message) !== ''
        ? async ({ entry, namespace: parentNamespace, message: pinnedMessage, body }) => {
          const publicChildId = carriedInputPublicId(pinnedMessage);
          if (!publicChildId || entry.action !== 'session.activate') return null;
          const childBody = { ...body };
          delete childBody.pending_message_id;
          delete childBody.pendingMessageId;
          const childSessionId = sessionIdFromBody(childBody);
          const expected = Object.freeze({
            namespaceHash: parentNamespace.namespaceHash,
            commandId: publicChildId,
            instanceId: parentNamespace.instanceId,
            action: CARRIED_INPUT_ACTION,
            sessionId: childSessionId,
            payloadHash: remoteCommandStore.remoteCommandPayloadHash(childBody),
            receiptId: remoteCommandStore.remoteCommandReceiptId(parentNamespace.namespaceHash, publicChildId),
          });
          const childReceipt = await runReadPoolOp('getRemoteCommandReceipt', {
            dbPath: scope.dbPath,
            namespaceHash: expected.namespaceHash,
            commandId: expected.commandId,
          }, { telemetryReason: 'remote-command-carried-child-proof' });
          if (!childReceipt || childReceipt.state !== 'completed'
              || childReceipt.receiptId !== expected.receiptId
              || childReceipt.namespaceHash !== expected.namespaceHash
              || childReceipt.commandId !== expected.commandId
              || typeof childReceipt.claimNonce !== 'string' || childReceipt.claimNonce.length < 1
              || childReceipt.claimNonce.length > 160 || childReceipt.claimNonce.trim() !== childReceipt.claimNonce
              || /[\u0000-\u001f\u007f]/u.test(childReceipt.claimNonce)
              || childReceipt.instanceId !== expected.instanceId
              || childReceipt.action !== expected.action
              || childReceipt.sessionId !== expected.sessionId
              || childReceipt.payloadHash !== expected.payloadHash) return null;
          const wrapped = childReceipt.result;
          if (!wrapped || typeof wrapped !== 'object' || Array.isArray(wrapped)
              || (Object.getPrototypeOf(wrapped) !== Object.prototype && Object.getPrototypeOf(wrapped) !== null)
              || wrapped.ok !== true || wrapped.type !== CARRIED_INPUT_ACTION) return null;
          remoteCommandStore.remoteCommandPayloadHash(wrapped);
          const raw = wrapped.result;
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)
              || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) return null;
          remoteCommandStore.remoteCommandPayloadHash(raw);
          if (raw.ok !== true || raw.queued !== true
              || !['activating', 'already_live'].includes(raw.status)
              || raw.submission_id !== publicChildId) return null;
          return raw;
        }
        : undefined,
    }));

    const privateRootAction = message?.type === ROOT_PROMPT_ACTION || message?.type === ROOT_DELIVERY_ACTION;
    const auditAction = privateRootAction ? 'session.send_message' : String(message?.type || '');
    const rule = remoteRelayProtocol.MESSAGE_REGISTRY[auditAction];
    try {
      if (!scope.isCurrent()) return staleDenial();
      await relayStore.insertAudit(originalDb, {
        accountId: String(trustedTransport.account_id || ''),
        instanceId: String(trustedTransport.instance_id || namespace?.instanceId || ''),
        deviceId: String(auth.deviceId || trustedTransport.device_id || ''),
        sessionId: sessionIdFromBody(message?.body),
        action: auditAction,
        risk: rule?.risk || 'low',
        result: result?.ok ? 'allow' : String(result?.code || result?.error || 'deny'),
        metadata: { message_id: String(auditMessageId || message?.id || '') },
      });
    } catch (error) {
      // Audit persistence is advisory after command completion: it must never
      // turn a completed effect into an ambiguous delivery result.
      reportAuditSafely(error, String(message?.type || ''));
    }
    if (!scope.isCurrent()) return staleDenial();
    const delivered = await invocationScope.run(scope, () => coordinator.authorizeAndDeliver(result, guardedAuthorize));
    return scope.isCurrent() ? delivered : staleDenial();
  }

  async function execute(request) {
    // the stamp is applied ONLY here — the public `execute` the `POST /api/remote/messages`
    // handler calls. The root prompt flow reaches the pipeline through `captureRootPromptCoordinator`
    // (executeInScope with internalRootAction), never through this entry, so no root prompt answer ever
    // carries `outcome`.
    const result = await executeInScope(request);
    return stampRemoteOutcome(result, { receiptState: result?.receipt_state });
  }

  function captureRootPromptCoordinator() {
    const scope = captureDatabaseScope({ includeInstance: true });
    if (!scope) return null;
    const denied = () => ({ ok: false, code: 'remote_command_auth_unavailable', status: 503 });
    const runRestricted = (action, committed, request = {}) => {
      const message = request?.message;
      if (!scope.isCurrent() || message?.type !== action || !message?.body
          || typeof message.body !== 'object' || Array.isArray(message.body)) return Promise.resolve(denied());
      if (committed) {
        const { selector, metadata, databaseHandle, instanceId, isCurrent } = committed;
        if (databaseHandle !== scope.db || instanceId !== scope.instanceId
            || selector?.namespaceHash !== request.namespace?.namespaceHash
            || selector?.instanceId !== scope.instanceId || !metadata || !isCurrent()) return Promise.resolve(denied());
        const parentId = request.message.body.parent_receipt_id;
        if (parentId !== metadata.receiptId || request.message.body.session_id !== metadata.sessionId) {
          return Promise.resolve(denied());
        }
      } else if (request.namespace?.instanceId !== scope.instanceId) {
        return Promise.resolve(denied());
      }
      return executeInScope({
        ...request,
        ...(committed ? { auditMessageId: committed.metadata.commandId } : {}),
      }, scope, true);
    };
    const parent = Object.freeze({
      execute: (request) => runRestricted(ROOT_PROMPT_ACTION, null, request),
    });
    const deliveryFor = (admissionHandle) => {
      const committed = getCommittedRootAdmission(admissionHandle);
      if (!committed || committed.databaseHandle !== scope.db || committed.instanceId !== scope.instanceId
          || committed.selector?.namespaceHash !== committed.metadata?.namespaceHash
          || !committed.isCurrent()) return null;
      return Object.freeze({
        execute: (request) => runRestricted(ROOT_DELIVERY_ACTION, committed, request),
      });
    };
    return Object.freeze({
      databaseHandle: scope.db,
      dbPath: scope.dbPath,
      instanceId: scope.instanceId,
      isCurrent: () => scope.isCurrent(),
      parent,
      deliveryFor,
    });
  }

  return Object.freeze({
    execute,
    captureRootPromptCoordinator,
    freshHttpContext,
    freshStatusSocketAuth,
    freshRootPromptContext,
    handleSubmissionsGet,
    publicSubmission,
    broadcastSubmissionStatus,
    remoteSubmissionIdentity,
    broadcastLegacyLoopbackStatus,
    inputGuard,
    httpStatus(result) {
      if (result?.ok) return 200;
      if (result?.result?.code === 'remote_command_conflict') return 409;
      const status = Number(result?.status || 0);
      return [400, 401, 403, 409, 503].includes(status) ? status : 400;
    },
  });
}

module.exports = { createRemoteCommandRuntime, stampRemoteOutcome };
