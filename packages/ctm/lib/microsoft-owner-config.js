'use strict';

const crypto = require('node:crypto');
const fsDefault = require('node:fs');
const pathDefault = require('node:path');

const PERSONAL_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TRANSACTION_TTL_MS = 600000;
const DEFAULT_SESSION_ABSOLUTE_MS = 604800000;
const DEFAULT_SESSION_IDLE_MS = 43200000;
const MAX_TRANSACTION_TTL_MS = 3600000;
const MAX_SESSION_LIFETIME_MS = 31536000000;
const MAX_SECRET_FILE_BYTES = 8192;

function unavailable() {
  return { ok: false, code: 'owner_auth_unavailable' };
}

function isEmpty(value) {
  return value === undefined
    || value === null
    || typeof value === 'string' && value === '';
}

function readMicrosoftOwnerSettings(flags, { canonicalOrigin, instanceId } = {}) {
  const source = flags || require('./env-flags');
  if (typeof source.strFlag !== 'function' || typeof source.intFlag !== 'function') {
    throw new TypeError('Microsoft owner settings require strFlag and intFlag helpers');
  }
  return {
    accountType: source.strFlag('CTM_MICROSOFT_ACCOUNT_TYPE', 'personal'),
    tenantId: source.strFlag('CTM_MICROSOFT_TENANT_ID', ''),
    clientId: source.strFlag('CTM_MICROSOFT_CLIENT_ID', ''),
    clientSecretFile: source.strFlag('CTM_MICROSOFT_CLIENT_SECRET_FILE', ''),
    canonicalOrigin,
    instanceId,
    transactionTtlMs: source.intFlag('CTM_MICROSOFT_TRANSACTION_TTL_MS', DEFAULT_TRANSACTION_TTL_MS),
    sessionAbsoluteMs: source.intFlag('CTM_MICROSOFT_SESSION_ABSOLUTE_MS', DEFAULT_SESSION_ABSOLUTE_MS),
    sessionIdleMs: source.intFlag('CTM_MICROSOFT_SESSION_IDLE_MS', DEFAULT_SESSION_IDLE_MS),
  };
}

function normalizeMicrosoftOwnerConfig(input, deps = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return unavailable();

  const clientIdIsEmpty = isEmpty(input.clientId);
  const secretFileIsEmpty = isEmpty(input.clientSecretFile);
  if (clientIdIsEmpty && secretFileIsEmpty) {
    return { ok: false, code: 'owner_auth_unconfigured' };
  }
  if (clientIdIsEmpty || secretFileIsEmpty) return unavailable();

  const accountType = input.accountType === undefined ? 'personal' : input.accountType;
  if (accountType !== 'personal' && accountType !== 'work') return unavailable();

  const suppliedTenantId = input.tenantId === undefined || input.tenantId === null ? '' : input.tenantId;
  let tenantId;
  if (accountType === 'personal') {
    if (suppliedTenantId !== ''
      && (typeof suppliedTenantId !== 'string' || suppliedTenantId.toLowerCase() !== PERSONAL_TENANT_ID)) return unavailable();
    tenantId = PERSONAL_TENANT_ID;
  } else {
    if (typeof suppliedTenantId !== 'string' || !GUID_PATTERN.test(suppliedTenantId)) return unavailable();
    tenantId = suppliedTenantId.toLowerCase();
  }

  if (typeof input.clientId !== 'string' || !GUID_PATTERN.test(input.clientId)) return unavailable();
  const clientId = input.clientId.toLowerCase();

  const path = deps.path || pathDefault;
  if (typeof input.clientSecretFile !== 'string'
    || input.clientSecretFile.length > 4096
    || input.clientSecretFile.includes('\0')) {
    return unavailable();
  }
  try {
    if (!path.isAbsolute(input.clientSecretFile) || path.resolve(input.clientSecretFile) !== input.clientSecretFile) return unavailable();
  } catch {
    // HANDLE: path validation failures become an unavailable decision.
    return unavailable();
  }

  if (typeof input.instanceId !== 'string' || input.instanceId.trim() !== input.instanceId || input.instanceId.length === 0 || input.instanceId.length > 160) {
    return unavailable();
  }

  if (typeof input.canonicalOrigin !== 'string' || input.canonicalOrigin.trim() !== input.canonicalOrigin || input.canonicalOrigin.length > 2048) {
    return unavailable();
  }
  let originUrl;
  try {
    originUrl = new URL(input.canonicalOrigin);
  } catch {
    // HANDLE: malformed origins become a sanitized unavailable decision.
    return unavailable();
  }
  if (originUrl.protocol !== 'https:'
    || originUrl.username !== ''
    || originUrl.password !== ''
    || originUrl.search !== ''
    || originUrl.hash !== ''
    || originUrl.pathname !== '/') {
    return unavailable();
  }

  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  const expectedDiscoveryUrl = `${issuer}/.well-known/openid-configuration`;
  if ((input.authority !== undefined && input.authority !== issuer)
    || (input.issuer !== undefined && input.issuer !== issuer)
    || (input.discoveryUrl !== undefined && input.discoveryUrl !== expectedDiscoveryUrl)
    || input.discoveryHost !== undefined
    || input.discoveryEndpoint !== undefined
    || input.metadataUrl !== undefined) {
    return unavailable();
  }

  const transactionTtlMs = input.transactionTtlMs === undefined ? DEFAULT_TRANSACTION_TTL_MS : input.transactionTtlMs;
  const sessionAbsoluteMs = input.sessionAbsoluteMs === undefined ? DEFAULT_SESSION_ABSOLUTE_MS : input.sessionAbsoluteMs;
  const sessionIdleMs = input.sessionIdleMs === undefined ? DEFAULT_SESSION_IDLE_MS : input.sessionIdleMs;
  if (![transactionTtlMs, sessionAbsoluteMs, sessionIdleMs].every((value) => Number.isSafeInteger(value) && value > 0)
    || transactionTtlMs > MAX_TRANSACTION_TTL_MS
    || sessionAbsoluteMs > MAX_SESSION_LIFETIME_MS
    || sessionIdleMs > sessionAbsoluteMs) {
    return unavailable();
  }

  const canonicalOrigin = originUrl.origin;
  const config = {
    accountType,
    tenantId,
    issuer,
    clientId,
    canonicalOrigin,
    instanceId: input.instanceId,
    redirectUri: `${canonicalOrigin}/api/auth/microsoft/callback`,
    transactionTtlMs,
    sessionAbsoluteMs,
    sessionIdleMs,
  };
  return { ok: true, config };
}

