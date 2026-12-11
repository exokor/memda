'use strict';

// Boot wiring: install
// the off-LAN path layer ONCE per process, from `server/init/13.js`.
//
// Everything `lib/peer-path.js` needs is injected from here, so that module (and
// `lib/peer-transport.js`) stay dependency leaves: no db, no registry, no boot graph. This file is the
// composition point — it is the only place that knows both the path layer and the boot objects.
//
//   rows            `S.dbModule.listMachineRows()` — the SAME cached, control-safe list
//                   `lib/peer-row-fetch.js` (`server/init/01.js:300`) and `server/init/13.js:354` read.
//   coordinatorId   the applied population assignment's `coordinatorIds[0]` — the via.
//   signRequest     `lib/peer-identity.js` — the RFC 9421 signature the tunnel route verifies.
//   selfInstanceId  this box's instance id, the signature's keyid.
//   isOriginProven  a SYNC cache read (a pass holds `ORIGIN_PROOF_TTL_MS`, a failure the escalating
//                   negative TTL from `lib/verified-origin-identity.js` `proofVerdictTtlMs` — the
//                   same floor `lib/pool-uplink-boot.js:80-106` `_originVerified` uses). A dial NEVER
//                   waits on a proof: an unproven origin is simply skipped, and the proof itself
//                   — `lib/verified-origin-identity.js` `learnIdentityFromVerifiedOrigin`, which
//                   fetches the origin's manifest and verifies its member key — runs on a
//                   fire-and-forget task OFF the dial path.
//
// There is no flag. With no proven relay origin for an origin — the normal case on the home LAN —
// `viasFor` returns nothing and the dial is exactly today's single pinned connect.

/** The PASS window. A failure holds the escalating `proofVerdictTtlMs` window instead. */
const ORIGIN_PROOF_TTL_MS = 60_000;

// RFC 8767 serve-stale: an origin that
// PASSED within `PROOF_MAX_STALE_MS` stays proven while an INDETERMINATE recheck fails (timeout, 5xx,
// network) — re-checked every `STALE_RECHECK_MS` — and the last pass survives a restart in
// `PROOF_STORE_FILE`. Identity is never weakened: every tunnel attempt still runs the pinned TLS
// handshake through the tunnel (lib/peer-path.js). A never-proven origin stays skipped.
const PROOF_MAX_STALE_MS = 24 * 60 * 60 * 1000;
const STALE_RECHECK_MS = 30_000;
const PROOF_STORE_FILE = 'peer-origin-proofs.json';
/** A stored pass is rewritten at most this often per key (a pass every 60 s must not mean a write). */
const PROOF_STORE_REWRITE_MS = 10 * 60 * 1000;

/** `${instanceId}|${origin}` -> `{ok, at, ttlMs, fails, lastPassAt, stale?, seeded?}`. */
const _verdicts = new Map();
/** The persisted last-pass map, installed by `installPeerPath` (null ⇒ nothing is persisted). */
let _store = null;
/** Store writes run one at a time, off the event loop (the main-thread lint forbids sync fs). */
let _writeChain = Promise.resolve();
/** ONE `[peer-path] proof store …` error line per process (REPORT), never a storm. */
let _storeWarned = false;
/** Keys with a probe in flight — one probe per key per TTL window, never a second dial's worth. */
const _probes = new Set();

/** The ONE retry/TTL rule and the failure-forgetting seam, resolved LAZILY (this file opens no
 *  module graph at load; the edge to `lib/verified-origin-identity.js` already exists below). */
function _identityRules() {
  return require('./verified-origin-identity');
}

/**
 * A failure that SAYS the origin is wrong — it answered as someone else, or refused the request
 * outright — ends serve-stale at once. Anything else (timeout, 5xx, 408/429, network) is indeterminate.
 * @param {string} code a `learnIdentityFromVerifiedOrigin` verdict code
 * @returns {boolean}
 */
