'use strict';

// The member-key LAN re-pin proof, EXTRACTED from lib/machine-registry/parts/01-probe-agent.js so the
// probe sweep and the owner "Re-verify" route (`POST /api/machines/:id/lan-repin`) share
// ONE implementation, plus the in-memory "LAN key not proven" state the Machines card reads.
//
// WHY IT IS ITS OWN MODULE. 01-probe-agent.js sat exactly on the 1500-line cap
// (lint/file-size.config.json), so the sweep's re-pin block moved here verbatim; the probe keeps only
// the call site and the served-field read. This file may require `./peer-transport`, the dependency leaf
// `./link-quality-wiring` (low-connectivity budget) and node builtins, and nothing else — see the
// cycle note below.
//
// NO lib/peer-identity.js REQUIRE. `peer-identity` reaches the machine registry transitively
// (peer-identity -> lib/instance-identity-access.js -> db.js -> … -> lib/machine-registry.js ->
// 01-probe-agent.js), so requiring it back here would be a `lib/**` dependency-lint cycle
// (tools/dependency-lint.js reports it as a new cycle). The proof VERIFIER is therefore injected through
// `deps.verifyLanKeyProof` — the composition root binds it onto the registry's state bag exactly like
// `S.peerProbe` (lib/hub-bridge-peer.js:721-723). The DIALER is the real `./peer-transport` import;
// `deps.fetchLanKeyProof` overrides it for tests.

const crypto = require('node:crypto');
const { fetchLanKeyProof } = require('./peer-transport');

const DEFAULT_TIMEOUT_MS = 3000;
// Low-connectivity: the proof dial's
// deadline follows the box's measured RTO (3 RTO, ceiling 15 s); the constant above stays the floor.
const LAN_PROOF_BUDGET = Object.freeze({ rtts: 3, ceilingMs: 15_000 });
// At most one proof ATTEMPT per machine per 60 s — the sweep cadence. The owner action
// passes `force: true` to skip the throttle, but the attempt is still stamped so a sweep that follows
// does not immediately re-ask.
const LAN_REPIN_MIN_INTERVAL_MS = 60_000;
const LAN_PROOF_HEX64_RE = /^[0-9a-f]{64}$/;

// instance_id -> hub-clock ms of the last proof ATTEMPT (module state, like the probe's `_missStreak`:
// bookkeeping, it dies with the process and must never look like fact).
const _lanRepinAt = new Map();

// The "LAN key not proven" state the Machines card reads, keyed by instance id. In-memory
// module state — NEVER a DB column: the sweep writes it the moment a pinned dial meets a different LAN
// leaf, the API row projection and the owner Re-verify route read it, and it is cleared the moment the
// machine probes ok (its key is no longer in doubt).
const _lanKeyProbe = new Map(); // instance_id -> { lanKeyState, presentedSpki, lanKeyProof, url }

