// @test-inputs: ../../../lib/machine-pairing.js ../../../lib/machine-pair-attempts.js ../../../lib/pool-discovery.js ../../../lib/api/machines.js ../../../lib/api/machine-pool.js ../../../lib/api/machine-pairing.js ../../../lib/api/machines/ ../../../lib/machine-pin-upgrade.js ../../../lib/peer-transport.js ../../../lib/lan-listener.js ../../../lib/api/machine-pool/ ../../../lib/peer-transport/
'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');



/**
 * The four DB-owner ops lib/machine-pairing.js calls, in memory. Rows are kept in the exact shape
 * db.js's listLivePairingOffers returns, so the liveness predicate under test is this store's, not
 * the module's: the module must not re-filter for expiry or redemption.
 */
function createFakeDb({ randomBytes = (n) => crypto.randomBytes(n), markChanges = 1 } = {}) {
  const rows = [];
  const calls = [];
  // F3: the row count a real `UPDATE ... WHERE id = ? AND redeemed_at IS NULL` reports. It is 1 for
  // the caller that wins the race and 0 for the one that lost it, so the fake has to be able to say
  // 0 while the row still reads as claimed.
  const state = { markChanges };
  let seq = 0;
  return {
    rows,
    calls,
    state,
    async listLivePairingOffers({ at = 0 } = {}) {
      calls.push({ op: 'listLivePairingOffers', at });
      return rows
        .filter((row) => row.redeemedAt === null && row.expiresAt > at)
        .map((row) => ({ id: row.id, codeHash: row.codeHash, createdAt: row.createdAt, expiresAt: row.expiresAt }));
    },
    async insertPairingOffer({ id, codeHash, createdAt = 0, expiresAt = 0 } = {}) {
      calls.push({ op: 'insertPairingOffer', id, codeHash, createdAt, expiresAt });
      seq += 1;
      rows.push({
        id: id || `id-${seq}`,
        codeHash,
        createdAt,
        expiresAt,
        redeemedAt: null,
        redeemedBy: null,
      });
      return 1;
    },
    async markPairingOfferRedeemed({ id, at = 0, redeemedBy = '' } = {}) {
      calls.push({ op: 'markPairingOfferRedeemed', id, at, redeemedBy });
      const row = rows.find((entry) => entry.id === id && entry.redeemedAt === null);
      if (!row) return 0;
      row.redeemedAt = at;
      row.redeemedBy = redeemedBy;
      return state.markChanges;
    },
    async burnLivePairingOffers({ at = 0 } = {}) {
      calls.push({ op: 'burnLivePairingOffers', at });
      let burned = 0;
      for (const row of rows) {
        if (row.redeemedAt === null && row.expiresAt > at) {
          row.redeemedAt = at;
          row.redeemedBy = 'burned';
          burned += 1;
        }
      }
      return burned;
    },
    // Test-only helper: every string the module ever handed this fake. The hash-at-rest case greps
    // it for the plaintext code.
    serializedCalls() {
      return calls.map((call) => JSON.stringify(call)).join('\n');
    },
    _randomBytes: randomBytes,
  };
}

/** A `randomBytes` that walks a caller-supplied byte queue, so a rejection path is exact. */
function byteScript(values) {
  const queue = [...values];
  return (n) => {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i += 1) out[i] = queue.length ? queue.shift() : 0;
    return out;
  };
}

// ---------------------------------------------------------------------------------------------
// The pairing string gains ONE
// optional field, `f` — the SHA-256 fingerprint of the box's LAN TLS leaf — so a pin can exist
// before any machine row does. The key is written only in canonical form (64 lowercase hex); every
// other value omits it. Presence is asserted with `'f' in payload`, never with truthiness: `f: ''`
// and `f` absent look the same to `if (payload.f)`, and only one of them is what this contract says.
// ---------------------------------------------------------------------------------------------

/** The raw JSON inside the container — the only place key PRESENCE is observable. */
function pairingPayload(value) {
  assert.equal(typeof value, 'string', 'encodePairingString returns a string');
  assert.equal(value.startsWith(S.PAIRING_STRING_PREFIX), true, 'a pairing string starts with the prefix');
  return JSON.parse(Buffer.from(value.slice(S.PAIRING_STRING_PREFIX.length), 'base64url').toString('utf8'));
}

/** A container built by hand, so a case can put an `f` on the wire that the encoder would refuse to write. */
function container(payload) {
  return `${S.PAIRING_STRING_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

/** One v1 payload with a well-formed code and one url, before any `f` is layered on. */
function minimalPayload(extra = {}) {
  return { v: 1, i: 'inst-abc', n: 'box-a', u: ['http://192.0.2.5:3556'], c: 'WDJB-MJHT', ...extra };
}

/** Deterministic 32-bit PRNG (mulberry32) — it is a seeded loop, never `Math.random()`. */
function seededBytes(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * /AC3: the join's member set is BOUNDED and REQUIRES this machine's own entry

 * lib/api/machine-directory-pairing.js reads it from the live own-roster seam and refuses BY NAME
 * (`population_setup_required` / `source_unreachable`) when the source has no strict id or no dial
 * URL, BEFORE any code is spent or the pool secret is handed over. Production wires that seam in
 * lib/api/machines.js's configure() to the real identity read plus lib/api/machine-pool.js's bound
 * listeners; a unit process has NO database (`_instanceId()` is '') and binds nothing, so the fake
 * must supply BOTH through the same configure seam — an absent model of self is refused, never
 * silently allowed. The owner-pinned population assignment is modelled explicitly as KNOWN and
 * UNCONFIGURED (the honest "no fleet configured" state the join still reports as setup_required),
 * so no case depends on whatever the process-wide configuration facade happens to hold. Call this
 * AFTER machinesApi.configure(): that call re-binds this module's own seams to the production
 * closures, and a later configure() merges on top of it.
 */
function configurePairingSelf({ instanceId = 'self-box-1', urls = ['http://127.0.0.1:3456'] } = {}) {
  require('../../../lib/api/machine-directory-pairing').configure({
    instanceId: () => instanceId,
    selfMember: () => ({ instanceId, urls }),
    configuration: () => ({ configured: false, revision: 0, assignment: null, updatedAt: 0 }),
  });
}

// ── Listener-aware reach, and the receiver's identity assertion ───────────────────────
// Both cases drive the REAL shipped handlers with injected seams — no server,
// no port, no clock — so the contract is proven by the code that serves it.

/** The deps lib/api/machine-pool.js's offers-side read needs, with the listener seam under test. */
function configurePoolReach({ listeners, publicOrigin = () => '' }) {
  const poolApi = require('../../../lib/api/machine-pool');
  poolApi.configure({
    db: {},
    pool: {},
    machineSelf: { current: () => ({ displayName: 'reach-box' }) },
    registry: {},
    readJsonRequestBody: async () => ({}),
    sendJsonResponse: () => {},
    listenPort: 3456,
    publicOrigin,
    listeners,
  });
  return poolApi;
}
exports.createFakeDb = createFakeDb;
exports.byteScript = byteScript;
exports.pairingPayload = pairingPayload;
exports.container = container;
exports.minimalPayload = minimalPayload;
exports.seededBytes = seededBytes;
exports.configurePairingSelf = configurePairingSelf;
exports.configurePoolReach = configurePoolReach;