async function readSecretFile(filename, { fs, constants, path, uid }) {
  if (typeof uid !== 'number' || !Number.isInteger(uid)) throw new Error('unavailable');
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0')) throw new Error('unavailable');

  const linkStat = await fs.lstat(filename);
  if (linkStat.isSymbolicLink()) throw new Error('unavailable');

  const noFollow = constants.O_NOFOLLOW === undefined ? 0 : constants.O_NOFOLLOW;
  const handle = await fs.open(filename, constants.O_RDONLY | noFollow);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()
      || stat.uid !== uid
      || stat.dev !== linkStat.dev
      || stat.ino !== linkStat.ino
      || ((stat.mode & 0o777) !== 0o400 && (stat.mode & 0o777) !== 0o600)
      || stat.size <= 0
      || stat.size > MAX_SECRET_FILE_BYTES) {
      throw new Error('unavailable');
    }

    const bounded = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
    let total = 0;
    while (total < bounded.length) {
      const { bytesRead } = await handle.read(bounded, total, bounded.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total === 0 || total > MAX_SECRET_FILE_BYTES) throw new Error('unavailable');
    const secret = bounded.subarray(0, total).toString('utf8').replace(/\r?\n$/, '');
    if (secret.trim().length === 0 || secret.includes('\0')) throw new Error('unavailable');
    return secret;
  } finally {
    await handle.close();
  }
}

async function loadMicrosoftOwnerConfig(input, deps = {}) {
  const path = deps.path || pathDefault;
  const decision = normalizeMicrosoftOwnerConfig(input, { path });
  if (!decision.ok) return decision;

  try {
    const sourceFs = deps.fs || fsDefault;
    const fs = deps.fsPromises || sourceFs.promises || sourceFs;
    const constants = deps.constants || sourceFs.constants || fsDefault.constants;
    const uid = deps.uid === undefined ? process.getuid?.() : deps.uid;
    const clientSecret = await readSecretFile(input.clientSecretFile, { fs, constants, path, uid });
    const config = { ...decision.config };
    const credentialDigest = crypto.createHash('sha256').update(clientSecret).digest('hex');
    const fingerprintInput = {
      accountType: config.accountType,
      tenantId: config.tenantId,
      issuer: config.issuer,
      clientId: config.clientId,
      canonicalOrigin: config.canonicalOrigin,
      instanceId: config.instanceId,
      redirectUri: config.redirectUri,
      transactionTtlMs: config.transactionTtlMs,
      sessionAbsoluteMs: config.sessionAbsoluteMs,
      sessionIdleMs: config.sessionIdleMs,
      credentialDigest,
    };
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');
    Object.defineProperties(config, {
      clientSecret: { value: clientSecret, enumerable: false },
      fingerprint: { value: fingerprint, enumerable: false },
    });
    return { ok: true, config };
  } catch {
    // HANDLE: filesystem and secret validation failures return no path or cause.
    return unavailable();
  }
}

module.exports = {
  readMicrosoftOwnerSettings,
  normalizeMicrosoftOwnerConfig,
  loadMicrosoftOwnerConfig,
};
