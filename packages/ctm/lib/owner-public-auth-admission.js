'use strict';

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_CLIENT_LIMIT = 8;
const DEFAULT_PROCESS_LIMIT = 128;
const MAX_CLIENTS = 1_024;
const MAX_CLIENT_KEY_LENGTH = 128;

function createOwnerPublicAuthAdmission({
  now = Date.now,
  clientKey,
  clientLimit = DEFAULT_CLIENT_LIMIT,
  processLimit = DEFAULT_PROCESS_LIMIT,
  windowMs = DEFAULT_WINDOW_MS,
  maxClients = MAX_CLIENTS,
} = {}) {
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (clientKey !== undefined && typeof clientKey !== 'function') throw new TypeError('clientKey must be a function');
  if (!Number.isSafeInteger(clientLimit) || clientLimit < 1
    || !Number.isSafeInteger(processLimit) || processLimit < 1
    || !Number.isSafeInteger(windowMs) || windowMs < 1
    || !Number.isSafeInteger(maxClients) || maxClients < 1) {
    throw new TypeError('owner public-auth limits must be positive safe integers');
  }

  const clients = new Map();
  let processBucket = null;
  let disposed = false;

  function currentBucket(bucket, timestamp) {
    if (!bucket || timestamp >= bucket.resetAt) {
      return { count: 0, resetAt: timestamp + windowMs };
    }
    return bucket;
  }

  function retryAfter(bucket, timestamp) {
    return Math.max(1, Math.ceil((bucket.resetAt - timestamp) / 1000));
  }

  function check(req) {
    if (disposed) return { ok: false, status: 503, code: 'owner_auth_unavailable', retryAfterSeconds: 2 };

    let timestamp;
    try { timestamp = Number(now()); }
    catch { timestamp = NaN; }
    if (!Number.isFinite(timestamp)) {
      return { ok: false, status: 503, code: 'owner_auth_unavailable', retryAfterSeconds: 2 };
    }

    for (const [key, bucket] of clients) {
      if (timestamp >= bucket.resetAt) clients.delete(key);
    }

    processBucket = currentBucket(processBucket, timestamp);
    let key = '';
    try { key = clientKey ? clientKey(req) : req?.socket?.remoteAddress; }
    catch { key = ''; }
    if (typeof key !== 'string' || !key || key.length > MAX_CLIENT_KEY_LENGTH) key = 'unknown';

    let clientBucket = clients.get(key);
    if (clientBucket && timestamp >= clientBucket.resetAt) {
      clients.delete(key);
      clientBucket = null;
    }
    if (!clientBucket && clients.size >= maxClients) {
      return {
        ok: false,
        status: 429,
        code: 'owner_public_auth_rate_limited',
        retryAfterSeconds: retryAfter(processBucket, timestamp),
      };
    }
    clientBucket = currentBucket(clientBucket, timestamp);

    if (processBucket.count >= processLimit || clientBucket.count >= clientLimit) {
      const processRetry = processBucket.count >= processLimit ? retryAfter(processBucket, timestamp) : 0;
      const clientRetry = clientBucket.count >= clientLimit ? retryAfter(clientBucket, timestamp) : 0;
      return {
        ok: false,
        status: 429,
        code: 'owner_public_auth_rate_limited',
        retryAfterSeconds: Math.max(1, processRetry, clientRetry),
      };
    }

    processBucket.count += 1;
    clientBucket.count += 1;
    clients.set(key, clientBucket);
    return { ok: true };
  }

  function dispose() {
    disposed = true;
    clients.clear();
    processBucket = null;
  }

  return { check, dispose };
}

module.exports = { createOwnerPublicAuthAdmission };
