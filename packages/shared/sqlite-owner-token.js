'use strict';

const crypto = require('node:crypto');

let ownerTokens = new WeakSet();
let owners = new Map();
let readLeases = new Set();

function required(value, label) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
}

function claimSqliteOwnerToken({ databaseId, ownerId } = {}) {
  const db = required(databaseId, 'databaseId');
  const owner = required(ownerId, 'ownerId');
  const existing = owners.get(db);
  if (existing) {
    if (existing.ownerId !== owner) throw new Error(`SQLite database ${db} is already owned by ${existing.ownerId}`);
    return existing;
  }
  const token = Object.freeze({
    kind: 'sqlite-owner-token',
    databaseId: db,
    ownerId: owner,
    tokenId: crypto.randomUUID(),
  });
  ownerTokens.add(token);
  owners.set(db, token);
  return token;
}

function assertSqliteOwnerToken(token, databaseId) {
  if (!token || !ownerTokens.has(token)) throw new Error('invalid SQLite owner token');
  if (databaseId && token.databaseId !== databaseId) {
    throw new Error(`SQLite owner token for ${token.databaseId} cannot write ${databaseId}`);
  }
  if (owners.get(token.databaseId) !== token) throw new Error(`SQLite owner token for ${token.databaseId} is no longer authoritative`);
  return token;
}

function createSqliteReadLease({ databaseId, readerId, now = Date.now } = {}) {
  const db = required(databaseId, 'databaseId');
  const reader = required(readerId, 'readerId');
  const createdAt = Number(now());
  let closed = false;
  const lease = Object.freeze({
    kind: 'sqlite-read-lease',
    databaseId: db,
    readerId: reader,
    leaseId: crypto.randomUUID(),
    snapshot() {
      return Object.freeze({
        databaseId: db,
        readerId: reader,
        leaseId: lease.leaseId,
        createdAt,
        ageMs: Math.max(0, Number(now()) - createdAt),
        closed,
      });
    },
    close() {
      if (closed) return Object.freeze({ closed: true, alreadyClosed: true });
      closed = true;
      readLeases.delete(lease);
      return Object.freeze({ closed: true, alreadyClosed: false });
    },
  });
  readLeases.add(lease);
  return lease;
}

function ownerTopologySnapshot() {
  const writers = {};
  for (const [databaseId, token] of [...owners].sort(([a], [b]) => a.localeCompare(b))) {
    writers[databaseId] = Object.freeze({ databaseId, ownerId: token.ownerId, tokenId: token.tokenId });
  }
  return Object.freeze({
    writers: Object.freeze(writers),
    readers: Object.freeze([...readLeases].map((lease) => lease.snapshot())),
  });
}

function resetSqliteOwnerAuthoritiesForTests() {
  ownerTokens = new WeakSet();
  owners = new Map();
  readLeases = new Set();
}

module.exports = {
  assertSqliteOwnerToken,
  claimSqliteOwnerToken,
  createSqliteReadLease,
  ownerTopologySnapshot,
  resetSqliteOwnerAuthoritiesForTests,
};
