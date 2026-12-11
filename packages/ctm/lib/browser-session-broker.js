'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { stageUploadFiles } = require('./safe-upload-stage');
const {
  waitForSettlement, browserError, required, requiredCorrelation, normalizeBrowserUrl, normalizeOrigin,
  publicRef, digestObject, safeCompletedActionResult, publicCompletedActionResult,
  authActionReplay, sameRef, requireGrant, allowedOrigins, requiredGrant, projectObservation,
} = require('./browser-session-validation');

const CAPABILITIES = new Set(['origin_read', 'origin_interact', 'download', 'upload']);
const ACTIVE_PROCESS_GENERATIONS = new Set();
const ACTIONS = new Set(['click', 'type', 'select', 'scroll', 'waitFor', 'download', 'upload']);
const ACTION_CAPABILITY = Object.freeze({
  click: 'origin_interact', type: 'origin_interact', select: 'origin_interact', scroll: 'origin_read',
  waitFor: 'origin_read', download: 'download', upload: 'upload',
});
const UNSAFE_ACTIONS = new Set(['click', 'type', 'select', 'download', 'upload']);
const MAX_ACTION_TEXT_BYTES = 16 * 1024;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;

class BrowserSessionBroker {
  constructor({ registry, adapter, dataDir, idFactory = (prefix) => `${prefix}_${crypto.randomUUID()}`, now = Date.now,
    operationTimeoutMs = 35_000, maxContextsPerSession = 8, maxContextsGlobal = 32,
    idleTtlMs = 30 * 60_000, idleHandleTtlMs = idleTtlMs, terminalRecordTtlMs = 24 * 60 * 60_000,
    sensitiveTtlMs = 15 * 60_000, pendingTtlMs = 30 * 60_000,
    sweepIntervalMs = 60_000, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
    logger = console, uploadRoots = [], approvalValidator = null, checkpoint = null, profileMigration = null,
    telemetry = null, interactionStore = null } = {}) {
    if (!registry?.getOwned || !registry?.put || !registry?.compareAndPut) throw new TypeError('browser session registry is required');
    if (!adapter?.open || !adapter?.navigate || !adapter?.observe) throw new TypeError('browser use adapter is required');
    this.registry = registry;
    this.adapter = adapter;
    this.dataDir = path.resolve(dataDir || registry.dataDir || '.');
    this.idFactory = idFactory;
    this.now = now;
    this.operationTimeoutMs = Math.max(10, Number(operationTimeoutMs) || 35_000);
    this.maxContextsPerSession = Math.max(1, Number(maxContextsPerSession) || 8);
    this.maxContextsGlobal = Math.max(this.maxContextsPerSession, Number(maxContextsGlobal) || 32);
    this.idleTtlMs = Math.max(100, Number(idleTtlMs) || 30 * 60_000);
    this.idleHandleTtlMs = Math.max(100, Number(idleHandleTtlMs) || this.idleTtlMs);
    this.terminalRecordTtlMs = Math.max(this.idleHandleTtlMs, Number(terminalRecordTtlMs) || 24 * 60 * 60_000);
    this.sensitiveTtlMs = Math.max(100, Number(sensitiveTtlMs) || 15 * 60_000);
    this.pendingTtlMs = Math.max(100, Number(pendingTtlMs) || 30 * 60_000);
    this.sweepIntervalMs = Math.max(50, Number(sweepIntervalMs) || 60_000);
    this.clearIntervalImpl = clearIntervalImpl;
    this.logger = logger;
    this.uploadRoots = uploadRoots.map((root) => path.resolve(root));
    this.approvalValidator = typeof approvalValidator === 'function' ? approvalValidator : null;
    this.checkpoint = typeof checkpoint === 'function' ? checkpoint : () => {};
    this.profileMigration = profileMigration;
    this.telemetry = telemetry?.emit ? telemetry : null;
    this.interactionStore = interactionStore?.getExternalInteraction ? interactionStore : null;
    this.processGeneration = this.idFactory('browser_process');
    ACTIVE_PROCESS_GENERATIONS.add(this.processGeneration);
    this.handles = new Map();
    this.contextQueues = new Map();
    this.sweepTimer = setIntervalImpl(() => this.sweep()
      .catch((error) => this._reportFailure('lifecycle-sweep', error)), this.sweepIntervalMs);
    this.sweepTimer?.unref?.();
  }

  async createContext(input = {}) {
    const { ctmSessionId, url } = input;
    const sessionId = required(ctmSessionId, 'session_id');
    const callIdentity = requiredCorrelation(input);
    const target = normalizeBrowserUrl(url);
    await this._gcIdle();
    const contextId = this.idFactory('ctx');
    let record = {
      contextId,
      ctmSessionId: sessionId,
      pageId: this.idFactory('page'),
      navigationEpoch: 0,
      leaseGeneration: this.idFactory('lease'),
      controlOwner: 'agent',
      processGeneration: this.processGeneration,
      ownerPid: process.pid,
      profileDir: path.join(this.dataDir, 'managed-browser', 'profiles', 'v2', contextId),
      lastUrl: target.url,
      origin: target.origin,
      grants: [],
      status: 'pending_origin_consent',
      pendingOrigin: target.origin,
      interactionId: String(input.interactionId || ''),
      lastCallIdentity: callIdentity,
      createdAtMs: this.now(),
      updatedAtMs: this.now(),
      lastActiveAtMs: this.now(),
    };
    record = { ...record, pendingConsent: this._newPendingConsent(record, target.origin, 'origin_read', callIdentity) };
    if (typeof this.registry.putWithLimits !== 'function') throw new TypeError('browser registry limits are required');
    const stored = await this.registry.putWithLimits(record, {
      maxPerSession: this.maxContextsPerSession, maxGlobal: this.maxContextsGlobal,
    });
    this._emit({ type: 'browser.origin_requested', interactionId: input.interactionId, origin: target.origin,
      capabilityClass: 'origin_read', decisionScope: 'explicit' });
    return { ref: publicRef(stored), origin: target.origin, requiredGrant: this._requiredGrant(stored) };
  }

  async grantOrigin(input) {
    return this._withContextLock(input.contextId, () => this._grantOrigin(input));
  }

  async requestCapability(input) {
    return this._withContextLock(input.contextId, async () => {
      const callIdentity = requiredCorrelation(input);
      const capability = String(input.capability || '');
      if (!CAPABILITIES.has(capability) || capability === 'origin_read') {
        throw browserError('BROWSER_CAPABILITY_INVALID', 'browser capability is invalid', 400);
      }
      let record = await this._owned(input.contextId, input.ctmSessionId);
      if (!this._sameRef(record, input) || record.controlOwner !== 'agent') {
        throw browserError('BROWSER_CONTROL_LEASE_STALE', 'browser control lease is stale', 409, { ref: publicRef(record) });
      }
      this._requireGrant(record, record.origin, 'origin_read');
      record = (await this._save({ ...record, status: 'pending_origin_consent', pendingOrigin: record.origin,
        pendingConsent: this._newPendingConsent(record, record.origin, capability, callIdentity),
        lastCallIdentity: callIdentity })).record;
      return { ref: publicRef(record), origin: record.origin, requiredGrant: this._requiredGrant(record) };
    });
  }

  async _grantOrigin(input = {}) {
    const { ctmSessionId, contextId, origin, capability = 'origin_read' } = input;
    const callIdentity = requiredCorrelation(input);
    let record = await this._owned(contextId, ctmSessionId);
    record = await this._ensureProcessOwnership(record, { allowTakeover: true });
    const cleanOrigin = normalizeOrigin(origin);
    if (!CAPABILITIES.has(capability)) throw browserError('BROWSER_CAPABILITY_INVALID', 'browser capability is invalid', 400);
    const proof = input.consentProof;
    const proofDigest = proof && digestObject({
      interactionId: proof.interactionId, requestDigest: proof.requestDigest, contractVersion: proof.contractVersion,
      action: proof.action, contextId: proof.contextId, origin: proof.origin, capability: proof.capability,
      ctmSessionId: proof.ctmSessionId, providerTurnId: proof.providerTurnId, toolCallId: proof.toolCallId,
    });
    if (proofDigest && !record.pendingConsent && record.status !== 'pending_origin_consent'
      && record.lastConsentConsumption?.proofDigest === proofDigest) {
      const priorGrant = (record.grants || []).find((grant) => grant.origin === cleanOrigin && grant.capability === capability);
      if (priorGrant) return { ref: publicRef(record), origin: cleanOrigin, grant: { origin: cleanOrigin, capability } };
    }
    const pending = record.pendingConsent;
    const validProof = proof && pending && proof.action === 'approve' && proof.ctmSessionId === record.ctmSessionId
      && proof.contextId === record.contextId && proof.origin === cleanOrigin && proof.capability === capability
      && proof.providerTurnId === input.providerTurnId && proof.toolCallId === input.toolCallId
      && pending.providerTurnId === callIdentity.providerTurnId && pending.toolCallId === callIdentity.toolCallId
      && pending.origin === cleanOrigin && pending.capability === capability
      && proof.requestDigest === pending.requestDigest
      && typeof proof.interactionId === 'string' && proof.interactionId.length > 0
      && Number.isSafeInteger(proof.contractVersion) && proof.contractVersion > 0;
    if (!validProof || record.status !== 'pending_origin_consent' || record.pendingOrigin !== cleanOrigin
      || !proofDigest) {
      throw browserError('BROWSER_ORIGIN_CONSENT_INVALID', 'approved browser origin consent is required', 409);
    }
    const grants = (record.grants || []).filter((grant) => !(grant.origin === cleanOrigin && grant.capability === capability));
    if (grants.length >= 16) throw browserError('BROWSER_GRANT_LIMIT', 'managed browser grant limit reached', 409);
    grants.push({ origin: cleanOrigin, capability, grantedAtMs: this.now() });
    const lastConsentConsumption = { proofDigest, interactionId: proof.interactionId,
      requestDigest: pending.requestDigest, contractVersion: proof.contractVersion, consumedAtMs: this.now() };
    const saved = await this._save({ ...record, interactionId: proof.interactionId, grants, lastConsentConsumption,
      pendingConsent: null, pendingOrigin: '', status: 'agent_operating' });
    return { ref: saved.ref, origin: cleanOrigin, grant: { origin: cleanOrigin, capability } };
  }

