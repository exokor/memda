'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1;
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const CAPABILITIES = new Set(['origin_read', 'origin_interact', 'download', 'upload']);
const STATUSES = new Set(['pending_origin_consent', 'agent_operating', 'navigating', 'recovering',
  'waiting_user_auth', 'user_operating_sensitive', 'auth_candidate', 'resolved',
  'external_prepared', 'external_unknown', 'dormant', 'cancelled', 'orphaned', 'revoked']);

// Registry serialization only needs predecessor settlement. Each operation's
// original promise is returned to its caller, where rejection remains visible.
function waitForSettlement(promise) {
  return promise.then(() => undefined, () => undefined);
}

function registryError(code, message, status = 503) {
  return Object.assign(new Error(message), { code, status });
}

function safeInside(root, candidate, label) {
  const base = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (resolved === base || !resolved.startsWith(`${base}${path.sep}`)) {
    const error = new Error(`${label} must remain inside the CTM data directory`);
    error.code = 'BROWSER_PROFILE_PATH_INVALID';
    error.status = 500;
    throw error;
  }
  return resolved;
}

function validRecord(raw) {
  const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 512;
  const safeOrigin = (value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password
        && parsed.origin === value && parsed.pathname === '/' && !parsed.search && !parsed.hash;
    } catch { return false; }
  };
  const validRef = (ref) => ref && text(ref.contextId) && text(ref.pageId)
    && Number.isSafeInteger(ref.navigationEpoch) && ref.navigationEpoch >= 0
    && text(ref.leaseGeneration) && ['agent', 'user', 'none'].includes(ref.controlOwner);
  const validSafeResult = (value) => value == null || (value && typeof value === 'object' && !Array.isArray(value)
    && (value.kind === 'download'
      ? Number.isSafeInteger(value.bytes) && value.bytes >= 0 && value.bytes <= 16 * 1024 * 1024
        && /^[a-f0-9]{64}$/.test(String(value.sha256 || ''))
        && typeof value.mimeType === 'string' && value.mimeType.length > 0 && value.mimeType.length <= 128
        && Object.keys(value).every((key) => ['kind', 'bytes', 'sha256', 'mimeType'].includes(key))
      : value.kind === 'action' && typeof value.ok === 'boolean' && typeof value.documentChanged === 'boolean'
        && Object.keys(value).every((key) => ['kind', 'ok', 'documentChanged'].includes(key))));
  const validReceipts = (value) => value == null || (typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, receipt]) => text(key) && receipt && text(receipt.receiptId)
      && /^[a-f0-9]{64}$/.test(String(receipt.operationDigest || ''))
      && Number.isSafeInteger(receipt.completedAtMs) && validRef(receipt.result?.ref)
      && safeOrigin(receipt.result?.origin) && validSafeResult(receipt.result?.safeResult)));
  const validAuthReceipts = (value) => value == null || (typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).length <= 32
    && Object.entries(value).every(([key, receipt]) => text(key) && receipt && text(receipt.receiptId)
      && text(receipt.authCycleId) && ['take_control', 'hand_back'].includes(receipt.action)
      && /^[a-f0-9]{64}$/.test(String(receipt.operationDigest || ''))
      && Number.isSafeInteger(receipt.completedAtMs) && validRef(receipt.result?.ref)
      && ['user_operating_sensitive', 'resolved'].includes(receipt.result?.state)
      && (receipt.result.reason == null || text(receipt.result.reason))
      && (receipt.result.predicate == null || (/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(String(receipt.result.predicate.id || ''))
        && Number.isSafeInteger(receipt.result.predicate.version) && receipt.result.predicate.version > 0))));
  const validEffects = (value) => value == null || (typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, effect]) => text(key) && effect
      && ['prepared', 'completed'].includes(effect.status)
      && /^[a-f0-9]{64}$/.test(String(effect.operationDigest || ''))
      && Number.isSafeInteger(effect.preparedAtMs)
      && (effect.status !== 'completed' || Number.isSafeInteger(effect.completedAtMs))));
  const validSnapshot = (value) => value == null || (value && typeof value === 'object' && !Array.isArray(value)
    && text(value.revision) && text(value.documentGeneration) && text(value.pageId)
    && text(value.leaseGeneration) && Number.isSafeInteger(value.navigationEpoch)
    && value.refs && typeof value.refs === 'object' && !Array.isArray(value.refs)
    && Object.keys(value.refs).length <= 100
    && Object.entries(value.refs).every(([opaque, internal]) => /^node_[a-zA-Z0-9._:-]{1,240}$/.test(opaque)
      && /^dom:[a-zA-Z0-9._:-]{1,240}$/.test(String(internal))));
  const validApprovalConsumptions = (value) => value == null || (typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([interactionId, consumption]) => text(interactionId) && consumption
      && /^[a-f0-9]{64}$/.test(String(consumption.operationDigest || ''))
      && Number.isSafeInteger(consumption.consumedAtMs)));
  const validPendingConsent = (value) => value && typeof value === 'object' && !Array.isArray(value)
    && text(value.contextId) && safeOrigin(value.origin) && CAPABILITIES.has(value.capability)
    && text(value.providerTurnId) && text(value.toolCallId) && text(value.requestNonce)
    && /^[a-f0-9]{64}$/.test(String(value.requestDigest || '')) && Number.isSafeInteger(value.createdAtMs);
  const validConsumption = (value) => value == null || (value && typeof value === 'object' && !Array.isArray(value)
    && text(value.interactionId) && /^[a-f0-9]{64}$/.test(String(value.requestDigest || ''))
    && /^[a-f0-9]{64}$/.test(String(value.proofDigest || ''))
    && Number.isSafeInteger(value.contractVersion) && value.contractVersion > 0
    && Number.isSafeInteger(value.consumedAtMs));
  const authState = ['waiting_user_auth', 'user_operating_sensitive', 'auth_candidate', 'resolved'].includes(raw?.status);
  const validAuth = !authState || (text(raw.authCycleId)
    && raw.authPredicate && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(String(raw.authPredicate.id || ''))
    && Number.isSafeInteger(raw.authPredicate.version) && raw.authPredicate.version > 0
    && safeOrigin(raw.authPredicate.expectedOrigin)
    && /^[a-f0-9]{64}$/.test(String(raw.authPredicate.targetFingerprint || ''))
    && text(raw.authPredicate.beforeDocumentGeneration)
    && Number.isSafeInteger(raw.authPredicate.beforeStatus)
    && raw.authEvidence && ['http_challenge', 'login_form', 'sso_redirect', 'passkey_prompt', 'captcha']
      .includes(raw.authEvidence.detector)
    && Number.isSafeInteger(raw.authEvidence.observedAtMs)
    && Number.isSafeInteger(raw.authEvidence.status)
    && text(raw.authEvidence.documentGeneration));
  const externalState = raw?.externalAttachment;
  const validExternalState = externalState == null || (externalState && typeof externalState === 'object'
    && text(externalState.attachmentToken) && text(externalState.preparedHandle)
    && text(externalState.attachOperationId)
    && (externalState.revokeOperationId == null || text(externalState.revokeOperationId))
    && (externalState.opaqueTabHandle == null || text(externalState.opaqueTabHandle)));
  const validExternalRevoke = raw?.externalRevoke == null || (raw.externalRevoke
    && typeof raw.externalRevoke === 'object' && !Array.isArray(raw.externalRevoke)
    && ['prepared', 'unknown', 'completed'].includes(raw.externalRevoke.status)
    && text(raw.externalRevoke.idempotencyKey)
    && /^[a-f0-9]{64}$/.test(String(raw.externalRevoke.digest || ''))
    && text(raw.externalRevoke.operationId)
    && ['revoked', 'cancelled', 'orphaned'].includes(raw.externalRevoke.terminalStatus)
    && Number.isSafeInteger(raw.externalRevoke.preparedAtMs)
    && (raw.externalRevoke.status !== 'unknown' || Number.isSafeInteger(raw.externalRevoke.failedAtMs))
    && (raw.externalRevoke.status !== 'completed' || (text(raw.externalRevoke.receiptId)
      && Number.isSafeInteger(raw.externalRevoke.completedAtMs))));
  const validExternalAttachReceipt = raw?.externalAttachReceipt == null || (raw.externalAttachReceipt
    && typeof raw.externalAttachReceipt === 'object' && !Array.isArray(raw.externalAttachReceipt)
    && text(raw.externalAttachReceipt.receiptId) && Number.isSafeInteger(raw.externalAttachReceipt.completedAtMs)
    && validRef(raw.externalAttachReceipt.ref));
  const validMode = raw?.mode == null || raw.mode === 'managed' || (raw.mode === 'external'
    && validExternalState && text(raw.externalAttachKey)
    && /^[a-f0-9]{64}$/.test(String(raw.externalAttachDigest || ''))
    && (text(raw.opaqueTabHandle) || raw.externalAttachmentEnvelope || externalState)
    && validExternalAttachReceipt && (!text(raw.opaqueTabHandle) || raw.externalAttachReceipt != null)
    && validExternalRevoke);
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    && text(raw.contextId) && text(raw.ctmSessionId) && text(raw.profileDir)
    && raw.urlEnvelope && typeof raw.urlEnvelope === 'object' && !Array.isArray(raw.urlEnvelope)
    && Number.isSafeInteger(raw.recordRevision) && raw.recordRevision >= 1
    && (raw.ownerPid == null || (Number.isSafeInteger(raw.ownerPid) && raw.ownerPid > 0))
    && Number.isSafeInteger(raw.navigationEpoch) && raw.navigationEpoch >= 0
    && text(raw.pageId) && text(raw.leaseGeneration) && text(raw.processGeneration)
    && ['agent', 'user', 'none'].includes(raw.controlOwner) && STATUSES.has(raw.status)
    && (['cancelled', 'orphaned', 'revoked'].includes(raw.status)
      ? Number.isSafeInteger(raw.terminalAtMs) : raw.terminalAtMs == null)
    && safeOrigin(raw.origin)
    && Array.isArray(raw.grants) && raw.grants.length <= 16 && raw.grants.every((grant) => grant && safeOrigin(grant.origin)
      && CAPABILITIES.has(grant.capability) && Number.isSafeInteger(grant.grantedAtMs))
    && raw.lastCallIdentity && text(raw.lastCallIdentity.providerTurnId) && text(raw.lastCallIdentity.toolCallId)
    && validConsumption(raw.lastConsentConsumption)
    && validAuth && validMode
    && (raw.status === 'pending_origin_consent'
      ? safeOrigin(raw.pendingOrigin) && validPendingConsent(raw.pendingConsent)
        && raw.pendingConsent.contextId === raw.contextId && raw.pendingConsent.origin === raw.pendingOrigin
      : !raw.pendingOrigin && raw.pendingConsent == null)
    && validReceipts(raw.operationReceipts) && validAuthReceipts(raw.authActionReceipts)
    && validEffects(raw.operationEffects)
    && validSnapshot(raw.domSnapshot) && validApprovalConsumptions(raw.approvalConsumptions);
}

