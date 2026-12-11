'use strict';

// F11 (migration side): the switch must never FINISH with the pool split.
//
// A pool member that re-minted its CTM instance id during the move (a data-dir change moves the host
// fingerprint) keeps its Ed25519 member key but gets a new id, so every signed peer call to it is
// refused `401 peer_sig_unknown_key` and the hub's pinned row answers `machine_identity_mismatch` for
// ever. The successor re-key (packages/ctm/lib/machine-successor.js, lane pool-rekey) removes that
// split, but only when the target checkout carries the module AND the peers can reach the new box.
// This step is the migration side of that contract:
//
//   1. PREFLIGHT refuses `successor_module_missing` when the target checkout has no successor module
//      (or one without the required exports) -- a predictable refusal, so a dry run lists it. The
//      module is read as TEXT (never `require`d): the installer is published ALONE (AC-CLI3) and the
//      target tree may have no node_modules at preflight. The detected capability set is recorded in
//      `result.pool.capabilities`.
//   2. PREFLIGHT records the pre-switch CTM instance id; the VERIFY step reads the post-switch id the
//      same way and records `result.pool.identity = { fromId, toId, changed }`. A change with the
//      `own-rekey-v1` capability is expected to be re-keyed by the new CTM (marked
//      `pending_pool_rekey`); a change withOUT it FAILS loudly (`identity_changed_without_rekey`).
//   3. VERIFY probes every OTHER pool member through the NEW local CTM and reports
//      `result.pool.peers`. A peer that did not re-key this box (`peer_not_rekeyed`) makes the switch
//      exit non-zero with refusal-class `pool_split` -- but the box is NOT rolled back: it is healthy,
//      and only a peer rebuild plus a re-probe heals the split.
//
// Every needed export lives here, not in switch.js, because the driver is at the installer's
// 1,500-line cap (see env-step.js for the same split). This module requires env-step LAZILY only: the
// installer's pool reader (`poolMembers`/`poolDataDir`) is a leaf of env-step, which requires this
// module at load, so a top-level require back would be a cycle.

const nodePath = require('node:path');
const nodeHttp = require('node:http');

// The CTM identity file (lib/migrate/identity-carry.js:79, the F1 reader's own name). Spelled here
// because the reader below is the ONE formula (`instanceIdOfFile`), never a new one.
const CTM_IDENTITY_FILE_NAME = 'instance-id.json';

// A CTM checkout's layout (lib/service-unit.js:86-95): the successor re-key module sits at
// `lib/machine-successor.js`. Both supported tree shapes spell the candidate path the same.
const SUCCESSOR_MODULE_CANDIDATES = Object.freeze([
  nodePath.join('packages', 'ctm', 'lib', 'machine-successor.js'),
  nodePath.join('packages', 'ctm', 'lib', 'machine-successor.js'),
]);

// The exports preflight needs to see in the target module. `successorVerdict` is the pure verdict;
// `rekeyMachineRow` is the one writer that actually moves the row (packages/ctm/lib/machine-successor.js
// :457). Both are required, per the F11 boundary.
const REQUIRED_EXPORTS = Object.freeze(['successorVerdict', 'rekeyMachineRow']);

// The capability the new CTM must advertise to re-key its OWN identity after the switch (proposed name
// in the F11 boundary; pool-rekey owns the constant). Read textually, so an absent `CAPABILITIES` reads
// as "cannot re-key" and takes the loud-failure path.
const REKEY_CAPABILITY = 'own-rekey-v1';
const REKEY_OP = 'rekeyOwnIdentity';

// The smallest read-only op the hub-bridge call path exposes: `machine.state` is `tier: 'read'` with NO
// arguments (packages/ctm/lib/hub-bridge-state-op.js:163-166 `_assertNoArgs`), it rides
// `POST /api/hub-bridge/call` (packages/ctm/lib/api/hub-bridge.js:11, `handleCall` at :495) with the
// target machine at the body TOP-LEVEL (:506-508), and a shard target is dialed over the SIGNED peer
// lane (packages/ctm/lib/hub-bridge-box.js:1119 `shardPeerFirst`, `SHARD_PEER_OPS` in
// lib/hub-bridge-box-peer.js:35). The peer verifies this box's signature and answers
// `401 peer_sig_unknown_key` when it does not know the id (packages/ctm/lib/api/hub-bridge-peer.js:698-710)
// and `machine_identity_mismatch` when the pinned row is stale (lib/member-peer-probe.js:52).
const PEER_PROBE_OP = 'machine.state';

// The peer replies that mean "this box's id is not in the peer's roster / its pinned row is stale".
const NOT_REKEYED_CODES = Object.freeze(['peer_sig_unknown_key', 'machine_identity_mismatch']);

function isFile(fsImpl, file) {
  try {
    return fsImpl.statSync(file).isFile();
  } catch {
    return false; // expected: an absent module is the refusal this step exists for
  }
}

/** The target checkout's `machine-successor.js`, or null when neither tree shape has one. */
function successorModuleFile(checkout, fsImpl) {
  for (const rel of SUCCESSOR_MODULE_CANDIDATES) {
    const file = nodePath.join(checkout, rel);
    if (isFile(fsImpl, file)) return file;
  }
  return null;
}