function _isDefinitiveFailure(code) {
  const value = String(code || '');
  if (value === 'origin_foreign') return true;
  return /^http_4\d\d$/.test(value) && value !== 'http_408' && value !== 'http_429';
}

function _storeError(what, error) {
  if (_storeWarned) return;
  _storeWarned = true;
  try {
    console.error(`[peer-path] proof store ${what} failed:`, (error && (error.code || error.message)) || error);
  } catch {
    /* expected: a logging fault never breaks the proof path */
  }
}

/** Read the store once; resolves `{}` when absent or invalid (one REPORT line, never a rejection). */
async function _readStore(file) {
  let text;
  try {
    text = await require('node:fs').promises.readFile(file, 'utf8');
  } catch (error) {
    if (error && error.code !== 'ENOENT') _storeError('read', error);
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    const proofs = parsed && parsed.version === 1 && parsed.proofs && typeof parsed.proofs === 'object' ? parsed.proofs : null;
    if (!proofs) throw Object.assign(new Error('unrecognised shape'), { code: 'EBADSHAPE' });
    const out = {};
    for (const [key, entry] of Object.entries(proofs)) {
      const at = Number(entry && entry.lastPassAt);
      if (key.includes('|') && Number.isFinite(at) && at > 0) out[key] = { lastPassAt: at };
    }
    return out;
  } catch (error) {
    _storeError('parse', error);
    return {};
  }
}

/** Remember a pass; an atomic temp-file + rename write, at most once per `PROOF_STORE_REWRITE_MS`. */
function _persistPass(key, at) {
  if (!_store || !_store.file) return;
  const prev = _store.proofs[key];
  if (prev && at - prev.lastPassAt < PROOF_STORE_REWRITE_MS) return;
  _store.proofs[key] = { lastPassAt: at };
  const { file } = _store;
  const body = JSON.stringify({ version: 1, proofs: _store.proofs });
  _writeChain = _writeChain
    .then(() => {
      const { writeFileAtomic } = require('@memda/shared/platform/fs-replace');
      const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs');
      return writeFileAtomic(file, body, { mode: OWNER_FILE_MODE });
    })
    .catch((error) => _storeError('write', error)); // REPORT: a lost write only costs the next boot its head start
}

/**
 * Is `origin` proven to serve `instanceId`? Synchronous by contract (a dial never waits on a
 * proof): the cached verdict when it is fresh, otherwise `false` AND a fire-and-forget probe.
 *
 * The freshness window is the ENTRY's own `ttlMs` — `ORIGIN_PROOF_TTL_MS` for a pass, the
 * escalating negative TTL for a failure — so a failed first proof costs the tunnel ~2 s, not 60 s.
 *
 * @param {string} origin `https://…` relay/alias origin
 * @param {string} instanceId the instance the origin claims to be
 * @param {{learnIdentity: Function, verifyOriginIdentity?: Function, upsertMachineRow?: Function,
 *          rowFor?: Function, now: Function, onVerdict?: Function}} deps
 * @returns {boolean}
 */