class BrowserSessionRegistry {
  constructor({ filePath, dataDir, keyring, fsImpl = fs.promises, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    staleLockMs = DEFAULT_STALE_LOCK_MS, maxSerializedBytes = 2 * 1024 * 1024, now = Date.now,
    logger = console } = {}) {
    if (!filePath || !dataDir) throw new TypeError('filePath and dataDir are required');
    if (!keyring?.protect || !keyring?.reveal) throw new TypeError('browser registry keyring is required');
    this.dataDir = path.resolve(dataDir);
    this.filePath = safeInside(this.dataDir, filePath, 'browser registry');
    this.lockPath = `${this.filePath}.lock`;
    this.keyring = keyring;
    this.fs = fsImpl;
    this.lockTimeoutMs = Math.max(100, Number(lockTimeoutMs) || DEFAULT_LOCK_TIMEOUT_MS);
    this.staleLockMs = Math.max(100, Number(staleLockMs) || DEFAULT_STALE_LOCK_MS);
    this.now = now;
    this.logger = logger;
    this.maxSerializedBytes = Math.max(64 * 1024, Number(maxSerializedBytes) || 2 * 1024 * 1024);
    this.records = new Map();
    this._hasExisted = false;
    this._fatal = null;
    this._ready = this._loadFromDisk().catch((error) => { this._fatal = error; throw error; });
    waitForSettlement(this._ready);
    // Operations always await the original ready promise. Never convert a corrupt
    // startup into a writable empty registry.
    this._operations = Promise.resolve();
  }

