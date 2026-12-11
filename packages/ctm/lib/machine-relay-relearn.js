'use strict';

// Re-learn a keyed box's LAN urls over its OWN verified relay origin.
//
// THE GAP. The probe sweep re-points `machines.url` only when one of the row's STORED dial
// candidates answers (`probeMachinesOnce`'s `urlMoved`), candidates come only from the row, and the
// LAN pin is scoped to `row.lanTls.urls` (lib/peer-transport.js `pinFor`/`spkiPinFor`). A box that
// changes LAN address therefore answers nowhere the hub still knows, and the one channel that still
// works — the box's relay origin, whose manifest read is bearer-authenticated and whose identity the
// hub can PROVE — is never asked. Two facts make the fix small and safe: the manifest the relay serves
// carries the box's current `lanTls` pin (address AND key), and the hub already knows how to prove
// that origin is that box (lib/peer-identity.js `verifyOriginIdentity`).
//
// THE RULE (the pin follows the KEY, never the address). This module adopts the manifest's
// LAN urls ONLY under the SPKI the row already pins. A manifest served by a DIFFERENT instance
// (`origin_foreign`) or naming a different key writes NOTHING: an address a relay can rewrite is not
// evidence, and a relay that could re-point the hub at a new key would be a relay that can impersonate
// the box. `url` is never written here either — the sweep's own `urlMoved` write moves it, and only
// after a pinned dial of the new address proves the key.
//
// WHERE IT LIVES. The sweep in lib/machine-registry/parts/01-probe-agent.js sits at its 1500-line cap,
// so the orchestration lives here (the reason lib/link-quality-wiring.js and lib/machine-lan-repin.js
// hold theirs) and that file keeps a one-line call site.

// At most one relay read per row per 5 minutes, process-wide (injectable — see `lastAttemptAt`).
const RELEARN_MIN_INTERVAL_MS = 300000;
// The store's own relay-origin cap (`db/parts/14-record-sync.js` PEER_RELAY_ORIGINS_MAX).
const RELAY_ORIGINS_MAX = 4;
// The store's own LAN url cap (`db/parts/14-record-sync.js` _normalizeLanTls / the wire gate
// `lib/population-directory-rows.js` MAX_LAN_TLS_URLS). The merged dial list is bounded by it too.
const URLS_MAX = 8;
const SPKI_RE = /^[0-9a-f]{64}$/;
const LOG_PREFIX = '[machine-relearn]';

/** instanceId -> hub-clock ms of this process's last relay read for that row. */
const _lastAttemptAt = new Map();
/** instanceId -> { at, outcome, code } — the LAST real verdict, read by GET /api/machines. */
const _records = new Map();

/** Test seam: drop this process's rate-limit stamps and verdict records. */
function _resetForTests() {
  _lastAttemptAt.clear();
  _records.clear();
}

function _text(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _block(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * The row's relay origins, gated exactly like the store's own rule — https origin-form strings
 * only, de-duplicated, capped. A non-URL or a plaintext origin advertises nothing and is dropped.
 */
function _relayOrigins(value) {
  const out = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const origin = _text(raw, 1000).replace(/\/+$/, '');
    if (!origin || out.includes(origin)) continue;
    let parsed = null;
    try { parsed = new URL(origin); } catch { parsed = null; /* expected: a non-URL advertises nothing */ }
    if (!parsed || parsed.protocol !== 'https:') continue;
    out.push(origin);
    if (out.length >= RELAY_ORIGINS_MAX) break;
  }
  return out;
}

/** The store's LAN-url gate, re-applied to the manifest's list: https only, de-duplicated, capped. */
function _httpsUrls(value) {
  const out = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const url = _text(raw, 1000).replace(/\/+$/, '');
    if (!url || out.includes(url)) continue;
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; /* expected: a non-URL advertises nothing */ }
    if (!parsed || parsed.protocol !== 'https:') continue;
    out.push(url);
    if (out.length >= URLS_MAX) break;
  }
  return out;
}