/** The hub's own string coercer (same contract as lib/machine-health-grace.js `_string`). */
function _str(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** The row's pinned peer key, '' when it pins none — then the signed lane is not its lane. */
function _peerKeyOf(machine = {}) {
  const peer = machine && typeof machine.peer === 'object' && machine.peer ? machine.peer : null;
  return peer ? _str(peer.memberKey, 200) : '';
}

/**
 * Re-pin `machine` from a member-key proof, or answer why not.
 *
 * @param {object} machine the registry row (its `peer.memberKey` is the trusted signer, and
 *        `lanTls.urls`/`displayName`/`memdaUrl`/`enabled` are re-stated on the write).
 * @param {{url:string, presentedSpki:string, persistedUrl:string, now:number, force?:boolean}} params
 *        `url` is the LAN origin that answered the dial; `presentedSpki` is the 64-hex SPKI the box
 *        served; `persistedUrl` is the RAW stored row url a pin-only write must re-state (never a
 *        loopback-egress overlay); `now` is the hub clock; `force` skips the 60 s throttle.
 * @param {{db:object, dispatchOwnerMutation:Function, noteRegistryChanged:Function,
 *        verifyLanKeyProof:Function, fetchLanKeyProof?:Function, lanKeyProofTimeoutMs?:number,
 *        isLanHost?:Function}} deps
 * @returns {Promise<'' | 'no_member_key' | 'repinned' | string>} the verdict — a refusal code is
 *          passed through unchanged (`lan_key_proof_*`).
 */
async function repinLanKeyByProof(machine, { url, presentedSpki, persistedUrl, now, force = false } = {}, deps = {}) {
  const instanceId = machine.instanceId;
  const memberKey = _peerKeyOf(machine);
  if (!memberKey) return 'no_member_key';
  const dialUrl = _str(url, 1000);
  const spki = _str(presentedSpki, 64).toLowerCase();
  const storedUrl = _str(persistedUrl, 1000);
  if (!dialUrl || !storedUrl || !LAN_PROOF_HEX64_RE.test(spki)) return '';
  const clock = Number(now) || Date.now();
  if (!force) {
    const last = Number(_lanRepinAt.get(instanceId)) || 0;
    if (last && clock - last < LAN_REPIN_MIN_INTERVAL_MS) return ''; // One proof attempt per minute
  }
  const fetchProof = typeof deps.fetchLanKeyProof === 'function' ? deps.fetchLanKeyProof : fetchLanKeyProof;
  const verifyProof = deps.verifyLanKeyProof;
  if (typeof verifyProof !== 'function') return ''; // no verifier bound at a composition root => claim nothing
  _lanRepinAt.set(instanceId, clock); // stamped on the ATTEMPT, so a failing proof cannot be retried per tick
  let nonce;
  try { nonce = crypto.randomBytes(32).toString('base64url'); } catch { return ''; }
  let res;
  try {
    res = await fetchProof(dialUrl, {
      instanceId,
      nonce,
      isLanHost: deps.isLanHost || null,
      timeoutMs: Number(deps.lanKeyProofTimeoutMs) || require('./link-quality-wiring').linkBudgetMs(instanceId, DEFAULT_TIMEOUT_MS, LAN_PROOF_BUDGET),
    });
  } catch { return 'lan_key_proof_failed'; }
  if (!res || res.status !== 200 || _str(res.presentedSpki, 64).toLowerCase() !== spki) return 'lan_key_proof_mismatch';
  let verdict = null;
  try { verdict = verifyProof(res.body, { memberKey, instanceId, nonce, spki }); } catch { verdict = null; }
  if (!verdict || verdict.ok !== true) return _str(verdict && verdict.code, 120) || 'lan_key_proof_invalid';
  const urls = machine.lanTls && Array.isArray(machine.lanTls.urls) ? machine.lanTls.urls : [];
  await deps.dispatchOwnerMutation(deps.db, 'upsertMachineRow', [{
    instanceId,
    displayName: machine.displayName,
    url: storedUrl,
    memdaUrl: machine.memdaUrl,
    enabled: machine.enabled ? 1 : 0,
    // the row's legacy fingerprint pin is left AS IT WAS: a present SPKI pin is the whole rule.
    lanTls: { fingerprint: _str(machine.lanTls && machine.lanTls.fingerprint, 64), spki, urls },
  }], 'machine registry lan key repin');
  // Low-connectivity: the pin CHANGED, so every keep-alive socket proved under the old
  // pin is dropped now (the next dial keys a new agent by the new pin anyway — this closes the old ones).
  try {
    const dropPinnedAgents = typeof deps.dropPinnedAgents === 'function' ? deps.dropPinnedAgents : require('./peer-transport').dropPinnedAgents;
    for (const pinnedUrl of urls) dropPinnedAgents(pinnedUrl);
  } catch {
    /* expected: a pool that cannot be dropped closes on its own 60 s idle timer — the repin already stands */
  }
  if (typeof deps.noteRegistryChanged === 'function') deps.noteRegistryChanged();
  return 'repinned';
}

/**
 * Record that this machine's pinned dial met a DIFFERENT LAN leaf — the "changed" state, carrying
 * the presented SPKI and the LAN url that answered so the owner Re-verify action can re-run.
 *
 * The verdict fields are STICKY per presented leaf. A throttle suppresses the proof dial for 60 s,
 * while the sweep ticks every ~15 s, so a refused proof (`'unproven'` + its code) is written by sweep N
 * and then re-observed by sweeps N+1..N+3 that attempt no proof at all. Overwriting the entry with a
 * bare `'changed'` each tick would silently drop the identity alarm the card is showing. A DIFFERENT
 * presented SPKI is a NEW key — the stored verdict no longer names it — so that (and the no-entry case)
 * resets to `'changed'`. `url` always follows the latest dial.
 */
function noteLanKeyChanged(instanceId, { presentedSpki, url } = {}) {
  const id = _str(instanceId, 160);
  if (!id) return;
  const spki = _str(presentedSpki, 64).toLowerCase();
  const previous = _lanKeyProbe.get(id);
  const sameKey = !!previous && previous.presentedSpki === spki;
  _lanKeyProbe.set(id, {
    lanKeyState: sameKey ? previous.lanKeyState : 'changed',
    presentedSpki: spki,
    lanKeyProof: sameKey ? previous.lanKeyProof : '',
    url: _str(url, 1000),
  });
}

/**
 * Record the LAST proof verdict for this machine. `'repinned'` is the proven-new state; anything
 * else (`'no_member_key'` or a refusal code) is `'unproven'` — never auto-trusted.
 */
function noteLanKeyProof(instanceId, verdict) {
  const id = _str(instanceId, 160);
  if (!id) return;
  const entry = _lanKeyProbe.get(id) || { lanKeyState: 'changed', presentedSpki: '', lanKeyProof: '', url: '' };
  const code = _str(verdict, 120);
  entry.lanKeyState = code === 'repinned' ? 'repinned' : 'unproven';
  entry.lanKeyProof = code;
  _lanKeyProbe.set(id, entry);
}

/** The machine answered — its LAN key is no longer in doubt; forget the alarm. */
function clearLanKeyProbe(instanceId) {
  const id = _str(instanceId, 160);
  if (id) _lanKeyProbe.delete(id);
}

/** The served row's three key fields for `instanceId` (all '' while the key is not in doubt). */
function lanKeyProbeRowFields(instanceId) {
  const entry = _lanKeyProbe.get(_str(instanceId, 160));
  return {
    lanKeyState: entry ? entry.lanKeyState : '',
    presentedSpki: entry ? entry.presentedSpki : '',
    lanKeyProof: entry ? entry.lanKeyProof : '',
  };
}

/** The full in-memory state (it also carries the dial `url`) — the owner Re-verify route reads it. */
function lanKeyProbeStateFor(instanceId) {
  return _lanKeyProbe.get(_str(instanceId, 160)) || null;
}

/** Test seam: the proof-attempt stamps and the not-proven state are both module state. */
function _resetLanRepinForTests() {
  _lanRepinAt.clear();
  _lanKeyProbe.clear();
}

exports.repinLanKeyByProof = repinLanKeyByProof;
exports.noteLanKeyChanged = noteLanKeyChanged;
exports.noteLanKeyProof = noteLanKeyProof;
exports.clearLanKeyProbe = clearLanKeyProbe;
exports.lanKeyProbeRowFields = lanKeyProbeRowFields;
exports.lanKeyProbeStateFor = lanKeyProbeStateFor;
exports._resetLanRepinForTests = _resetLanRepinForTests;
exports.LAN_REPIN_MIN_INTERVAL_MS = LAN_REPIN_MIN_INTERVAL_MS;