  _aad(contextId) { return `ctm-browser-session:${VERSION}:${contextId}`; }

  _fail(error) {
    if (!this._fatal) this._fatal = error;
    throw this._fatal;
  }

  _reportFailure(operation, error) {
    const kind = String(error?.code || error?.name || 'unknown').slice(0, 128);
    this.logger?.warn?.(`[browser-session-registry] ${operation} failed (${kind})`);
  }

  async _loadFromDisk() {
    let text;
    try { text = await this.fs.readFile(this.filePath, 'utf8'); }
    catch (cause) {
      if (cause?.code === 'ENOENT') {
        if (this._hasExisted) this._fail(registryError('BROWSER_REGISTRY_UNAVAILABLE', 'managed browser registry is unavailable'));
        this.records = new Map();
        return this.records;
      }
      this._fail(registryError('BROWSER_REGISTRY_UNAVAILABLE', 'managed browser registry is unavailable'));
    }
    this._hasExisted = true;
    let parsed;
    try { parsed = JSON.parse(text); }
    catch { this._fail(registryError('BROWSER_REGISTRY_CORRUPT', 'managed browser registry is corrupt')); }
    if (parsed?.version !== VERSION || !Array.isArray(parsed.records)) {
      this._fail(registryError('BROWSER_REGISTRY_VERSION_UNSUPPORTED', 'managed browser registry version is unsupported'));
    }
    const loaded = new Map();
    try {
      for (const persisted of parsed.records) {
        const needsAuthCycle = ['waiting_user_auth', 'user_operating_sensitive', 'auth_candidate', 'resolved']
          .includes(persisted?.status) && !persisted.authCycleId;
        const raw = needsAuthCycle ? { ...persisted,
          authCycleId: `auth_cycle_migrated_${crypto.createHash('sha256').update(JSON.stringify({
            contextId: persisted.contextId, predicate: persisted.authPredicate, evidence: persisted.authEvidence,
          })).digest('hex')}` } : persisted;
        if (!validRecord(raw) || loaded.has(raw.contextId)) throw new Error('invalid record');
        const profileDir = safeInside(this.dataDir, raw.profileDir, 'managed browser profile');
        const lastUrl = String(this.keyring.reveal(raw.urlEnvelope, this._aad(raw.contextId)) || '');
        const parsedUrl = new URL(lastUrl);
        if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.origin !== raw.origin) {
          throw new Error('invalid recovery URL');
        }
        const authActionReceipts = raw.authActionReceiptsEnvelope
          ? this.keyring.reveal(raw.authActionReceiptsEnvelope, `${this._aad(raw.contextId)}:auth-actions`) : {};
        const externalAttachment = raw.externalAttachmentEnvelope
          ? this.keyring.reveal(raw.externalAttachmentEnvelope, `${this._aad(raw.contextId)}:external-attachment`) : undefined;
        const hydrated = { ...raw, profileDir, lastUrl, urlEnvelope: undefined,
          authActionReceiptsEnvelope: undefined, authActionReceipts,
          externalAttachmentEnvelope: undefined, externalAttachment };
        if (!validRecord({ ...hydrated, urlEnvelope: raw.urlEnvelope })) throw new Error('invalid auth action receipts');
        loaded.set(raw.contextId, hydrated);
      }
    } catch {
      this._fail(registryError('BROWSER_REGISTRY_CORRUPT', 'managed browser registry is corrupt'));
    }
    this.records = loaded;
    return loaded;
  }

  _serialize(record) {
    const { lastUrl, urlEnvelope: _ignored, consumedConsentProofs: _legacyProofs,
      authActionReceipts = {}, authActionReceiptsEnvelope: _legacyAuthActions,
      externalAttachment, externalAttachmentEnvelope: _legacyExternalAttachment, ...safe } = record;
    return { ...safe, urlEnvelope: this.keyring.protect(String(lastUrl), this._aad(record.contextId)),
      authActionReceiptsEnvelope: this.keyring.protect(authActionReceipts,
        `${this._aad(record.contextId)}:auth-actions`),
      ...(record.mode === 'external' ? { externalAttachmentEnvelope: this.keyring.protect(externalAttachment,
        `${this._aad(record.contextId)}:external-attachment`) } : {}) };
  }

  async _flush(records) {
    await this.fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const payload = JSON.stringify({ version: VERSION, records: [...records.values()].map((row) => this._serialize(row)) });
    if (Buffer.byteLength(payload) > this.maxSerializedBytes) {
      throw registryError('BROWSER_REGISTRY_LIMIT', 'managed browser registry size limit reached', 409);
    }
    let handle;
    try {
      handle = await this.fs.open(temp, 'wx', 0o600);
      await handle.writeFile(payload, { encoding: 'utf8' });
      await handle.sync();
      await handle.close();
      handle = null;
      await this.fs.rename(temp, this.filePath);
      this._hasExisted = true;
      await this.fs.chmod(this.filePath, 0o600);
      const directory = await this.fs.open(path.dirname(this.filePath), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (cause) {
      if (handle) await handle.close().catch((error) => this._reportFailure('temp-handle-close', error));
      await this.fs.unlink(temp).catch((error) => {
        if (error?.code !== 'ENOENT') this._reportFailure('temp-file-remove', error);
      });
      throw registryError('BROWSER_REGISTRY_UNAVAILABLE', 'managed browser registry is unavailable');
    }
  }

  async _ownerAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return error?.code === 'EPERM'; }
  }

  async _breakStaleLock() {
    let stat;
    try { stat = await this.fs.stat(this.lockPath); }
    catch (error) {
      if (error?.code === 'ENOENT') return;
      throw registryError('BROWSER_REGISTRY_UNAVAILABLE', 'managed browser registry is unavailable');
    }
    if (this.now() - Number(stat.mtimeMs || 0) < this.staleLockMs) return;
    let owner = null;
    try { owner = JSON.parse(await this.fs.readFile(this.lockPath, 'utf8')); }
    catch (error) { this._reportFailure('stale-lock-read', error); }
    if (owner && await this._ownerAlive(Number(owner.pid))) return;
    await this.fs.unlink(this.lockPath).catch((error) => {
      if (error?.code !== 'ENOENT') this._reportFailure('stale-lock-remove', error);
    });
  }

  async _acquireLock() {
    await this.fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const token = crypto.randomUUID();
    const started = this.now();
    while (this.now() - started <= this.lockTimeoutMs) {
      let handle;
      try {
        handle = await this.fs.open(this.lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAtMs: this.now() }));
        await handle.sync();
        await handle.close();
        handle = null;
        return async () => {
          try {
            const owner = JSON.parse(await this.fs.readFile(this.lockPath, 'utf8'));
            if (owner?.token === token) await this.fs.unlink(this.lockPath);
          } catch (error) {
            if (error?.code !== 'ENOENT') this._reportFailure('lock-release', error);
          }
        };
      } catch (error) {
        if (handle) {
          await handle.close().catch((closeError) => this._reportFailure('lock-handle-close', closeError));
          await this.fs.unlink(this.lockPath).catch((unlinkError) => {
            if (unlinkError?.code !== 'ENOENT') this._reportFailure('partial-lock-remove', unlinkError);
          });
        }
        if (error?.code !== 'EEXIST') throw registryError('BROWSER_REGISTRY_UNAVAILABLE', 'managed browser registry is unavailable');
        await this._breakStaleLock();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    throw registryError('BROWSER_REGISTRY_LOCKED', 'managed browser registry is busy');
  }

  ready() { return this._ready.then(() => undefined); }

  _run(operation) {
    const next = this._operations.then(async () => {
      if (this._fatal) throw this._fatal;
      await this._ready;
      const release = await this._acquireLock();
      try {
        await this._loadFromDisk();
        if (this._fatal) throw this._fatal;
        return await operation();
      } finally { await release(); }
    });
    this._operations = waitForSettlement(next);
    return next;
  }

  put(record) {
    if (!record?.contextId || !record?.ctmSessionId || !record?.lastUrl) throw new TypeError('browser record is incomplete');
    const normalized = { ...record, recordRevision: Number.isSafeInteger(record.recordRevision) ? record.recordRevision : 1,
      profileDir: safeInside(this.dataDir, record.profileDir, 'managed browser profile') };
    return this._run(async () => {
      const next = new Map(this.records);
      next.set(normalized.contextId, normalized);
      await this._flush(next);
      this.records = next;
      return { ...normalized };
    });
  }

  putWithLimits(record, { maxPerSession, maxGlobal, maxRecordsPerSession = Math.max(maxPerSession, 32),
    maxRecordsGlobal = Math.max(maxGlobal, 128) }) {
    if (!record?.contextId || !record?.ctmSessionId || !record?.lastUrl) throw new TypeError('browser record is incomplete');
    const normalized = { ...record, recordRevision: 1,
      profileDir: safeInside(this.dataDir, record.profileDir, 'managed browser profile') };
    return this._run(async () => {
      const retained = [...this.records.values()].filter((row) => row.status !== 'revoked');
      const rows = retained;
      const inactive = new Set(['dormant', 'cancelled', 'orphaned', 'revoked']);
      const active = rows.filter((row) => !inactive.has(row.status));
      if (active.length >= maxGlobal) throw registryError('BROWSER_GLOBAL_CONTEXT_LIMIT', 'managed browser global context limit reached', 409);
      const activeOwned = active.filter((row) => row.ctmSessionId === normalized.ctmSessionId).length;
      if (activeOwned >= maxPerSession) throw registryError('BROWSER_SESSION_CONTEXT_LIMIT', 'managed browser session context limit reached', 409);
      if (rows.length >= maxRecordsGlobal
        || rows.filter((row) => row.ctmSessionId === normalized.ctmSessionId).length >= maxRecordsPerSession) {
        throw registryError('BROWSER_REGISTRY_LIMIT', 'managed browser registry size limit reached', 409);
      }
      const next = new Map(retained.map((row) => [row.contextId, row]));
      next.set(normalized.contextId, normalized);
      await this._flush(next);
      this.records = next;
      return { ...normalized };
    });
  }

  compareAndPut(record, expectedRevision) {
    if (!record?.contextId || !record?.ctmSessionId || !record?.lastUrl) throw new TypeError('browser record is incomplete');
    const expected = Number(expectedRevision);
    const normalized = { ...record, profileDir: safeInside(this.dataDir, record.profileDir, 'managed browser profile') };
    return this._run(async () => {
      const current = this.records.get(normalized.contextId);
      if (!current || current.ctmSessionId !== normalized.ctmSessionId || current.recordRevision !== expected) {
        throw registryError('BROWSER_RECORD_REVISION_STALE', 'managed browser record revision is stale');
      }
      const committed = { ...normalized, recordRevision: expected + 1 };
      const next = new Map(this.records);
      next.set(committed.contextId, committed);
      await this._flush(next);
      this.records = next;
      return { ...committed };
    });
  }

  getOwned(contextId, ctmSessionId) {
    return this._run(async () => {
      const row = this.records.get(String(contextId || ''));
      if (!row || row.ctmSessionId !== String(ctmSessionId || '')) return null;
      return { ...row, grants: (row.grants || []).map((grant) => ({ ...grant })) };
    });
  }

  listOwned(ctmSessionId) {
    return this._run(async () => [...this.records.values()]
      .filter((row) => row.ctmSessionId === ctmSessionId).map((row) => ({ ...row })));
  }

  listAll() { return this._run(async () => [...this.records.values()].map((row) => ({ ...row }))); }

  delete(contextId, ctmSessionId) {
    return this._run(async () => {
      const row = this.records.get(String(contextId || ''));
      if (!row || row.ctmSessionId !== String(ctmSessionId || '')) return false;
      const next = new Map(this.records);
      next.delete(contextId);
      await this._flush(next);
      this.records = next;
      return true;
    });
  }
}

module.exports = { BrowserSessionRegistry, BROWSER_REGISTRY_VERSION: VERSION, safeInside };