/** Set equality on two url lists (the "unchanged" test): order never matters, duplicates cannot. */
function _sameSet(left, right) {
  if (left.length !== right.length) return false;
  const seen = new Set(right);
  return left.every((url) => seen.has(url));
}

/** The hub clock the caller injected — a number, a function, or `Date.now()`. Never NaN. */
function _clock(now) {
  const value = typeof now === 'function' ? now() : now;
  const ms = Number(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

/**
 * Record and log ONE line per REAL outcome, then return the verdict. `rate_limited`
 * is the no-op outcome — nothing was attempted and there is nothing to say, so it leaves neither a
 * line nor a record; `relearn` on the row therefore always reads the last verdict actually reached.
 * The line names the instance, the outcome and the code, and never a url, a token or a header.
 * A log sink that throws is swallowed: a re-learn verdict is never lost to a faulting logger.
 *
 * when the verdict carries a `cause` (the proving verdict's reason — a fetch error code,
 * `http_<status>`, `body`, `no_instance`), the line appends ` cause=<cause>` so a `relay_failed` reads
 * as more than a bare code. A cause is a name, never a url, a token or a header.
 */
function _settle(deps, instanceId, at, verdict) {
  if (verdict.outcome === 'rate_limited') return verdict;
  if (instanceId) _records.set(instanceId, { at, outcome: verdict.outcome, code: verdict.code || '' });
  const cause = verdict.cause ? ` cause=${verdict.cause}` : '';
  const line = `${LOG_PREFIX} machine=${instanceId || '-'} outcome=${verdict.outcome} code=${verdict.code || '-'}${cause}`;
  try {
    (typeof deps.log === 'function' ? deps.log : console.log)(line);
  } catch { /* expected: a faulting log sink is never a failed re-learn */ }
  return verdict;
}

/**
 * Re-learn one row's LAN urls over its own verified relay origin.
 *
 * The verdict table (never throws; every path is a verdict):
 *   `no_relay`          the row advertises no https relay origin — there is no channel to ask.
 *   `no_pin`            `row.lanTls.spki` is not 64-hex — there is no key to hold the answer to.
 *   `rate_limited`      this row was asked < RELEARN_MIN_INTERVAL_MS ago. No network call.
 *   `relay_failed`      every relay origin refused (its own code, e.g. `origin_foreign` on an
 *                       instanceId mismatch, `http_401`, `probe_failed`). No write.
 *   `key_changed`       the manifest names a DIFFERENT 64-hex SPKI than the row pins. No write.
 *   `unchanged`         the manifest's LAN urls are the row's own set. No write.
 *   `adopted`           the manifest proved the SAME key and published urls the row lacked; the row's
 *                       pin, url list and dial list were updated through `upsertMachineRow`.
 *
 * @param {object} row   a machine row (or its view): `{instanceId, url, urls?, lanTls?, peer?}`.
 * @param {object} [deps]
 * @param {Function} [deps.verifyOriginIdentity] lib/peer-identity.js `verifyOriginIdentity` (required
 *        for any outcome but the three refusals that never touch the network).
 * @param {string} [deps.bearer]   the pool bearer for the relay read; omitted ⇒ the prover's own
 *        `_poolBearer()` (lib/machine-pool `getMachinePool().token()`) — exactly what every existing
 *        relay `verifyOriginIdentity` call in the hub relies on.
 * @param {Function} [deps.upsertMachineRow] the owner write (`db/parts/14-record-sync.js`).
 * @param {number|Function} [deps.now] hub clock (defaults to `Date.now()`).
 * @param {Function} [deps.log]  one-line sink (defaults to `console.log`).
 * @param {Map} [deps.lastAttemptAt] the per-row rate-limit map (tests inject their own).
 * @returns {Promise<{outcome:string, code?:string}>}
 */
async function relearnLanAddressOverRelay(row, deps = {}) {
  const target = _block(row) || {};
  const at = _clock(deps.now);
  const instanceId = _text(target.instanceId || target.instance_id, 160);
  const attempts = deps.lastAttemptAt instanceof Map ? deps.lastAttemptAt : _lastAttemptAt;

  // The three refusals decided WITHOUT touching the network.
  const peer = _block(target.peer);
  const origins = _relayOrigins(peer && peer.relayOrigins);
  if (!origins.length) return _settle(deps, instanceId, at, { outcome: 'no_relay' });
  const pinnedBlock = _block(target.lanTls);
  const pinnedSpki = pinnedBlock ? _text(pinnedBlock.spki, 64).toLowerCase() : '';
  if (!SPKI_RE.test(pinnedSpki)) return _settle(deps, instanceId, at, { outcome: 'no_pin' });
  const previous = Number(attempts.get(instanceId)) || 0;
  if (instanceId && previous && at - previous < RELEARN_MIN_INTERVAL_MS) return _settle(deps, instanceId, at, { outcome: 'rate_limited' });
  if (instanceId) attempts.set(instanceId, at);

  const verify = typeof deps.verifyOriginIdentity === 'function' ? deps.verifyOriginIdentity : null;
  if (!verify) return _settle(deps, instanceId, at, { outcome: 'relay_failed', code: 'no_verifier' });

  // The proof, through each advertised relay origin in turn. The prover never throws and never
  // dials without a fetch, so a missing dialer is a verdict here rather than a failure mode.
  let verdict = null;
  let code = 'probe_failed';
  // the last refusal's own `cause`, carried out with the code so the logged line names WHY.
  let cause = '';
  for (const origin of origins) {
    let one = null;
    try { one = await verify(origin, instanceId, { bearer: deps.bearer }); } catch { one = null; /* expected: verifyOriginIdentity never rejects */ }
    if (one && one.ok === true) { verdict = one; code = 'ok'; break; }
    code = _text(one && one.code, 120) || 'probe_failed';
    cause = _text(one && one.cause, 40);
  }
  // A manifest naming ANOTHER instance is `origin_foreign` — the prover's own code, carried out.
  if (!verdict) return _settle(deps, instanceId, at, { outcome: 'relay_failed', code, ...(cause ? { cause } : {}) });

  // The pin follows the KEY. A manifest with no pin, or a different SPKI, writes NOTHING.
  const manifest = _block(verdict.lanTls);
  const manifestSpki = manifest ? _text(manifest.spki, 64).toLowerCase() : '';
  if (manifestSpki && manifestSpki !== pinnedSpki) return _settle(deps, instanceId, at, { outcome: 'key_changed' });
  if (!manifestSpki) return _settle(deps, instanceId, at, { outcome: 'relay_failed', code: 'no_lan_tls' });
  const urls = _httpsUrls(manifest.urls);
  if (!urls.length) return _settle(deps, instanceId, at, { outcome: 'relay_failed', code: 'no_lan_tls' });
  const stored = _httpsUrls(pinnedBlock.urls);
  if (_sameSet(urls, stored)) return _settle(deps, instanceId, at, { outcome: 'unchanged' });

  // (`db/parts/14-record-sync.js`): `upsertMachineRow` overwrites `url` from the caller, so
  // the row's CURRENT url must be re-stated — this module never re-points `url`; the sweep's own
  // `urlMoved` write does that, after a pinned dial of the new address proves the key.
  const url = _text(target.url, 1000).replace(/\/+$/, '');
  const write = typeof deps.upsertMachineRow === 'function' ? deps.upsertMachineRow : null;
  if (!url || !write) return _settle(deps, instanceId, at, { outcome: 'relay_failed', code: url ? 'no_writer' : 'no_url' });

  // The new addresses first, then whatever the row already held ("urls = [...m.lanTls.urls,
  // ...row.urls without duplicates]") — the manifest's list is the truth about where the box lives;
  // the row's own dial list (`urls_json`) AND its stored pin block stay dialable, and the whole list
  // is bounded by the store's own cap. `stored` is only the comparison set above; both lists feed the
  // merge so no dial candidate the row already had is dropped.
  const merged = [...urls];
  for (const stale of [..._httpsUrls(target.urls), ...stored]) {
    if (!merged.includes(stale) && merged.length < URLS_MAX) merged.push(stale);
  }
  try {
    await write({
      instanceId,
      displayName: _text(target.displayName || target.display_name, 200),
      url,
      urls: merged,
      memdaUrl: _text(target.memdaUrl || target.memda_url, 1000).replace(/\/+$/, ''),
      enabled: Number(target.enabled ?? 1) ? 1 : 0,
      lanTls: { fingerprint: _text(manifest.fingerprint, 64).toLowerCase(), spki: pinnedSpki, urls },
    }, { peerSource: 'manifest' });
  } catch {
    // expected: a refused write never becomes an adoption — the next sweep may offer it again
    return _settle(deps, instanceId, at, { outcome: 'relay_failed', code: 'write_failed' });
  }
  return _settle(deps, instanceId, at, { outcome: 'adopted' });
}

/**
 * The probe sweep's own entry point, kept to ONE line in
 * lib/machine-registry/parts/01-probe-agent.js (that file is at its line cap). For a row whose direct
 * probe failed this sweep, run the re-learn above and — on an ADOPTION only — re-read the row and
 * re-probe it ONCE, so the sweep's existing `urlMoved` write re-points `url` after a pinned dial of
 * the new address proves the key. Returns the probe the sweep should use (the original on every other
 * outcome, including every refusal).
 *
 * @param {object} machine the row VIEW the sweep probed.
 * @param {object} probe   the failed direct probe.
 * @param {object} ctx     `{deps, fetchImpl, timeoutMs, headersFor, now, rows, view, probeRow, remember}`.
 */
async function relearnFailedRow(machine, probe, ctx = {}) {
  if (!machine || !machine.instanceId) return probe;
  const deps = ctx.deps || {};
  const id = _text(machine.instanceId, 160);
  const rows = () => (typeof ctx.rows === 'function' ? ctx.rows(deps) : []);
  const find = () => rows().find((row) => _text(row.instanceId || row.instance_id, 160) === id) || null;
  // The RAW row's url: the view overlays `url` with a live link's loopback egress, which is
  // meaningless to re-state (`upsertMachineRow` overwrites `url` from the caller).
  const raw = find();
  const result = await relearnLanAddressOverRelay({ ...machine, url: _text((raw || machine).url, 1000) }, {
    verifyOriginIdentity: typeof deps.verifyOriginIdentity === 'function'
      ? deps.verifyOriginIdentity
      : require('./machine-registry/state').verifyOriginIdentity,
    bearer: deps.bearer,
    now: ctx.now,
    log: deps.log,
    upsertMachineRow: (write, opts) => require('./machine-registry/state')
      .dispatchOwnerMutation(deps.db, 'upsertMachineRow', [write, opts], 'machine registry relay relearn'),
  });
  if (result.outcome !== 'adopted' || typeof ctx.probeRow !== 'function') return probe;
  const fresh = find();
  if (!fresh) return probe;
  const view = typeof ctx.view === 'function' ? ctx.view(fresh, deps) : fresh;
  const next = await ctx.probeRow(view, {
    fetchImpl: ctx.fetchImpl,
    timeoutMs: ctx.timeoutMs,
    peerHeaders: typeof ctx.headersFor === 'function' ? ctx.headersFor(id) : undefined,
  });
  return typeof ctx.remember === 'function' ? ctx.remember(id, next, _clock(ctx.now)) : next;
}

/**
 * This process's last re-learn verdict for one row, or `null` when it has reached
 * none. `{ at, outcome }` is exactly the shape `GET /api/machines` publishes; the code stays on the
 * logged line. In-memory by design — a hub restart forgets it and the next sweep re-learns.
 */
function relearnRecordFor(instanceId) {
  const record = _records.get(_text(instanceId, 160));
  return record ? { at: record.at, outcome: record.outcome } : null;
}

module.exports = {
  RELEARN_MIN_INTERVAL_MS,
  relearnLanAddressOverRelay,
  relearnFailedRow,
  relearnRecordFor,
  _resetForTests,
};