  async navigate(input) {
    return this._withContextLock(input.contextId, () => this._navigate(input));
  }

  async _navigate(input) {
    const callIdentity = requiredCorrelation(input);
    let record = await this._owned(input.contextId, input.ctmSessionId);
    const target = normalizeBrowserUrl(input.url);
    const idempotencyKey = String(input.idempotencyKey || '').trim();
    if (idempotencyKey.length > 512) throw browserError('BROWSER_IDEMPOTENCY_KEY_INVALID', 'browser idempotency key is invalid', 400);
    const operationDigest = idempotencyKey ? crypto.createHash('sha256').update(JSON.stringify({
      // Page/navigation/lease generations are execution fences, not logical
      // operation semantics. Recovery legitimately replaces them while the
      // immutable context/call/URL operation stays the same.
      contextId: record.contextId, ...callIdentity, url: target.url,
    })).digest('hex') : '';
    if (idempotencyKey && record.operationReceipts?.[idempotencyKey]) {
      const prior = record.operationReceipts[idempotencyKey];
      if (prior.operationDigest !== operationDigest) throw browserError('BROWSER_IDEMPOTENCY_CONFLICT', 'browser operation idempotency conflict', 409);
      const beforeRecoveryRef = prior.result?.ref || publicRef(record);
      const current = await this._ensureOpen(record);
      const currentRef = publicRef(current);
      const pageRecovered = beforeRecoveryRef.pageId !== currentRef.pageId
        || beforeRecoveryRef.navigationEpoch !== currentRef.navigationEpoch
        || beforeRecoveryRef.leaseGeneration !== currentRef.leaseGeneration;
      if (pageRecovered) {
        const receipts = { ...(current.operationReceipts || {}) };
        receipts[idempotencyKey] = { ...prior, result: { ...prior.result, ref: currentRef, origin: current.origin } };
        record = (await this._save({ ...current, operationReceipts: receipts })).record;
      }
      return { ...prior.result, ref: publicRef(record), origin: record.origin,
        receiptId: prior.receiptId, replayed: true,
        ...(pageRecovered ? { pageRecovered: true, domSurvived: false } : {}) };
    }
    record = await this._fenced(input, 'origin_read', 'navigate');
    this._requireGrant(record, target.origin, 'origin_read');
    const priorProcessGeneration = record.processGeneration;
    record = await this._ensureProcessOwnership(record, { allowTakeover: true });
    if (priorProcessGeneration !== record.processGeneration) {
      throw browserError('BROWSER_RECOVERED_REFERENCE_STALE', 'browser recovered with a new page reference', 409,
        { ref: publicRef(record) });
    }
    const existing = await this._boundHandle(record, { required: false });
    if (existing && typeof this.adapter.isLive === 'function' && !this.adapter.isLive(existing)) {
      record = await this._recoverIdentity(record);
      throw browserError('BROWSER_RECOVERED_REFERENCE_STALE', 'browser recovered with a new page reference', 409,
        { ref: publicRef(record) });
    }
    // The CAS below is the cross-process command reservation. Validation and the
    // new epoch become durable before either open() or navigate() can affect a page.
    record = (await this._save({ ...record, navigationEpoch: record.navigationEpoch + 1,
      status: 'navigating', lastCallIdentity: callIdentity })).record;
    const handle = await this._openCurrent(record, { restore: false });
    try {
      const result = await this.adapter.navigate(handle, {
        url: target.url,
        allowedOrigins: this._allowedOrigins(record),
        contextId: record.contextId,
        pageId: record.pageId,
        navigationEpoch: record.navigationEpoch,
        providerTurnId: callIdentity.providerTurnId,
        toolCallId: callIdentity.toolCallId,
      });
      const finalTarget = normalizeBrowserUrl(result?.url || target.url);
      this._requireGrant(record, finalTarget.origin, 'origin_read');
      record = (await this._save({ ...record, lastUrl: finalTarget.url, origin: finalTarget.origin,
        documentGeneration: String(result?.documentGeneration || ''), status: 'agent_operating' })).record;
      let response = { ref: publicRef(record), origin: record.origin, title: String(result?.title || '').slice(0, 512) };
      if (idempotencyKey) {
        const receiptId = this.idFactory('browser_receipt');
        const receipts = { ...(record.operationReceipts || {}), [idempotencyKey]: {
          receiptId, operationDigest,
          // Durable replay stores no page content/title, only safe operation identity.
          result: { ref: response.ref, origin: response.origin },
          completedAtMs: this.now(),
        } };
        const entries = Object.entries(receipts).sort((a, b) => Number(a[1].completedAtMs) - Number(b[1].completedAtMs));
        while (entries.length > 100) { const [oldest] = entries.shift(); delete receipts[oldest]; }
        record = (await this._save({ ...record, operationReceipts: receipts })).record;
        response = { ...response, receiptId };
      }
      return response;
    } catch (error) {
      if (error?.code === 'BROWSER_CROSS_ORIGIN_REDIRECT') {
        const requestedOrigin = normalizeOrigin(error.requestedOrigin);
        this._incrementMetric('cross_origin_suspensions', 1, { capabilityClass: 'origin_read' });
        record = (await this._save({ ...record, status: 'pending_origin_consent', pendingOrigin: requestedOrigin,
          pendingConsent: this._newPendingConsent(record, requestedOrigin, 'origin_read', callIdentity) })).record;
        throw browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'cross-origin navigation requires a separate origin grant', 409,
          { origin: requestedOrigin, ref: publicRef(record), requiredGrant: this._requiredGrant(record) });
      }
      throw error;
    }
  }

  async observe(input) {
    return this._withContextLock(input.contextId, () => this._observe(input));
  }

  async beginAuthHandoff(input) {
    return this._withContextLock(input.contextId, async () => {
      const callIdentity = requiredCorrelation(input);
      let record = await this._fenced(input, 'origin_read', 'observe');
      record = await this._ensureOpen(record);
      if (!this._sameRef(record, input)) throw browserError('BROWSER_RECOVERED_REFERENCE_STALE', 'browser recovered with a new page reference', 409, { ref: publicRef(record) });
      const handle = await this._boundHandle(record, { required: true });
      if (typeof this.adapter.detectAuthentication !== 'function') {
        throw browserError('BROWSER_AUTH_DETECTOR_UNAVAILABLE', 'browser authentication detector is unavailable', 503);
      }
      const evidence = await this.adapter.detectAuthentication(handle, { fixture: input.evidence,
        allowedOrigin: record.origin, contextId: record.contextId, pageId: record.pageId,
        navigationEpoch: record.navigationEpoch, ...callIdentity });
      const detector = String(evidence?.detector || '');
      const authoritative = (detector === 'http_challenge' && [401, 403].includes(Number(evidence?.status)))
        || (detector === 'login_form' && evidence?.role === 'form')
        || (detector === 'sso_redirect' && typeof evidence?.origin === 'string')
        || (detector === 'passkey_prompt' || detector === 'captcha');
      if (!authoritative) throw browserError('BROWSER_AUTH_EVIDENCE_INVALID', 'authoritative authentication evidence is required', 409);
      const predicate = evidence?.completionPredicate;
      if (!predicate || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(String(predicate.id || ''))
        || !Number.isSafeInteger(predicate.version) || predicate.version < 1
        || normalizeOrigin(predicate.expectedOrigin) !== record.origin
        || !/^[a-f0-9]{64}$/.test(String(predicate.targetFingerprint || ''))
        || typeof predicate.beforeDocumentGeneration !== 'string' || !predicate.beforeDocumentGeneration
        || !Number.isSafeInteger(predicate.beforeStatus)) {
        throw browserError('BROWSER_AUTH_PREDICATE_INVALID', 'registered authentication completion predicate is required', 400);
      }
      record = (await this._save({ ...record, status: 'waiting_user_auth', controlOwner: 'none',
        interactionId: String(input.interactionId || record.interactionId || record.lastConsentConsumption?.interactionId || ''),
        leaseGeneration: this.idFactory('lease'), authPredicate: {
          id: predicate.id, version: predicate.version, expectedOrigin: record.origin,
          targetFingerprint: predicate.targetFingerprint,
          beforeDocumentGeneration: predicate.beforeDocumentGeneration, beforeStatus: predicate.beforeStatus,
        }, authEvidence: { detector, status: Number(evidence?.status || predicate.beforeStatus),
          documentGeneration: predicate.beforeDocumentGeneration, observedAtMs: this.now() },
        authCycleId: this.idFactory('auth_cycle'),
        lastCallIdentity: callIdentity })).record;
      this._rebindLocalHandle(record);
      this._emit({ type: 'browser.auth_boundary', interactionId: record.interactionId,
        adapter: record.mode === 'external' ? 'external' : 'managed',
        detectorClass: detector, pageId: record.pageId, navigationEpoch: record.navigationEpoch });
      return { state: record.status, ref: publicRef(record), predicate: { ...record.authPredicate } };
    });
  }

  _authActionIdentity(record, input, action, callIdentity) {
    const key = String(input.actionIdempotencyKey || '').trim();
    const suppliedDigest = String(input.actionDigest || '').trim().toLowerCase();
    if (!key && !suppliedDigest) return null;
    if (!key || key.length > 512 || !/^[a-f0-9]{64}$/.test(suppliedDigest)) {
      throw browserError('BROWSER_IDEMPOTENCY_KEY_INVALID', 'browser auth action identity is invalid', 400);
    }
    if (!record.authCycleId) throw browserError('BROWSER_AUTH_STATE_INVALID', 'browser auth cycle is unavailable', 409);
    return { key, action, authCycleId: record.authCycleId, receiptId: this.idFactory('browser_auth_receipt'),
      operationDigest: digestObject({ action, actionDigest: suppliedDigest, authCycleId: record.authCycleId,
        contextId: record.contextId, ...callIdentity }) };
  }

  _authActionReplay(record, identity) {
    return authActionReplay(record, identity);
  }

  _recordAuthActionReceipt(record, identity, result) {
    if (!identity) return record;
    const receipts = { ...(record.authActionReceipts || {}), [identity.key]: {
      receiptId: identity.receiptId, operationDigest: identity.operationDigest,
      authCycleId: identity.authCycleId, action: identity.action, completedAtMs: this.now(),
      result: { state: result.state, ref: { ...result.ref }, ...(result.reason ? { reason: result.reason } : {}),
        ...(result.predicate ? { predicate: { id: result.predicate.id, version: result.predicate.version } } : {}) },
    } };
    const entries = Object.entries(receipts).sort((left, right) => Number(left[1].completedAtMs) - Number(right[1].completedAtMs));
    while (entries.length > 32) { const [oldest] = entries.shift(); delete receipts[oldest]; }
    return { ...record, authActionReceipts: receipts };
  }

  async takeUserControl(input) {
    return this._withContextLock(input.contextId, async () => {
      const callIdentity = requiredCorrelation(input);
      let record = await this._owned(input.contextId, input.ctmSessionId);
      const action = this._authActionIdentity(record, input, 'take_control', callIdentity);
      const replay = this._authActionReplay(record, action);
      if (replay) return replay;
      if (record.status !== 'waiting_user_auth' || record.controlOwner !== 'none') {
        throw browserError('BROWSER_AUTH_STATE_INVALID', 'browser is not waiting for user authentication', 409);
      }
      if (record.pageId !== input.pageId || record.leaseGeneration !== input.leaseGeneration) {
        throw browserError('BROWSER_CONTROL_LEASE_STALE', 'browser control lease is stale', 409);
      }
      const next = { ...record, status: 'user_operating_sensitive', controlOwner: 'user',
        leaseGeneration: this.idFactory('lease'), sensitiveSinceMs: this.now() };
      const result = { state: next.status, ref: publicRef(next) };
      record = (await this._save(this._recordAuthActionReceipt(next, action, result))).record;
      this._rebindLocalHandle(record);
      this._emit({ type: 'browser.control_transferred', interactionId: input.interactionId || record.interactionId,
        contextId: record.contextId, pageId: record.pageId, oldOwner: 'none', newOwner: 'user',
        leaseGeneration: record.leaseGeneration, reason: 'authentication_takeover', latencyMs: 0 });
      await this.checkpoint('after_auth_take_control_committed', { contextId: record.contextId });
      return { ...result, ref: publicRef(record), ...(action ? { receiptId: action.receiptId } : {}) };
    });
  }

  async completeAuthHandoff(input) {
    return this._withContextLock(input.contextId, async () => {
      const callIdentity = requiredCorrelation(input);
      let record = await this._owned(input.contextId, input.ctmSessionId);
      const action = this._authActionIdentity(record, input, 'hand_back', callIdentity);
      const replay = this._authActionReplay(record, action);
      if (replay) return replay;
      if (record.status !== 'user_operating_sensitive' || record.controlOwner !== 'user' || !record.authPredicate) {
        throw browserError('BROWSER_AUTH_STATE_INVALID', 'browser is not under sensitive user control', 409);
      }
      if (!this._sameRef(record, input) || input.controlOwner !== 'user'
        || String(input.authCycleId || '') !== record.authCycleId
        || record.lastCallIdentity?.providerTurnId !== callIdentity.providerTurnId
        || record.lastCallIdentity?.toolCallId !== callIdentity.toolCallId) {
        throw browserError('BROWSER_AUTH_HANDOFF_STALE', 'browser authentication handoff reference is stale', 409,
          { ref: publicRef(record) });
      }
      if (input.predicateResult != null) {
        throw browserError('BROWSER_AUTH_PREDICATE_INVALID', 'authentication completion cannot be supplied by the caller', 400);
      }
      record = await this._ensureProcessOwnership(record, { allowTakeover: true });
      if (record.status !== 'user_operating_sensitive' || record.controlOwner !== 'user') {
        record = (await this._save({ ...record, status: 'user_operating_sensitive', controlOwner: 'user',
          leaseGeneration: this.idFactory('lease') })).record;
      }
      const handle = await this._openCurrent(record);
      if (typeof this.adapter.evaluateAuthPredicate !== 'function') {
        throw browserError('BROWSER_AUTH_DETECTOR_UNAVAILABLE', 'browser authentication predicate evaluator is unavailable', 503);
      }
      const result = await this.adapter.evaluateAuthPredicate(handle, { predicate: { ...record.authPredicate },
        allowedOrigin: record.origin, contextId: record.contextId, pageId: record.pageId,
        navigationEpoch: record.navigationEpoch, ...callIdentity });
      let actualOrigin;
      try { actualOrigin = normalizeOrigin(result?.origin); }
      catch { actualOrigin = ''; }
      const passed = result?.authenticated === true && result?.identityTransition === true
        && actualOrigin === record.authPredicate.expectedOrigin
        && typeof result?.documentGeneration === 'string' && result.documentGeneration.length > 0;
      if (!passed) {
        const response = { state: 'user_operating_sensitive',
          reason: String(result?.reason || 'predicate_not_satisfied').slice(0, 128), ref: publicRef(record) };
        if (!action) return response;
        record = (await this._save(this._recordAuthActionReceipt(record, action, response))).record;
        await this.checkpoint('after_auth_hand_back_committed', { contextId: record.contextId });
        return { ...response, ref: publicRef(record), receiptId: action.receiptId };
      }
      const next = { ...record, status: 'resolved', controlOwner: 'agent',
        leaseGeneration: this.idFactory('lease'), navigationEpoch: record.navigationEpoch + 1,
        documentGeneration: result.documentGeneration, authResolvedAtMs: this.now(),
        lastCallIdentity: callIdentity };
      const response = { state: 'resolved', ref: publicRef(next),
        predicate: { id: next.authPredicate.id, version: next.authPredicate.version } };
      record = (await this._save(this._recordAuthActionReceipt(next, action, response))).record;
      this._rebindLocalHandle(record);
      const takeoverDurationMs = Math.max(0, this.now() - Number(record.sensitiveSinceMs || this.now()));
      this._emit({ type: 'browser.control_transferred', interactionId: input.interactionId || record.interactionId,
        contextId: record.contextId, pageId: record.pageId, oldOwner: 'user', newOwner: 'agent',
        leaseGeneration: record.leaseGeneration, reason: 'authentication_resolved', latencyMs: takeoverDurationMs });
      this._emit({ type: 'browser.auth_resolved', interactionId: input.interactionId || record.interactionId,
        predicateId: record.authPredicate.id,
        predicateVersion: record.authPredicate.version, pageId: record.pageId,
        navigationEpoch: record.navigationEpoch,
        latencyMs: Math.max(0, this.now() - Number(record.authEvidence?.observedAtMs || this.now())),
        resolutionRoute: record.mode === 'external' ? 'external_attachment' : 'managed_browser' });
      this._observeMetric('takeover_duration_ms', takeoverDurationMs,
        { browserMode: record.mode === 'external' ? 'external' : 'managed' });
      await this.checkpoint('after_auth_hand_back_committed', { contextId: record.contextId });
      return { ...response, ref: publicRef(record), ...(action ? { receiptId: action.receiptId } : {}) };
    });
  }

  async action(input) {
    return this._withContextLock(input.contextId, async () => {
      const callIdentity = requiredCorrelation(input);
      const operation = String(input.operation || '');
      if (!ACTIONS.has(operation)) throw browserError('BROWSER_ACTION_INVALID', 'browser action is invalid', 400);
      const idempotencyKey = String(input.idempotencyKey || '').trim();
      if (idempotencyKey.length > 512) throw browserError('BROWSER_IDEMPOTENCY_KEY_INVALID', 'browser idempotency key is invalid', 400);
      if (UNSAFE_ACTIONS.has(operation) && !idempotencyKey) {
        throw browserError('BROWSER_IDEMPOTENCY_KEY_REQUIRED', 'unsafe browser action requires authoritative idempotency identity', 400);
      }
      let current = await this._owned(input.contextId, input.ctmSessionId);
      const canonicalTarget = input.target == null ? input.target : {
        ref: String(input.target.ref || ''), navigationEpoch: Number(input.target.navigationEpoch),
      };
      const operationPayload = { contextId: current.contextId, ...callIdentity,
        operation, target: canonicalTarget, text: input.text, values: input.values, deltaY: input.deltaY,
        timeoutMs: input.timeoutMs, paths: input.paths };
      const operationDigest = digestObject(operationPayload);
      // v1 records used caller-controlled nested object insertion order. Accept
      // their exact digest only for replay; all new writes use canonicalTarget.
      const legacyOperationDigest = digestObject({ ...operationPayload, target: input.target });
      if (idempotencyKey && current.operationReceipts?.[idempotencyKey]) {
        const receipt = current.operationReceipts[idempotencyKey];
        if (![operationDigest, legacyOperationDigest].includes(receipt.operationDigest)) throw browserError('BROWSER_IDEMPOTENCY_CONFLICT', 'browser operation idempotency conflict', 409);
        if (!receipt.result?.safeResult) throw browserError('BROWSER_ACTION_OUTCOME_UNKNOWN',
          'browser action outcome is unknown and requires explicit user retry', 409, { ref: publicRef(current) });
        return { ref: publicRef(current), origin: current.origin,
          result: publicCompletedActionResult(receipt.result.safeResult), receiptId: receipt.receiptId, replayed: true };
      }
      if (idempotencyKey && current.operationEffects?.[idempotencyKey]) {
        const effect = current.operationEffects[idempotencyKey];
        if (![operationDigest, legacyOperationDigest].includes(effect.operationDigest)) throw browserError('BROWSER_IDEMPOTENCY_CONFLICT', 'browser operation idempotency conflict', 409);
        throw browserError('BROWSER_ACTION_OUTCOME_UNKNOWN', 'browser action outcome is unknown and requires explicit user retry', 409,
          { ref: publicRef(current) });
      }
      let record = await this._fenced(input, ACTION_CAPABILITY[operation], 'action');
      const target = input.target;
      if (!target || !/^node_[a-zA-Z0-9._:-]{1,240}$/.test(String(target.ref || ''))
        || Number(target.navigationEpoch) !== record.navigationEpoch) {
        throw browserError('BROWSER_DOM_REF_STALE', 'browser DOM reference is stale', 409);
      }
      const snapshot = record.domSnapshot;
      if (!snapshot || String(input.snapshotRevision || '') !== snapshot.revision
        || snapshot.documentGeneration !== record.documentGeneration || snapshot.pageId !== record.pageId
        || snapshot.leaseGeneration !== record.leaseGeneration || snapshot.navigationEpoch !== record.navigationEpoch
        || !snapshot.refs[target.ref]) {
        throw browserError('BROWSER_DOM_REF_STALE', 'browser DOM reference is stale', 409);
      }
      let consequentialApproved = false;
      if (input.approvalInteractionId != null && this.approvalValidator) {
        const approvalInteractionId = required(input.approvalInteractionId, 'approval_interaction_id');
        if (record.approvalConsumptions?.[approvalInteractionId]) {
          throw browserError('BROWSER_ACTION_APPROVAL_REQUIRED', 'consequential browser approval was already consumed', 409);
        }
        consequentialApproved = await this.approvalValidator({ ...input, approvalInteractionId, operationDigest }, record) === true;
        if (consequentialApproved) {
          record = (await this._save({ ...record, approvalConsumptions: {
            ...(record.approvalConsumptions || {}), [approvalInteractionId]: { operationDigest,
              consumedAtMs: this.now() },
          } })).record;
        }
      }
      if (input.consequential === true && !consequentialApproved) {
        throw browserError('BROWSER_ACTION_APPROVAL_REQUIRED', 'consequential browser action requires explicit approval', 409);
      }
      if (operation === 'type') {
        const text = String(input.text ?? '');
        if (Buffer.byteLength(text) > MAX_ACTION_TEXT_BYTES) throw browserError('BROWSER_ACTION_LIMIT', 'browser action input is too large', 413);
        if (/password|passcode|otp|mfa|captcha|secret/i.test(String(target.ref))) {
          throw browserError('BROWSER_SENSITIVE_INPUT_FORBIDDEN', 'agent input into sensitive authentication controls is forbidden', 409);
        }
      }
      if (operation === 'select' && (!Array.isArray(input.values) || input.values.length < 1 || input.values.length > 20
        || input.values.some((value) => Buffer.byteLength(String(value)) > 512))) {
        throw browserError('BROWSER_ACTION_LIMIT', 'browser selection is invalid', 400);
      }
      if (operation === 'scroll' && (!Number.isFinite(input.deltaY) || Math.abs(input.deltaY) > 10_000)) {
        throw browserError('BROWSER_ACTION_LIMIT', 'browser scroll is invalid', 400);
      }
      const safeInput = { operation, target: { ref: snapshot.refs[target.ref], navigationEpoch: record.navigationEpoch }, ...callIdentity };
      if (consequentialApproved) safeInput.consequentialApproved = true;
      if (operation === 'type') safeInput.text = String(input.text ?? '');
      if (operation === 'select') safeInput.values = input.values.map(String);
      if (operation === 'scroll') safeInput.deltaY = input.deltaY;
      if (operation === 'waitFor') safeInput.timeoutMs = Math.min(10_000, Math.max(1, Number(input.timeoutMs) || 1_000));
      let stagedUpload;
      if (operation === 'upload') {
        stagedUpload = await this._validatedUploadPaths(input.paths);
        safeInput.paths = stagedUpload.paths;
        safeInput.uploadFiles = stagedUpload.files;
      }
      let result;
      try {
        record = await this._ensureOpen(record);
        if (!this._sameRef(record, input)) throw browserError('BROWSER_RECOVERED_REFERENCE_STALE', 'browser recovered with a new page reference', 409, { ref: publicRef(record) });
        const handle = await this._boundHandle(record, { required: true });
        if (typeof this.adapter.action !== 'function') throw browserError('BROWSER_ACTION_UNAVAILABLE', 'browser action is unavailable', 503);
        if (idempotencyKey && UNSAFE_ACTIONS.has(operation)) {
          const operationEffects = { ...(record.operationEffects || {}), [idempotencyKey]: {
            status: 'prepared', operationDigest, preparedAtMs: this.now(),
          } };
          record = (await this._save({ ...record, operationEffects })).record;
        }
        try {
          result = await this._callAdapter(() => this.adapter.action(handle, safeInput), async () => ({ ref: publicRef(record) }));
        } catch (error) {
          if (error?.code !== 'BROWSER_ACTION_APPROVAL_REQUIRED') throw error;
          // The adapter's authoritative classification occurs before the effect.
          // Clear the prepared marker so the exact approved continuation may run;
          // a crash before this commit remains conservatively outcome-unknown.
          if (idempotencyKey && record.operationEffects?.[idempotencyKey]) {
            const operationEffects = { ...record.operationEffects };
            delete operationEffects[idempotencyKey];
            record = (await this._save({ ...record, operationEffects })).record;
          }
          throw browserError('BROWSER_ACTION_APPROVAL_REQUIRED',
            'consequential browser action requires explicit approval', 409, {
              ref: publicRef(record), origin: record.origin, operation, operationDigest,
              targetFingerprint: digestObject({ snapshotRevision: snapshot.revision,
                targetRef: target.ref, navigationEpoch: record.navigationEpoch, operation }),
              snapshotRevision: snapshot.revision,
            });
        }
      } finally {
        if (stagedUpload) await stagedUpload.cleanup();
      }
      const actual = normalizeBrowserUrl(result?.url || record.lastUrl);
      this._requireGrant(record, actual.origin, ACTION_CAPABILITY[operation]);
      if (operation === 'download' && (!Number.isSafeInteger(result?.result?.bytes) || result.result.bytes < 0
        || result.result.bytes > MAX_DOWNLOAD_BYTES)) throw browserError('BROWSER_DOWNLOAD_LIMIT', 'browser download exceeds the allowed size', 413);
      if (operation === 'download' && (!/^[a-f0-9]{64}$/.test(String(result?.result?.sha256 || ''))
        || typeof result?.result?.mimeType !== 'string' || result.result.mimeType.length > 128)) {
        throw browserError('BROWSER_DOWNLOAD_INVALID', 'browser download result is invalid', 502);
      }
      const generation = String(result?.documentGeneration || '');
      if (operation === 'download' && record.documentGeneration && generation && generation !== record.documentGeneration) {
        record = (await this._save({ ...record, navigationEpoch: record.navigationEpoch + 1,
          documentGeneration: generation, lastUrl: actual.url, lastCallIdentity: callIdentity })).record;
      } else if (record.documentGeneration && generation && generation !== record.documentGeneration) {
        record = (await this._save({ ...record, navigationEpoch: record.navigationEpoch + 1,
          documentGeneration: generation, lastUrl: actual.url, lastCallIdentity: callIdentity })).record;
        throw browserError('BROWSER_NAVIGATION_STALE', 'page changed during browser action', 409, { ref: publicRef(record) });
      }
      let response = { ref: publicRef(record), origin: actual.origin, result: result?.result || { ok: true } };
      if (idempotencyKey) {
        const receiptId = this.idFactory('browser_receipt');
        const safeResult = safeCompletedActionResult(operation, response.result);
        const operationReceipts = { ...(record.operationReceipts || {}), [idempotencyKey]: {
          receiptId, operationDigest, completedAtMs: this.now(),
          result: { ref: response.ref, origin: response.origin, safeResult },
        } };
        const operationEffects = UNSAFE_ACTIONS.has(operation) ? { ...(record.operationEffects || {}), [idempotencyKey]: {
          ...(record.operationEffects?.[idempotencyKey] || { preparedAtMs: this.now() }), status: 'completed',
          operationDigest, completedAtMs: this.now(),
        } } : record.operationEffects;
        record = (await this._save({ ...record, operationReceipts, operationEffects, domSnapshot: null })).record;
        response = { ...response, ref: publicRef(record), receiptId };
      } else {
        record = (await this._save({ ...record, domSnapshot: null })).record;
        response = { ...response, ref: publicRef(record) };
      }
      return response;
    });
  }

  async _validatedUploadPaths(values) {
    return stageUploadFiles({ paths: values, roots: this.uploadRoots,
      stageDir: path.join(this.dataDir, 'browser-upload-stage'), maxFiles: 8, maxBytes: MAX_UPLOAD_BYTES,
      checkpoint: this.checkpoint });
  }

  async attachExternal(input) {
    const callIdentity = requiredCorrelation(input);
    const ctmSessionId = required(input.ctmSessionId, 'session_id');
    const idempotencyKey = required(input.idempotencyKey, 'idempotency_key');
    if (input.userAction !== 'attach_one_tab' || !required(input.attachmentToken, 'attachment_token')) {
      throw browserError('BROWSER_EXTERNAL_CONSENT_REQUIRED', 'explicit one-tab attachment is required', 409);
    }
    if (typeof this.adapter.prepareExternal !== 'function' || typeof this.adapter.attachPreparedExternal !== 'function'
      || typeof this.adapter.reconcilePreparedExternal !== 'function') {
      throw browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser attachment is unavailable', 503);
    }
    const origin = normalizeOrigin(input.origin);
    const attachDigest = digestObject({ action: 'attach_external', origin, userAction: input.userAction,
      attachmentTokenDigest: digestObject(String(input.attachmentToken)), ...callIdentity });
    const prior = (await this.registry.listOwned(ctmSessionId)).find((record) => record.externalAttachKey === idempotencyKey);
    if (prior) {
      if (prior.externalAttachDigest !== attachDigest) throw browserError('BROWSER_IDEMPOTENCY_CONFLICT', 'browser external attach idempotency conflict', 409);
      if (prior.status === 'agent_operating' && prior.opaqueTabHandle) return { mode: 'external',
        opaqueTabHandle: prior.opaqueTabHandle, origin: prior.origin,
        ref: prior.externalAttachReceipt?.ref || publicRef(prior),
        receiptId: prior.externalAttachReceipt?.receiptId, replayed: true };
      if (prior.externalRevoke && prior.externalRevoke.status !== 'completed') {
        throw browserError('BROWSER_EXTERNAL_REVOKE_OUTCOME_UNKNOWN',
          'external browser revocation outcome requires reconciliation', 409, { ref: publicRef(prior) });
      }
      if (!['external_prepared', 'external_unknown'].includes(prior.status)) {
        throw browserError('BROWSER_CONTEXT_REVOKED', 'external browser attachment is no longer active', 409);
      }
      return this._completePreparedExternalAttach(prior, { reconcileFirst: true });
    }
    const contextId = this.idFactory('ctx');
    const attachOperationId = this.idFactory('external_attach_operation');
    const prepared = await this.adapter.prepareExternal({ origin, attachmentToken: input.attachmentToken,
      operationId: attachOperationId });
    if (!prepared?.preparedHandle || normalizeOrigin(prepared.origin) !== origin) {
      throw browserError('BROWSER_EXTERNAL_INVALID', 'external browser attachment reservation is invalid', 502);
    }
    let record;
    try { record = await this.registry.putWithLimits({ contextId, ctmSessionId, pageId: this.idFactory('page'),
      navigationEpoch: 0, leaseGeneration: this.idFactory('lease'), controlOwner: 'agent',
      processGeneration: this.processGeneration, ownerPid: process.pid,
      profileDir: path.join(this.dataDir, 'browser-external', contextId), lastUrl: `${origin}/`, origin,
      grants: [{ origin, capability: 'origin_read', grantedAtMs: this.now() }], status: 'external_prepared',
      pendingOrigin: '', pendingConsent: null, lastCallIdentity: callIdentity, mode: 'external',
      interactionId: String(input.interactionId || ''),
      externalAttachment: { attachmentToken: String(input.attachmentToken), preparedHandle: String(prepared.preparedHandle),
        attachOperationId },
      externalAttachKey: idempotencyKey, externalAttachDigest: attachDigest,
      createdAtMs: this.now(), updatedAtMs: this.now(), lastActiveAtMs: this.now(),
    }, { maxPerSession: this.maxContextsPerSession, maxGlobal: this.maxContextsGlobal }); }
    catch (error) {
      await this.adapter.revokeExternal({ ...prepared,
        revokeOperationId: this.idFactory('external_prepare_rollback_operation') })
        .catch((revokeError) => this._reportFailure('external-prepare-rollback', revokeError));
      throw error;
    }
    await this.checkpoint('after_external_reservation_committed', { contextId });
    return this._completePreparedExternalAttach(record, { reconcileFirst: false });
  }

  async _completePreparedExternalAttach(record, { reconcileFirst = false } = {}) {
    const { contextId, ctmSessionId, origin } = record;
    let attached;
    if (reconcileFirst) {
      const reconciled = await this.adapter.reconcilePreparedExternal({ origin, ...record.externalAttachment });
      if (reconciled?.status === 'applied') attached = reconciled;
      else if (reconciled?.status !== 'not_applied') {
        record = (await this._save({ ...record, status: 'external_unknown' })).record;
        throw browserError('BROWSER_EXTERNAL_OUTCOME_UNKNOWN',
          'external browser attachment outcome is unknown and requires reconciliation', 409, { ref: publicRef(record) });
      }
    }
    try {
      if (!attached) attached = await this.adapter.attachPreparedExternal({ origin, ...record.externalAttachment });
    } catch (error) {
      record = (await this._save({ ...record, status: 'external_unknown' })).record;
      throw browserError('BROWSER_EXTERNAL_OUTCOME_UNKNOWN', 'external browser attachment outcome is unknown and requires reconciliation', 409,
        { ref: publicRef(record) });
    }
    await this.checkpoint('after_external_attach_effect', { contextId });
    if (!attached?.opaqueTabHandle || normalizeOrigin(attached.origin) !== origin) {
      await this.adapter.revokeExternal({ ...record.externalAttachment,
        revokeOperationId: this.idFactory('external_invalid_rollback_operation') })
        .catch((error) => this._reportFailure('external-reservation-rollback', error));
      await this.registry.delete(contextId, ctmSessionId);
      throw browserError('BROWSER_EXTERNAL_INVALID', 'external browser attachment is invalid', 502);
    }
    const receiptId = this.idFactory('browser_external_attach_receipt');
    const attachedRecord = { ...record, status: 'agent_operating',
      opaqueTabHandle: String(attached.opaqueTabHandle).slice(0, 512),
      externalAttachment: { ...record.externalAttachment, opaqueTabHandle: String(attached.opaqueTabHandle).slice(0, 512) } };
    record = (await this._save({ ...attachedRecord, externalAttachReceipt: {
      receiptId, completedAtMs: this.now(), ref: publicRef(attachedRecord),
    } })).record;
    const handle = attached.handle || { external: true, opaqueTabHandle: attached.opaqueTabHandle };
    handle.ctmBinding = { contextId, processGeneration: this.processGeneration, pageId: record.pageId, leaseGeneration: record.leaseGeneration };
    this.handles.set(contextId, handle);
    return { mode: 'external', opaqueTabHandle: record.opaqueTabHandle, origin,
      ref: record.externalAttachReceipt.ref, receiptId };
  }

  async revokeExternal(input) {
    return this._withContextLock(input.contextId, async () => {
      requiredCorrelation(input);
      const idempotencyKey = required(input.idempotencyKey, 'idempotency_key');
      let record = await this._owned(input.contextId, input.ctmSessionId);
      if (record.mode !== 'external') throw browserError('BROWSER_EXTERNAL_INVALID', 'browser context is not externally attached', 409);
      const revokeDigest = digestObject({ action: 'revoke_external', contextId: record.contextId,
        ...requiredCorrelation(input) });
      if (record.externalRevoke?.idempotencyKey === idempotencyKey) {
        if (record.externalRevoke.digest !== revokeDigest) throw browserError('BROWSER_IDEMPOTENCY_CONFLICT', 'browser external revoke idempotency conflict', 409);
        if (record.externalRevoke.status === 'completed' && record.status === 'revoked') {
          return { state: 'revoked', ref: publicRef(record), receiptId: record.externalRevoke.receiptId, replayed: true };
        }
        return this._completeExternalRevoke(record, { reconcileFirst: true, terminalStatus: 'revoked' });
      }
      if (record.status === 'revoked') return { state: 'revoked', ref: publicRef(record), replayed: true };
      const revokeOperationId = this.idFactory('external_revoke_operation');
      record = (await this._save({ ...record,
        externalAttachment: { ...record.externalAttachment, revokeOperationId },
        externalRevoke: { status: 'prepared', idempotencyKey, digest: revokeDigest,
          operationId: revokeOperationId, terminalStatus: 'revoked', preparedAtMs: this.now() } })).record;
      await this.checkpoint('after_external_revoke_prepared', { contextId: record.contextId });
      return this._completeExternalRevoke(record, { reconcileFirst: false, terminalStatus: 'revoked' });
    });
  }

  _externalRevokeTarget(record) {
    return { ...record.externalAttachment, origin: record.origin,
      handle: this.handles.get(record.contextId), revokeOperationId: record.externalRevoke?.operationId };
  }

  async _completeExternalRevoke(record, { reconcileFirst, terminalStatus }) {
    const target = this._externalRevokeTarget(record);
    if (reconcileFirst) {
      const reconciled = await this.adapter.reconcileRevokeExternal(target);
      if (reconciled?.status === 'applied') return this._finalizeExternalRevoke(record, terminalStatus);
      if (reconciled?.status !== 'not_applied') {
        record = (await this._save({ ...record, status: 'external_unknown', externalRevoke: {
          ...record.externalRevoke, status: 'unknown', failedAtMs: this.now(),
        } })).record;
        throw browserError('BROWSER_EXTERNAL_REVOKE_OUTCOME_UNKNOWN',
          'external browser revocation outcome requires reconciliation', 409, { ref: publicRef(record) });
      }
    }
    try { await this.adapter.revokeExternal(target); }
    catch (error) {
      record = (await this._save({ ...record, status: 'external_unknown', externalRevoke: {
        ...record.externalRevoke, status: 'unknown', failedAtMs: this.now(),
      } })).record;
      throw browserError('BROWSER_EXTERNAL_REVOKE_OUTCOME_UNKNOWN',
        'external browser revocation outcome requires reconciliation', 409, { ref: publicRef(record) });
    }
    await this.checkpoint('after_external_revoke_effect', { contextId: record.contextId });
    return this._finalizeExternalRevoke(record, terminalStatus);
  }

  async _finalizeExternalRevoke(record, terminalStatus) {
    this.handles.delete(record.contextId);
    const receiptId = this.idFactory('browser_external_receipt');
    const saved = (await this._save({ ...record, status: terminalStatus, controlOwner: 'none',
      leaseGeneration: this.idFactory('lease'), terminalAtMs: this.now(), externalRevoke: {
        ...record.externalRevoke, status: 'completed', receiptId, completedAtMs: this.now(),
      } })).record;
    return { state: terminalStatus, ref: publicRef(saved), receiptId };
  }

  async _observe(input) {
    const callIdentity = requiredCorrelation(input);
    let record = await this._fenced(input, 'origin_read', 'observe');
    this._requireGrant(record, record.origin, 'origin_read');
    record = await this._ensureOpen(record);
    if (!this._sameRef(record, input)) throw browserError('BROWSER_RECOVERED_REFERENCE_STALE', 'browser recovered with a new page reference', 409, { ref: publicRef(record) });
    let observed;
    try {
      const handle = await this._boundHandle(record, { required: true });
      observed = await this._callAdapter(() => this.adapter.observe(handle, {
        screenshot: input.screenshot === true,
        contextId: record.contextId,
        pageId: record.pageId,
        navigationEpoch: record.navigationEpoch,
        providerTurnId: callIdentity.providerTurnId,
        toolCallId: callIdentity.toolCallId,
        allowedOrigin: record.origin,
        allowedOrigins: this._allowedOrigins(record),
      }), async () => {
        record = await this._invalidateTimedOutHandle(record, handle);
        return { ref: publicRef(record) };
      });
    } catch (error) {
      if (error?.code !== 'BROWSER_DOCUMENT_CHANGED') throw error;
      const actual = normalizeBrowserUrl(error.currentUrl || record.lastUrl);
      const generation = required(error.documentGeneration, 'document_generation');
      record = (await this._save({ ...record, navigationEpoch: record.navigationEpoch + 1,
        documentGeneration: generation, lastCallIdentity: callIdentity,
        ...(actual.origin === record.origin
          ? { lastUrl: actual.url, status: 'agent_operating', pendingOrigin: '', pendingConsent: null }
          : { status: 'pending_origin_consent', pendingOrigin: actual.origin,
            pendingConsent: this._newPendingConsent(record, actual.origin, 'origin_read', callIdentity) }) })).record;
      if (actual.origin !== record.origin) {
        throw browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'cross-origin navigation requires a separate origin grant', 409,
          { origin: actual.origin, ref: publicRef(record), requiredGrant: this._requiredGrant(record) });
      }
      throw browserError('BROWSER_NAVIGATION_STALE', 'page changed while browser facts were captured', 409,
        { ref: publicRef(record) });
    }
    observed = this._projectObservation(observed);
    if (observed?.blockedOrigin) {
      const blockedOrigin = normalizeOrigin(observed.blockedOrigin);
      record = (await this._save({ ...record, navigationEpoch: record.navigationEpoch + 1,
        status: 'pending_origin_consent', pendingOrigin: blockedOrigin,
        pendingConsent: this._newPendingConsent(record, blockedOrigin, 'origin_read', callIdentity),
        lastCallIdentity: callIdentity })).record;
      throw browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'cross-origin navigation requires a separate origin grant', 409,
        { origin: blockedOrigin, ref: publicRef(record), requiredGrant: this._requiredGrant(record) });
    }
    const actual = normalizeBrowserUrl(observed?.url || record.lastUrl);
    const observedGeneration = String(observed?.documentGeneration || '');
    const documentReplaced = Boolean(record.documentGeneration && observedGeneration
      && record.documentGeneration !== observedGeneration);
    if (documentReplaced) {
      record = (await this._save({ ...record, navigationEpoch: record.navigationEpoch + 1,
        ...(actual.origin === record.origin
          ? { lastUrl: actual.url, status: 'agent_operating', pendingOrigin: '', pendingConsent: null }
          : { status: 'pending_origin_consent', pendingOrigin: actual.origin,
            pendingConsent: this._newPendingConsent(record, actual.origin, 'origin_read', callIdentity) }),
        documentGeneration: observedGeneration, lastCallIdentity: callIdentity })).record;
      if (actual.origin !== record.origin) {
        throw browserError('BROWSER_ORIGIN_GRANT_REQUIRED', 'cross-origin navigation requires a separate origin grant', 409,
          { origin: actual.origin, ref: publicRef(record), requiredGrant: this._requiredGrant(record) });
      }
      throw browserError('BROWSER_NAVIGATION_STALE', 'page navigated outside the requested browser operation', 409,
        { ref: publicRef(record) });
    }
    if (!record.documentGeneration || actual.url !== record.lastUrl) {
      record = (await this._save({ ...record, lastUrl: actual.url,
        documentGeneration: observedGeneration || record.documentGeneration,
        lastCallIdentity: callIdentity })).record;
    }
    this._requireGrant(record, actual.origin, 'origin_read');
    const snapshotRevision = this.idFactory('snapshot');
    const refs = {};
    const facts = (Array.isArray(observed?.facts) ? observed.facts : []).map((fact) => {
      if (!fact.ref) return fact;
      const opaque = this.idFactory('node');
      refs[opaque] = fact.ref;
      return { ...fact, ref: opaque };
    });
    record = (await this._save({ ...record, domSnapshot: { revision: snapshotRevision,
      documentGeneration: record.documentGeneration, pageId: record.pageId,
      leaseGeneration: record.leaseGeneration, navigationEpoch: record.navigationEpoch, refs } })).record;
    return { ref: publicRef(record), origin: actual.origin, observation: {
      trust: 'untrusted_external', authority: 'data_only',
      snapshotRevision,
      title: String(observed?.title || '').slice(0, 512),
      facts,
      ...(observed?.screenshot ? { screenshot: observed.screenshot } : {}),
    } };
  }

  async closeOwned(ctmSessionId) {
    for (const record of await this.registry.listOwned(String(ctmSessionId || ''))) {
      if (['cancelled', 'orphaned', 'revoked'].includes(record.status)) continue;
      const handle = this.handles.get(record.contextId);
      if (handle) await this.adapter.close(handle).catch((error) => this._reportFailure('close-owned', error));
      this.handles.delete(record.contextId);
    }
  }

  async cleanupOwned(ctmSessionId, { reason } = {}) {
    if (!['cancelled', 'orphaned'].includes(String(reason || ''))) {
      throw browserError('BROWSER_CLEANUP_REASON_INVALID', 'browser cleanup requires a terminal owner state', 400);
    }
    for (const record of await this.registry.listOwned(String(ctmSessionId || ''))) {
      if (['cancelled', 'orphaned', 'revoked'].includes(record.status)) continue;
      const handle = this.handles.get(record.contextId);
      if (record.mode === 'external') {
        try { await this._cleanupExternal(record, reason); }
        catch (error) { this._reportFailure('cleanup-owned-external-reconcile', error); }
        continue;
      }
      try {
        if (handle) await this.adapter.close(handle);
      } catch (error) {
        throw error;
      }
      this.handles.delete(record.contextId);
      await this._save({ ...record, status: reason, controlOwner: 'none', terminalAtMs: this.now(),
        leaseGeneration: this.idFactory('lease'), pendingOrigin: '', pendingConsent: null, documentGeneration: '' });
    }
  }

  async cleanupInteraction(interaction, { reason = 'orphaned' } = {}) {
    const contextId = String(interaction?.browser?.contextId || '');
    const ctmSessionId = String(interaction?.ctmSessionId || '');
    if (!contextId || !ctmSessionId) return false;
    return this._withContextLock(contextId, async () => {
      const record = await this.registry.getOwned(contextId, ctmSessionId);
      if (!record || ['cancelled', 'orphaned', 'revoked'].includes(record.status)) return false;
      const handle = this.handles.get(contextId);
      if (record.mode === 'external') {
        try {
          await this._cleanupExternal(record, reason === 'cancelled' ? 'cancelled' : 'orphaned');
          return true;
        } catch (error) {
          this._reportFailure(`interaction-${reason}-cleanup`, error);
          return false;
        }
      }
      this.handles.delete(contextId);
      try {
        if (handle) await this.adapter.close(handle);
      } catch (error) { this._reportFailure(`interaction-${reason}-cleanup`, error); }
      await this._save({ ...record, status: 'orphaned', controlOwner: 'none', terminalAtMs: this.now(),
        leaseGeneration: this.idFactory('lease'), pendingOrigin: '', pendingConsent: null, documentGeneration: '' });
      return true;
    });
  }

  async reconcileTerminalInteractions() {
    if (!this.interactionStore || typeof this.registry.listAll !== 'function') {
      return { checked: 0, reconciled: 0 };
    }
    let checked = 0;
    let reconciled = 0;
    for (const snapshot of await this.registry.listAll()) {
      if (snapshot.mode !== 'external' || !snapshot.interactionId
        || ['cancelled', 'orphaned', 'revoked'].includes(snapshot.status)) continue;
      checked += 1;
      let interaction;
      try {
        interaction = await this.interactionStore.getExternalInteraction(snapshot.interactionId, {
          ctmSessionId: snapshot.ctmSessionId,
        });
      } catch (error) {
        this._reportFailure('terminal-interaction-lookup', error);
        continue;
      }
      const interactionStatus = String(interaction?.status || '');
      if (!['resolved', 'cancelled', 'expired'].includes(interactionStatus)) continue;
      if (interactionStatus === 'resolved') {
        const continuation = interaction?.resolution?.continuation;
        const pendingContinuation = Boolean(continuation && continuation.completed !== true);
        const explicitCompletion = interaction?.lifecycle?.actionState === 'completed'
          || interaction?.resolution?.metadata?.externalInteractionComplete === true;
        if (!explicitCompletion
          && (interaction.deliveryStatus !== 'acked' || pendingContinuation)) continue;
      }
      const didCleanup = await this.cleanupInteraction({ ...interaction,
        browser: { ...(interaction.browser || {}), contextId: snapshot.contextId },
        ctmSessionId: snapshot.ctmSessionId,
      }, { reason: interaction.status === 'cancelled' ? 'cancelled' : 'orphaned' });
      if (didCleanup) reconciled += 1;
    }
    return { checked, reconciled };
  }

  async _cleanupExternal(record, terminalStatus) {
    let current = record;
    let reconcileFirst = Boolean(current.externalRevoke);
    if (!current.externalRevoke) {
      const operationId = this.idFactory('external_cleanup_operation');
      const idempotencyKey = this.idFactory('external_cleanup_key');
      current = (await this._save({ ...current,
        externalAttachment: { ...current.externalAttachment, revokeOperationId: operationId },
        externalRevoke: { status: 'prepared', idempotencyKey,
          digest: digestObject({ action: 'cleanup_external', contextId: current.contextId, terminalStatus }),
          operationId, terminalStatus, preparedAtMs: this.now() },
      })).record;
      reconcileFirst = false;
      await this.checkpoint('after_external_revoke_prepared', { contextId: current.contextId });
    }
    return this._completeExternalRevoke(current, {
      reconcileFirst, terminalStatus: current.externalRevoke.terminalStatus,
    });
  }

  async close() {
    if (this.sweepTimer) {
      this.clearIntervalImpl(this.sweepTimer);
      this.sweepTimer = null;
    }
    const handles = [...this.handles.values()];
    this.handles.clear();
    await Promise.allSettled(handles.map((handle) => this.adapter.close(handle)));
    ACTIVE_PROCESS_GENERATIONS.delete(this.processGeneration);
  }

  async _withContextLock(contextId, operation) {
    const key = String(contextId || '');
    const prior = this.contextQueues.get(key) || Promise.resolve();
    let release;
    const turn = new Promise((resolve) => { release = resolve; });
    const tail = waitForSettlement(prior).then(() => turn);
    this.contextQueues.set(key, tail);
    await waitForSettlement(prior);
    try { return await operation(); }
    finally {
      release();
      if (this.contextQueues.get(key) === tail) this.contextQueues.delete(key);
    }
  }

  async _owned(contextId, sessionId) {
    let record = await this.registry.getOwned(required(contextId, 'context_id'), required(sessionId, 'session_id'));
    // Deliberately indistinguishable from a missing context across sessions.
    if (!record) throw browserError('BROWSER_CONTEXT_NOT_FOUND', 'browser context not found', 404);
    if (this.profileMigration?.ensureProfile) record = await this.profileMigration.ensureProfile(record);
    return record;
  }

  _sameRef(record, input) {
    return sameRef(record, input);
  }

  async _fenced(input, capability, operation = 'observe') {
    const record = await this._owned(input.contextId, input.ctmSessionId);
    if (['cancelled', 'orphaned', 'revoked'].includes(record.status)) {
      throw browserError(record.status === 'revoked' ? 'BROWSER_CONTEXT_REVOKED' : 'BROWSER_CONTEXT_NOT_FOUND',
        record.status === 'revoked' ? 'browser context was revoked' : 'browser context not found', record.status === 'revoked' ? 409 : 404);
    }
    if (record.controlOwner !== 'agent') throw browserError('BROWSER_CONTROL_NOT_AGENT', 'agent does not control this page', 409, { ref: publicRef(record) });
    if (record.leaseGeneration !== String(input.leaseGeneration || '')) {
      this._incrementMetric('stale_lease_rejects', 1, { operation });
      throw browserError('BROWSER_CONTROL_LEASE_STALE', 'browser control lease is stale', 409, { ref: publicRef(record) });
    }
    if (record.pageId !== String(input.pageId || '')) throw browserError('BROWSER_PAGE_STALE', 'browser page reference is stale', 409, { ref: publicRef(record) });
    if (record.navigationEpoch !== Number(input.navigationEpoch)) {
      throw browserError('BROWSER_NAVIGATION_STALE', 'browser navigation reference is stale', 409, { ref: publicRef(record) });
    }
    this._requireGrant(record, record.origin, capability);
    return record;
  }

  _requireGrant(record, origin, capability) {
    return requireGrant(record, origin, capability);
  }

  async _save(record) {
    let stored;
    try {
      stored = await this.registry.compareAndPut({ ...record, updatedAtMs: this.now(), lastActiveAtMs: this.now() }, record.recordRevision);
    } catch (error) {
      if (error?.code !== 'BROWSER_RECORD_REVISION_STALE') throw error;
      const current = await this._owned(record.contextId, record.ctmSessionId);
      throw browserError('BROWSER_NAVIGATION_STALE', 'browser command lost its record revision fence', 409,
        { ref: publicRef(current) });
    }
    return { record: stored, ref: publicRef(stored), origin: stored.origin, grants: stored.grants };
  }

  _allowedOrigins(record) {
    return allowedOrigins(record);
  }

  _newPendingConsent(record, origin, capability, callIdentity) {
    const requestNonce = this.idFactory('browser_consent');
    const identity = {
      contextId: record.contextId, origin, capability,
      providerTurnId: callIdentity.providerTurnId, toolCallId: callIdentity.toolCallId,
      requestNonce,
    };
    return { ...identity, requestDigest: digestObject(identity), createdAtMs: this.now() };
  }

  _requiredGrant(record) {
    return requiredGrant(record);
  }

  async _recoverIdentity(record) {
    const existing = this.handles.get(record.contextId);
    this.handles.delete(record.contextId);
    if (existing) await this.adapter.close(existing).catch((error) => this._reportFailure('recover-close', error));
    return (await this._save({ ...record, processGeneration: this.processGeneration, ownerPid: process.pid,
      pageId: this.idFactory('page'), navigationEpoch: record.navigationEpoch + 1,
      leaseGeneration: this.idFactory('lease'), documentGeneration: '',
      status: record.status === 'pending_origin_consent' ? record.status : 'recovering' })).record;
  }

  async _openCurrent(record, { restore = true } = {}) {
    if (this.profileMigration?.ensureProfile) record = await this.profileMigration.ensureProfile(record);
    const existing = await this._boundHandle(record, { required: false });
    if (existing && (typeof this.adapter.isLive !== 'function' || this.adapter.isLive(existing))) return existing;
    if (existing) await this._dropDeadHandle(record, existing);
    let handle;
    try {
      handle = await this.adapter.open({ contextId: record.contextId, profileDir: record.profileDir,
        url: record.lastUrl, allowedOrigin: record.origin, allowedOrigins: this._allowedOrigins(record), restore });
      this._emit({ type: 'interaction.browser_opened', interactionId: record.interactionId,
        origin: record.origin, success: true, errorClass: 'none' });
    } catch (error) {
      this._emit({ type: 'interaction.browser_opened', interactionId: record.interactionId,
        origin: record.origin, success: false, errorClass: 'unavailable' });
      throw error;
    }
    handle.ctmBinding = { contextId: record.contextId, processGeneration: record.processGeneration,
      pageId: record.pageId, leaseGeneration: record.leaseGeneration };
    this.handles.set(record.contextId, handle);
    return handle;
  }

  async _ensureOpen(record) {
    record = await this._ensureProcessOwnership(record, { allowTakeover: true });
    const existing = await this._boundHandle(record, { required: false });
    if (existing && (typeof this.adapter.isLive !== 'function' || this.adapter.isLive(existing))) return record;
    if (existing) await this._dropDeadHandle(record, existing);
    let recovered = record;
    if (record.processGeneration !== this.processGeneration || existing || record.status === 'dormant') {
      recovered = {
        ...record,
        processGeneration: this.processGeneration,
        ownerPid: process.pid,
        pageId: this.idFactory('page'),
        navigationEpoch: record.navigationEpoch + 1,
        leaseGeneration: this.idFactory('lease'),
        documentGeneration: '',
        status: 'recovering',
      };
      recovered = (await this._save(recovered)).record;
    }
    if (recovered.mode === 'external') {
      if (!recovered.opaqueTabHandle || !recovered.externalAttachment || typeof this.adapter.recoverExternal !== 'function') {
        throw browserError('BROWSER_EXTERNAL_UNAVAILABLE', 'external browser recovery is unavailable', 503);
      }
      const handle = await this.adapter.recoverExternal({ origin: recovered.origin, ...recovered.externalAttachment,
        opaqueTabHandle: recovered.opaqueTabHandle });
      handle.ctmBinding = { contextId: recovered.contextId, processGeneration: recovered.processGeneration,
        pageId: recovered.pageId, leaseGeneration: recovered.leaseGeneration };
      this.handles.set(recovered.contextId, handle);
    } else await this._openCurrent(recovered);
    if (recovered.status === 'recovering') recovered = (await this._save({ ...recovered, status: 'agent_operating' })).record;
    return recovered;
  }

  _ownerProcessAlive(record) {
    if (ACTIVE_PROCESS_GENERATIONS.has(record.processGeneration)) return true;
    if (!Number.isSafeInteger(record.ownerPid) || record.ownerPid <= 0) return false;
    if (record.ownerPid === process.pid) return false;
    try { process.kill(record.ownerPid, 0); return true; }
    catch (error) { return error?.code === 'EPERM'; }
  }

  async _ensureProcessOwnership(record, { allowTakeover = false } = {}) {
    if (record.processGeneration === this.processGeneration) return record;
    const existing = this.handles.get(record.contextId);
    if (existing) {
      this.handles.delete(record.contextId);
      await this.adapter.close(existing).catch((error) => this._reportFailure('takeover-close', error));
    }
    if (!allowTakeover || existing || this._ownerProcessAlive(record)) {
      throw browserError('BROWSER_PROCESS_OWNER_STALE', 'browser context is owned by another CTM process', 409,
        { ref: publicRef(record) });
    }
    const startedAtMs = this.now();
    try {
      const recovered = await this._recoverIdentity(record);
      this._observeMetric('browser_restart_recovery_latency_ms', Math.max(0, this.now() - startedAtMs),
        { browserMode: record.mode === 'external' ? 'external' : 'managed', result: 'resolved' });
      return recovered;
    } catch (error) {
      this._observeMetric('browser_restart_recovery_latency_ms', Math.max(0, this.now() - startedAtMs),
        { browserMode: record.mode === 'external' ? 'external' : 'managed', result: 'failed' });
      throw error;
    }
  }

  async _boundHandle(record, { required = false } = {}) {
    const handle = this.handles.get(record.contextId);
    if (!handle) {
      if (required) throw browserError('BROWSER_PROCESS_LOST', 'managed browser process is unavailable', 503);
      return null;
    }
    const binding = handle.ctmBinding;
    const matches = binding?.contextId === record.contextId
      && binding.processGeneration === record.processGeneration
      && binding.pageId === record.pageId
      && binding.leaseGeneration === record.leaseGeneration
      && record.processGeneration === this.processGeneration;
    if (!matches) {
      this.handles.delete(record.contextId);
      await this.adapter.close(handle).catch((error) => this._reportFailure('stale-handle-close', error));
      throw browserError('BROWSER_PROCESS_OWNER_STALE', 'browser handle ownership is stale', 409,
        { ref: publicRef(record) });
    }
    return handle;
  }

  // A handle that is no longer live (lost page, disconnected browser) still owns whatever of its
  // browser survives; close it rather than just forgetting it.
  async _dropDeadHandle(record, handle) {
    if (this.handles.get(record.contextId) === handle) this.handles.delete(record.contextId);
    await this.adapter.close(handle).catch((error) => this._reportFailure('dead-handle-close', error));
  }

  _rebindLocalHandle(record) {
    const handle = this.handles.get(record.contextId);
    if (!handle) return;
    handle.ctmBinding = { contextId: record.contextId, processGeneration: record.processGeneration,
      pageId: record.pageId, leaseGeneration: record.leaseGeneration };
  }

  _callAdapter(operation, onTimeout) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        Promise.resolve().then(onTimeout).then(
          (details) => reject(browserError('BROWSER_OPERATION_TIMEOUT', 'managed browser operation timed out', 504, details)),
          (cleanupError) => {
            this._reportFailure('operation-timeout-cleanup', cleanupError);
            reject(browserError('BROWSER_OPERATION_TIMEOUT', 'managed browser operation timed out', 504));
          },
        );
      }, this.operationTimeoutMs);
      Promise.resolve().then(operation).then((value) => {
        if (timedOut) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, (error) => {
        if (timedOut) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  async _invalidateTimedOutHandle(record, handle) {
    if (this.handles.get(record.contextId) === handle) this.handles.delete(record.contextId);
    await this.adapter.close(handle);
    return (await this._save({ ...record, pageId: this.idFactory('page'),
      navigationEpoch: record.navigationEpoch + 1, leaseGeneration: this.idFactory('lease'),
      documentGeneration: '', status: 'recovering', pendingOrigin: '', pendingConsent: null })).record;
  }

  _projectObservation(observed) {
    return projectObservation(observed);
  }

  _reportFailure(operation, error) {
    const kind = String(error?.code || error?.name || 'unknown').slice(0, 128);
    this.logger?.warn?.(`[browser-session-broker] ${operation} failed (${kind})`);
  }

  _emit(event) {
    try { this.telemetry?.emit(event); }
    catch (error) { this._reportFailure('telemetry', error); }
  }

  _incrementMetric(name, value, labels) {
    try { this.telemetry?.increment?.(name, value, labels); }
    catch (error) { this._reportFailure('telemetry-metric', error); }
  }

  _observeMetric(name, value, labels) {
    try { this.telemetry?.observe?.(name, value, labels); }
    catch (error) { this._reportFailure('telemetry-metric', error); }
  }

  async sweep() {
    if (typeof this.registry.listAll !== 'function') return;
    for (const snapshot of await this.registry.listAll()) {
      // Active browser commands already own this queue. Skip them so a periodic
      // sweep never waits behind an operation and then immediately reclaims it.
      if (this.contextQueues.has(snapshot.contextId)) continue;
      await this._withContextLock(snapshot.contextId, async () => {
        const record = await this.registry.getOwned(snapshot.contextId, snapshot.ctmSessionId);
        if (!record) return;
        const now = this.now();
        const handleCutoff = now - this.idleHandleTtlMs;
        const dormantCutoff = now - this.terminalRecordTtlMs;
        const terminalCutoff = now - this.terminalRecordTtlMs;
        const ageAnchor = Number(record.lastActiveAtMs || record.updatedAtMs || record.createdAtMs || 0);
        const handle = this.handles.get(record.contextId);
        const sensitiveExpired = ['waiting_user_auth', 'user_operating_sensitive'].includes(record.status)
          && Number(record.sensitiveSinceMs || ageAnchor) <= now - this.sensitiveTtlMs;
        const pendingExpired = ['pending_origin_consent', 'external_prepared', 'external_unknown'].includes(record.status)
          && ageAnchor <= now - this.pendingTtlMs;
        if (sensitiveExpired || pendingExpired) {
          if (record.mode === 'external') {
            try { await this._cleanupExternal(record, 'orphaned'); }
            catch (error) { this._reportFailure('expired-sensitive-cleanup', error); }
            return;
          }
          this.handles.delete(record.contextId);
          try {
            if (handle) await this.adapter.close(handle);
          } catch (error) { this._reportFailure('expired-sensitive-cleanup', error); }
          await this._save({ ...record, status: 'orphaned', controlOwner: 'none', terminalAtMs: now,
            leaseGeneration: this.idFactory('lease'), pendingOrigin: '', pendingConsent: null, documentGeneration: '' });
          return;
        }
        if (record.mode === 'external' && record.status === 'agent_operating' && ageAnchor <= handleCutoff) {
          try { await this._cleanupExternal(record, 'orphaned'); }
          catch (error) { this._reportFailure('expired-external-cleanup', error); }
          return;
        }
        if (record.status === 'agent_operating' && handle && ageAnchor <= handleCutoff) {
          this.handles.delete(record.contextId);
          await this.adapter.close(handle).catch((error) => this._reportFailure('idle-handle-close', error));
          await this._save({ ...record, status: 'dormant', pageId: this.idFactory('page'),
            navigationEpoch: record.navigationEpoch + 1, leaseGeneration: this.idFactory('lease'),
            documentGeneration: '', pendingOrigin: '', pendingConsent: null });
          return;
        }
        if (record.status === 'agent_operating' && !handle && ageAnchor <= handleCutoff
          && (record.processGeneration === this.processGeneration || !this._ownerProcessAlive(record))) {
          await this._save({ ...record, status: 'dormant', pageId: this.idFactory('page'),
            navigationEpoch: record.navigationEpoch + 1, leaseGeneration: this.idFactory('lease'),
            documentGeneration: '', pendingOrigin: '', pendingConsent: null });
          return;
        }
        const terminal = ['cancelled', 'orphaned', 'revoked'].includes(record.status)
          && Number(record.terminalAtMs || ageAnchor) <= terminalCutoff;
        const expiredDormant = record.status === 'dormant' && ageAnchor <= dormantCutoff;
        if (!terminal && !expiredDormant) return;
        if (handle) {
          this.handles.delete(record.contextId);
          await this.adapter.close(handle).catch((error) => this._reportFailure('expired-handle-close', error));
        }
        await this.registry.delete(record.contextId, record.ctmSessionId);
        await fs.promises.rm(record.profileDir, { recursive: true, force: true })
          .catch((error) => this._reportFailure('expired-profile-remove', error));
      });
    }
  }

  async _gcIdle() { return this.sweep(); }
}

module.exports = { BrowserSessionBroker, normalizeBrowserUrl, normalizeOrigin, browserError };