/**
 * The identifier NAMES in the LAST `module.exports = { ... }` object literal of `text`, or null when
 * there is none. Top-level comma-split, so a nested object or call in an entry is not walked; each entry
 * contributes its key (or its shorthand identifier). This is deliberately lenient (a name present as a
 * key OR as a value identifier counts) so a slightly different but working export shape is not refused.
 */
function exportsNamesOf(text) {
  const at = String(text).lastIndexOf('module.exports');
  if (at < 0) return null;
  const braceStart = String(text).indexOf('{', at);
  if (braceStart < 0) return null;
  let depth = 0;
  let end = -1;
  for (let i = braceStart; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return null;
  const names = new Set();
  for (const entry of text.slice(braceStart + 1, end).split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const match = /^(?:['"]?([A-Za-z_$][\w$]*)['"]?)(?:\s*:|\s*$)/.exec(trimmed);
    if (match) names.add(match[1]);
  }
  return names;
}

/** The string literals of a top-level `CAPABILITIES = [...]` (optionally through `Object.freeze`). */
function capabilitiesOf(text) {
  const match = /CAPABILITIES\s*=\s*(?:Object\.freeze\(\s*)?\[([\s\S]*?)\]/.exec(String(text));
  if (!match) return null;
  return [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

/**
 * Read the target checkout's successor module as TEXT and report what it proves. Never throws and never
 * `require`s the target: { ok, file, missing, capabilities, reason }. `file` is the path the message
 * names (the tools-tree shape when neither exists, so the remedy is concrete).
 */
function successorCheck(ctx) {
  const checkout = ctx.checkout;
  const fsImpl = ctx.fs;
  const file = successorModuleFile(checkout, fsImpl);
  if (!file) {
    return { ok: false, file: nodePath.join(checkout, SUCCESSOR_MODULE_CANDIDATES[0]), missing: [...REQUIRED_EXPORTS], capabilities: null, reason: 'missing_file' };
  }
  let text;
  try {
    text = String(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, file, missing: [...REQUIRED_EXPORTS], capabilities: null, reason: 'unreadable' };
  }
  const names = exportsNamesOf(text) || new Set();
  const missing = REQUIRED_EXPORTS.filter((name) => !names.has(name));
  return { ok: missing.length === 0, file, missing, capabilities: capabilitiesOf(text), reason: missing.length ? 'missing_export' : null };
}

/** The instance id in `<dataDir>/instance-id.json`, through the F1 reader's ONE formula. */
function readInstanceId(ctx, dataDir) {
  let reader;
  try {
    ({ instanceIdOfFile: reader } = require('../migrate/identity-carry'));
  } catch {
    return null; // expected: an unreadable identity module reads as "no id", never a throw
  }
  return reader(nodePath.join(dataDir, CTM_IDENTITY_FILE_NAME), ctx.fs);
}

/** The pre-switch CTM instance id: the legacy home's identity file (`<ctx.from>/data`). */
function legacyInstanceId(ctx) {
  return readInstanceId(ctx, nodePath.join(ctx.from, 'data'));
}

/** The post-switch CTM instance id: this run's home data dir (`<home>/<current home dir>/data`). */
function newInstanceId(ctx) {
  const { poolDataDir } = require('./env-step');
  return readInstanceId(ctx, poolDataDir(ctx));
}

function postJson(port, pathName, payload, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    let req;
    try {
      req = nodeHttp.request(
        { host: '127.0.0.1', port, path: pathName, method: 'POST', headers: { 'content-type': 'application/json' }, timeout: timeoutMs },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => {
            let parsed = null;
            try { parsed = JSON.parse(body); } catch { parsed = null; /* expected: a non-JSON reply is "no answer" */ }
            done({ status: res.statusCode, body: parsed });
          });
        },
      );
    } catch {
      return done({ status: 0, body: null });
    }
    req.on('timeout', () => { req.destroy(); done({ status: 0, body: null }); });
    req.on('error', () => done({ status: 0, body: null }));
    req.end(JSON.stringify(payload));
  });
}

/**
 * The production peer probe: POST the local CTM's hub-bridge `call` lane with the peer as the target.
 * The local CTM dials the peer over the SIGNED lane, so the peer's own signature check of this box is
 * what answers. Returns { ok, status, code } -- never throws. `callerSessionId` is a diagnostic label
 * only (hub-bridge.js:531); the box lane is loopback, so no grant is needed for a read op.
 */
async function defaultPeerProbe(ctx, id) {
  const res = await postJson(ctx.port, '/api/hub-bridge/call', {
    callerSessionId: 'cutover-switch', op: PEER_PROBE_OP, args: {}, machine: id, deadlineMs: 8000,
  });
  if (!res.status) return { ok: false, status: 0, code: 'peer_unreachable' };
  if (res.status === 200 && res.body && res.body.ok === true) return { ok: true, status: 200, code: null };
  const error = res.body && res.body.error;
  return { ok: false, status: res.status, code: (error && error.code) || `http_${res.status}` };
}

/** Classify one probe reply into the three report states. An unclassifiable reply is "unreachable"
 *  (reported, non-fatal), never a silent pass. */
function classifyPeer(res) {
  if (!res) return 'peer_unreachable';
  if (res.ok === true) return 'ok';
  const status = Number(res.status) || 0;
  const code = String(res.code || '');
  if (NOT_REKEYED_CODES.includes(code) || status === 401 || status === 403) return 'peer_not_rekeyed';
  return 'peer_unreachable';
}

async function probeOne(ctx, id) {
  const probe = typeof ctx.peerProbe === 'function' ? ctx.peerProbe : defaultPeerProbe;
  try {
    return await probe(ctx, id);
  } catch (error) {
    return { ok: false, status: 0, code: 'peer_unreachable', message: String((error && error.message) || error) };
  }
}

/** Probe every pool member except this box (by both the pre- and post-switch id), in roster order. */
async function probePeers(ctx, { toId, fromId }) {
  const { poolDataDir, poolMembers } = require('./env-step');
  const members = poolMembers(poolDataDir(ctx), ctx.fs) || [];
  const self = new Set([toId, fromId].filter(Boolean));
  const peers = [];
  for (const id of members) {
    if (self.has(id)) continue;
    const res = await probeOne(ctx, id);
    peers.push({ id, status: classifyPeer(res), code: (res && res.code) || null });
  }
  return peers;
}

/**
 * The verify step's pool half. Records `result.pool.identity`, `result.pool.rekey` and
 * `result.pool.peers`, and returns { failed, exitCode, postcondition, suffix }:
 *   * identity changed + `own-rekey-v1`  -> not failed, `pending_pool_rekey` for the operator;
 *   * identity changed without the cap   -> failed, exit 1, `identity_changed_without_rekey`;
 *   * any peer `peer_not_rekeyed`        -> failed, exit 4 (INTEGRITY_EXIT_CODE: fix forward, no
 *                                            rollback line -- the box itself is healthy), `pool_split`.
 * Never writes to the target database or home; reads only.
 */
async function verifyPool(ctx) {
  const pool = ctx.result.pool || (ctx.result.pool = {});
  const toId = newInstanceId(ctx);
  const fromId = (pool.identity && pool.identity.fromId) || null;
  const changed = Boolean(fromId && toId && fromId !== toId);
  pool.identity = { fromId, toId, changed };
  const caps = Array.isArray(pool.capabilities) ? pool.capabilities : null;
  let suffix = '';
  if (changed) {
    if (caps && caps.includes(REKEY_CAPABILITY)) {
      pool.rekey = { op: REKEY_OP, status: 'pending_pool_rekey' };
      ctx.note(`the CTM instance id changed (${fromId} -> ${toId}); the new CTM is expected to run ${REKEY_OP} (capability ${REKEY_CAPABILITY}) -- recorded as pending_pool_rekey`);
      suffix = '; pending_pool_rekey';
    } else {
      pool.rekey = { op: null, status: 'identity_changed_without_rekey' };
      ctx.note(`INTEGRITY: the CTM instance id changed (${fromId} -> ${toId}) but the target checkout does not advertise ${REKEY_CAPABILITY}; no peer can re-key this box`);
      // refusal-class: runtime the pre/post instance ids are only both known once the new CTM booted
      ctx.result.refusals.push(`identity_changed_without_rekey: the CTM instance id changed from ${fromId} to ${toId}, and the target checkout does not advertise ${REKEY_CAPABILITY}; a peer can never re-key this box -- repair the target build and re-run`);
      return { failed: true, exitCode: 1, postcondition: 'identity_changed_without_rekey' };
    }
  }
  const peers = await probePeers(ctx, { toId, fromId });
  pool.peers = peers;
  const split = peers.filter((peer) => peer.status === 'peer_not_rekeyed');
  pool.split = split.length > 0;
  if (split.length) {
    const ids = split.map((peer) => peer.id).join(', ');
    ctx.note(`POOL SPLIT: ${ids} did not re-key this box; the box stays switched (its own services are healthy)`);
    // refusal-class: runtime pool_split
    ctx.result.refusals.push(`pool_split: ${ids} did not re-key this box; the peer must run a build that carries the successor re-key, reach this box over its pinned LAN TLS, and re-probe; or the operator applies the re-key on that peer`);
    return { failed: true, exitCode: 4, postcondition: `pool_split: ${ids}` };
  }
  if (peers.length) suffix = `${suffix}; pool: ${peers.length} peer(s) probed`;
  return { failed: false, exitCode: 0, postcondition: null, suffix };
}

module.exports = {
  CTM_IDENTITY_FILE_NAME, SUCCESSOR_MODULE_CANDIDATES, REQUIRED_EXPORTS, REKEY_CAPABILITY, REKEY_OP, PEER_PROBE_OP,
  successorModuleFile, exportsNamesOf, capabilitiesOf, successorCheck,
  readInstanceId, legacyInstanceId, newInstanceId, classifyPeer, defaultPeerProbe, probePeers, verifyPool,
};