function _isOriginProven(origin, instanceId, deps) {
  const id = String(instanceId === undefined || instanceId === null ? '' : instanceId).trim();
  const value = String(origin === undefined || origin === null ? '' : origin).trim();
  if (!id || !value) return false;
  const key = `${id}|${value}`;
  const stamp = Number(deps.now());
  const cached = _verdicts.get(key);
  if (cached && stamp - cached.at < cached.ttlMs) return cached.ok === true;
  if (!_probes.has(key)) {
    _probes.add(key);
    Promise.resolve()
      .then(() => deps.learnIdentity(id, [value], {
        verifyOriginIdentity: deps.verifyOriginIdentity,
        upsertMachineRow: deps.upsertMachineRow,
        rowFor: deps.rowFor,
      }))
      .then((verdict) => {
        const passed = !!(verdict && verdict.ok === true);
        const code = String((verdict && verdict.code) || 'probe_failed');
        const prev = _verdicts.get(key);
        const at = Number(deps.now());
        // The count is CONSECUTIVE: a previous failure advances it, a pass resets it.
        const fails = passed ? 0 : (prev ? prev.fails || 0 : 0) + 1;
        const lastPassAt = passed ? at : Number((prev && prev.lastPassAt) || 0);
        // RFC 8767: an indeterminate failure inside the stale window keeps the key proven.
        const stale = !passed && lastPassAt > 0 && !_isDefinitiveFailure(code) && at - lastPassAt <= PROOF_MAX_STALE_MS;
        const ok = passed || stale;
        const ttlMs = stale ? STALE_RECHECK_MS : _identityRules().proofVerdictTtlMs(passed, fails);
        _verdicts.set(key, { ok, at, ttlMs, fails, lastPassAt, stale });
        if (passed) _persistPass(key, at);
        if (typeof deps.onVerdict === 'function') deps.onVerdict({ instanceId: id, origin: value, ok, code, stale });
        // A PASS is the proof the
        // gated extra racer was waiting for — wake it (lib/peer-path.js). No-op when nothing is gated,
        // so this is free on every pass.
        if (passed && typeof deps.notifyProofPassed === 'function') {
          try {
            deps.notifyProofPassed(value);
          } catch {
            /* expected: a waker fault never breaks the proof path */
          }
        }
        // ONE line per verdict CHANGE — a key's first verdict in this process, a flip of
        // `ok`, or the first stale serve. A repeat says nothing (the log storm is half the
        // defect). `origin` only: never a path, query or credential.
        const firstInProcess = !prev || prev.seeded === true;
        if (firstInProcess || prev.ok !== ok || (stale && !prev.stale)) {
          try {
            console.log(`[peer-path] proof id=${id} origin=${value} ok=${ok ? 1 : 0} code=${code} retryMs=${ttlMs}${stale ? ' stale=1' : ''}`);
          } catch {
            /* expected: a logging fault never breaks the proof path */
          }
        }
      })
      .catch(() => {
        // expected: the identity helper never rejects — a failed proof simply leaves no verdict, and
        // the next dial fires a fresh probe because nothing was cached.
      })
      .finally(() => {
        _probes.delete(key);
      });
  }
  return cached ? cached.ok === true : false;
}

/** The registry's cached row list — the one reader, never a second lookup. `[]` when unreadable. */
function _rowsFrom(S, override) {
  if (typeof override === 'function') return override();
  try {
    const list = S && S.dbModule && typeof S.dbModule.listMachineRows === 'function' ? S.dbModule.listMachineRows() : null;
    return Array.isArray(list) ? list : [];
  } catch {
    return []; // expected: an unreadable registry offers no via — the direct dial still runs
  }
}

/** The applied assignment's coordinator id, or '' when this box has no applied assignment. */
function _coordinatorIdFrom(S, override) {
  if (typeof override === 'function') return String(override() || '');
  if (typeof override === 'string' && override) return override;
  try {
    const population = S.populationConfiguration.currentPopulationConfiguration();
    const assignment = population && population.configured === true ? population.assignment : null;
    const ids = (assignment && assignment.coordinatorIds) || [];
    return String((Array.isArray(ids) && ids[0]) || '');
  } catch {
    return ''; // expected: an unconfigured population has no coordinator — the direct dial still runs
  }
}

/**
 * Install the path layer for this process. Called once from `server/init/13.js`.
 *
 * @param {object} S the boot state (`server/init/01.js`'s `S`)
 * @param {{rows?: Function, coordinatorId?: Function|string, selfInstanceId?: Function,
 *          signRequest?: Function, learnIdentity?: Function, verifyOriginIdentity?: Function,
 *          upsertMachineRow?: Function, setTunnelDialer?: Function, now?: Function}} [deps]
 *        Test/composition seams. In production every one of them is derived from `S` or the module
 *        that owns it.
 * @returns {{dialer: Function, reset: Function, status: Function, stop: Function}}
 */
function installPeerPath(S, deps = {}) {
  const peerPath = require('./peer-path');
  const peerTransport = require('./peer-transport');
  const identity = require('./peer-identity');
  // The per-origin LAN demotion store. A wake or an interface change may be WHY a
  // LAN origin failed, so the same `path-reset` event that forgets the proof caches below forgets every
  // demotion too — otherwise a network change could park a member's LAN origin for the whole backoff.
  const originStatus = deps.originStatus || require('./peer-request-status');
  const learnIdentity = typeof deps.learnIdentity === 'function'
    ? deps.learnIdentity
    : require('./verified-origin-identity').learnIdentityFromVerifiedOrigin;
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  // Seed the proof cache from the last passes persisted before this restart, so the first
  // dial after a boot races the tunnel at once (the expired seed answers `true` and fires a recheck).
  const storeFile = typeof deps.proofStorePath === 'string' && deps.proofStorePath
    ? deps.proofStorePath
    : require('node:path').join(require('./data-dir').getDataDir(), PROOF_STORE_FILE);
  const store = { file: storeFile, proofs: {} };
  _store = store;
  const proofsReady = _readStore(storeFile).then((stored) => {
    if (_store !== store) return; // a later install (tests) replaced this one
    store.proofs = { ...stored, ...store.proofs }; // a pass that landed meanwhile wins
    const bootAt = Number(now());
    for (const [key, entry] of Object.entries(stored)) {
      if (bootAt - entry.lastPassAt > PROOF_MAX_STALE_MS || _verdicts.has(key)) continue;
      _verdicts.set(key, { ok: true, stale: true, seeded: true, at: 0, ttlMs: 0, fails: 0, lastPassAt: entry.lastPassAt });
      // A seeded pass is a proof that landed AFTER the boot dials started — wake the gated
      // extra racers (lib/peer-path.js). The key is `${instanceId}|${origin}`; the origin is what a
      // gated dial waits on.
      const sep = key.indexOf('|');
      if (sep >= 0) {
        try {
          peerPath.notifyProofPassed(key.slice(sep + 1));
        } catch {
          /* expected: a waker fault never fails the boot seed */
        }
      }
    }
  });
  const linkQuality = deps.linkQuality || require('./link-quality');
  // The dial park lives
  // in lib/link-quality-wiring.js; this composition point is where the peer-path `path-reset` event is
  // already handled (belt below), so the wake is wired here — lib/peer-path.js stays a leaf.
  const lqWiring = deps.linkQualityWiring || require('./link-quality-wiring');
  const readRows = () => _rowsFrom(S, deps.rows);
  const coordinatorId = () => _coordinatorIdFrom(S, deps.coordinatorId);
  const proofDeps = {
    learnIdentity,
    now,
    verifyOriginIdentity: deps.verifyOriginIdentity,
    upsertMachineRow: deps.upsertMachineRow,
    onVerdict: deps.onVerdict,
    // A passing verdict wakes the gated extra racer waiting on that origin (lib/peer-path.js).
    // The dial path itself never waits; only the one extra racer may.
    notifyProofPassed: (origin) => peerPath.notifyProofPassed(origin),
  };
  const rowFor = (instanceId) => readRows().find((row) => String((row && row.instanceId) || '') === String(instanceId)) || null;
  const selfInstanceId = typeof deps.selfInstanceId === 'function'
    ? deps.selfInstanceId
    : () => {
      try {
        return String(S.populationSelfInstanceId() || '');
      } catch {
        return ''; // expected: no instance id means no signature — the tunnel attempt then fails, never hangs
      }
    };
  const handle = peerPath.install({
    // Any other seam the caller supplies (WebSocketImpl, the timers, a fake link watch, …) rides
    // through unchanged; the DERIVED readers below win over a same-named key.
    ...deps,
    // The ONE row lookup (lib/peer-transport.js) — never a second ordering over the registry.
    rowForOrigin: peerTransport.rowForOrigin,
    rows: readRows,
    coordinatorId,
    isOriginProven: (origin, instanceId) => _isOriginProven(origin, instanceId, { ...proofDeps, rowFor }),
    signRequest: typeof deps.signRequest === 'function' ? deps.signRequest : (input) => identity.signRequest(input),
    selfInstanceId,
  });
  // The LINK reactions — recycle every open machine link on `path-reset` and
  // the links that own an origin on its `path-changed` promotion. `lib/remote-machine-link.js` is
  // required LAZILY (inside the resolver, at the first path event): it is a large boot module this
  // composition point is the ONE place allowed to know. A caller may inject `deps.links` (a fake) or
  // `deps.links === false` to leave the reactions unwired.
  let pathLinks = null;
  if (deps.links !== false) {
    try {
      pathLinks = require('./peer-path-links').installPeerPathLinks({
        peerPath,
        links: deps.links !== undefined ? deps.links : () => require('./remote-machine-link'),
      });
    } catch (error) {
      // REPORT: a reaction-wiring fault must never fail the boot install; the path layer still stands.
      console.error('[peer-path] link reactions install failed:', (error && error.message) || error);
    }
  }
  // A NETWORK CHANGE forgets FAILURES in BOTH proof caches — the failure may have been the
  // network, not the origin — and keeps passes, which cost nothing. `path-reset` is `lib/peer-path.js`
  // `reset()` on wake / interface change. Held so `stop()` releases it exactly once.
  const offPathReset = typeof peerPath.onChange === 'function'
    ? peerPath.onChange((event, payload) => {
      if (event !== 'path-reset') return;
      for (const [key, entry] of _verdicts) {
        if (!entry || entry.ok !== true) _verdicts.delete(key);
      }
      try {
        _identityRules().forgetFailedVerdicts();
      } catch {
        // expected: the boot cache above is already cleared — a missing identity module is not a fault
      }
      // A new network path also forgets every LAN-origin demotion — the failure
      // may have been the network, not the origin, so the next request dials again at once.
      try {
        if (originStatus && typeof originStatus.clearAllOriginDemotions === 'function') originStatus.clearAllOriginDemotions();
      } catch {
        // expected: a store fault never stops the proof caches above from being cleared
      }
      // A new path is a new epoch for the per-box link estimator (QUIC RFC 9000 section 9.4 resets
      // congestion state on a new path): RTTs measured across a sleep say nothing about the new link.
      if (linkQuality && typeof linkQuality.resetEpoch === 'function') {
        try {
          linkQuality.resetEpoch(String((payload && payload.reason) || 'path-reset'));
        } catch {
          /* expected: an estimator fault never stops the proof caches above from being cleared */
        }
      }
      // A new network path also WAKES every PARKED member row — silence restarts now, so a
      // long-unreachable row is probed at the base cadence again for the first 10 min (lib/link-quality-wiring.js).
      if (lqWiring && typeof lqWiring.noteNetworkWake === 'function') {
        try {
          lqWiring.noteNetworkWake();
        } catch {
          /* expected: a wake fault never stops the proof-cache clear or the epoch reset above */
        }
      }
    })
    : null;
  return {
    ...handle,
    /** Settles once the persisted proofs are seeded (boot dials before it simply see none yet). */
    proofsReady,
    stop() {
      if (offPathReset) offPathReset();
      if (pathLinks && typeof pathLinks.stop === 'function') pathLinks.stop();
      handle.stop();
    },
  };
}

/** Tests only: drop every cached origin verdict, in-flight probe and the installed proof store. */
function _resetForTests() {
  _verdicts.clear();
  _probes.clear();
  _store = null;
  _storeWarned = false;
}

/** Tests only: settles when every queued proof-store write has finished. */
function _proofStoreWritesForTests() {
  return _writeChain;
}

module.exports = {
  ORIGIN_PROOF_TTL_MS,
  PROOF_MAX_STALE_MS,
  STALE_RECHECK_MS,
  PROOF_STORE_FILE,
  installPeerPath,
  _isOriginProven,
  _isDefinitiveFailure,
  _resetForTests,
  _proofStoreWritesForTests,
};
