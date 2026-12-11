'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function _token(value, fallback = '') {
  const raw = String(value || '').trim();
  const token = raw.replace(/[^a-zA-Z0-9_.:-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
  return (token || fallback).slice(0, 160);
}

function computeHostFingerprint({ hostname, port, dbPath } = {}) {
  return crypto.createHash('sha256')
    .update(`${hostname || process.env.HOSTNAME || os.hostname()}:${port || ''}:${dbPath || ''}`)
    .digest('hex')
    .slice(0, 24);
}

// The host's OS machine id, hashed. macOS reads IOPlatformUUID from ioreg (~21 ms, measured; the
// caller memoizes it per process); Linux reads /etc/machine-id, then /var/lib/dbus/machine-id.
// Any other platform, an empty read, or any failure ⇒ '' so the caller falls back to the
// fingerprint verdict — today's behavior, never worse. The RAW id never leaves this function
// (machine-id(5) calls it confidential, and equality is all any caller needs); `readFile` /
// `execFile` are injectable so both readers are unit-tested with no real OS call.
function readOsMachineIdHash({
  platform = process.platform,
  readFile = fs.readFileSync,
  execFile = require('child_process').execFileSync,
} = {}) {
  let raw = '';
  try {
    if (platform === 'darwin') {
      const output = execFile('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 2000 });
      raw = (String(output || '').match(/"IOPlatformUUID" = "([0-9A-Fa-f-]+)"/) || [])[1] || '';
    } else if (platform === 'linux') {
      for (const machineIdPath of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          raw = String(readFile(machineIdPath, 'utf8')).split('\n').map(line => line.trim()).find(Boolean) || '';
        } catch { /* expected: this candidate path is absent on this distro — try the next one */ }
        if (raw) break;
      }
    }
  } catch { /* expected: the platform reader is unavailable (missing binary, timeout, unreadable file) ⇒ no machine id ⇒ fingerprint fallback */ }
  const clean = String(raw || '').trim();
  if (!clean) return '';
  return crypto.createHash('sha256').update(`ctm-machine-id:${clean}`).digest('hex').slice(0, 24);
}

// Host-rename recognition (macOS's os.hostname() can move from
// `<name>.local` to the DHCP name `Mac.lan`, and both identity owners could mint a clone). The
// fingerprint hashes hostname:port:path, so by itself a rename is indistinguishable from a copy.
// Two hostname-FREE facts tell them apart, and BOTH must match a stored value:
//   * the hashed OS machine id (readOsMachineIdHash) — same hardware, so not a DB copied to
//     another machine;
//   * the host LOCATOR below — the fingerprint's own inputs minus the hostname — so not a copy
//     into another data dir / port on the SAME machine (a dev instance cloned from the primary,
//     a migrator rehearsal sandbox, `cp -r` of a data dir: all must still be caught).
// Only when both agree is a fingerprint change a pure hostname change, i.e. a rename.
function computeHostLocator({ port, dbPath } = {}) {
  return crypto.createHash('sha256')
    .update(`host-locator:${port || ''}:${dbPath || ''}`)
    .digest('hex')
    .slice(0, 24);
}

function defaultInstanceId({ hostname, port } = {}) {
  const host = _token(hostname || process.env.HOSTNAME || os.hostname() || 'unknown-host', 'unknown-host');
  const cleanPort = _token(String(port || process.env.CTM_PORT || '3456'), '3456');
  return _token('', `ctm-${host}-${cleanPort}`);
}

function mintInstanceId({ hostname, port, priorInstanceId, fallbackInstanceId } = {}) {
  const fallback = _token(fallbackInstanceId || '', '');
  const base = fallback || defaultInstanceId({ hostname, port });
  if (base && base !== priorInstanceId) return base;
  const suffix = crypto.randomBytes(3).toString('hex');
  return _token('', `${base || defaultInstanceId({ hostname, port })}-${suffix}`);
}

// `fileName`: the identity owner names its
// own file. CTM keeps `instance-id.json` (the default, so every existing caller is
// byte-identical); the Memda brain passes `memda-brain-identity.json` so the two
// writers stop clobbering one another in a shared data dir.
function identityFilePath(dataDir, fileName = 'instance-id.json') {
  return path.join(dataDir, fileName || 'instance-id.json');
}

// Append-only lineage of ids this identity file has carried before (newest last, de-duplicated,
// capped at PRIOR_INSTANCE_IDS_CAP). Absent/garbled on disk reads as [], so a file written before
// the field existed behaves exactly as it always did.
const PRIOR_INSTANCE_IDS_CAP = 16;
function normalizePriorInstanceIds(list, { append = [], exclude = '' } = {}) {
  const out = [];
  for (const raw of [...(Array.isArray(list) ? list : []), ...(Array.isArray(append) ? append : [append])]) {
    const id = _token(raw, '');
    if (!id || id === exclude) continue;
    const at = out.indexOf(id);
    if (at !== -1) out.splice(at, 1); // re-seen id moves to the newest end
    out.push(id);
  }
  return out.slice(-PRIOR_INSTANCE_IDS_CAP);
}

function readIdentityFile(dataDir, fileName = 'instance-id.json') {
  try {
    const filePath = identityFilePath(dataDir, fileName);
    // ctm-disable ctm/no-main-sync ledger:MT-HOST-IDENTITY-BOOT-FILE
    if (!fs.existsSync(filePath)) return null;
    // ctm-disable ctm/no-main-sync ledger:MT-HOST-IDENTITY-BOOT-FILE
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const instanceId = _token(parsed.instanceId || parsed.instance_id || '', '');
    if (!instanceId) return null;
    return {
      instanceId,
      createdAt: String(parsed.createdAt || parsed.created_at || '').trim(),
      hostFingerprint: String(parsed.hostFingerprint || parsed.host_fingerprint || '').trim(),
      source: String(parsed.source || 'file').trim() || 'file',
      // Hashed values only (readOsMachineIdHash / computeHostLocator); '' on a file written
      // before the rename check existed — such a file falls back to the fingerprint verdict.
      machineId: String(parsed.machineId || '').trim(),
      hostLocator: String(parsed.hostLocator || '').trim(),
      priorInstanceIds: normalizePriorInstanceIds(parsed.priorInstanceIds, { exclude: instanceId }),
    };
  } catch {
    return null;
  }
}

function writeIdentityFile(dataDir, identity, fileName = 'instance-id.json') {
  // ctm-disable ctm/no-main-sync ledger:MT-HOST-IDENTITY-BOOT-FILE
  fs.mkdirSync(dataDir, { recursive: true });
  const filePath = identityFilePath(dataDir, fileName);
  const body = {
    instanceId: identity.instanceId,
    createdAt: identity.createdAt,
    hostFingerprint: identity.hostFingerprint,
    source: identity.source || 'generated',
  };
  // Written only when known, so a caller that never passes them keeps its byte-identical file.
  if (identity.machineId) body.machineId = String(identity.machineId);
  if (identity.hostLocator) body.hostLocator = String(identity.hostLocator);
  const priors = normalizePriorInstanceIds(identity.priorInstanceIds, { exclude: identity.instanceId });
  if (priors.length) body.priorInstanceIds = priors;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  // ctm-disable ctm/no-main-sync ledger:MT-HOST-IDENTITY-BOOT-FILE
  fs.writeFileSync(tmpPath, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
  // ctm-disable ctm/no-main-sync ledger:MT-HOST-IDENTITY-BOOT-FILE
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

function ensureHostIdentity({
  dataDir,
  fileName = 'instance-id.json',
  dbIdentityRow,
  liveHostFingerprint,
  compatibleHostFingerprints,
  hostname,
  port,
  fallbackInstanceId,
  // Host-rename facts (see computeHostLocator). `stored*` default to the DB row's own
  // `machine_id` / `host_locator`; the identity FILE's `machineId` / `hostLocator` are stored
  // values too. Any of them empty ⇒ the fingerprint verdict decides, exactly as before.
  liveMachineId = '',
  storedMachineId,
  liveHostLocator = '',
  storedHostLocator,
} = {}) {
  if (!dataDir) throw new Error('dataDir is required for host identity');
  const now = new Date().toISOString();
  const file = readIdentityFile(dataDir, fileName);
  const dbInstanceId = _token(dbIdentityRow && dbIdentityRow.instance_id, '');
  const dbFingerprint = String((dbIdentityRow && dbIdentityRow.host_fingerprint) || '').trim();
  const liveFingerprint = String(liveHostFingerprint || '').trim();
  const compatibleFingerprints = new Set(
    Array.isArray(compatibleHostFingerprints)
      ? compatibleHostFingerprints.map(value => String(value || '').trim()).filter(Boolean)
      : [],
  );
  const fingerprintMatchesHost = (value) => (
    !value || !liveFingerprint || value === liveFingerprint || compatibleFingerprints.has(value)
  );

  const mismatchReason = (() => {
    if (dbInstanceId && !file && !fingerprintMatchesHost(dbFingerprint)) return 'identity_file_missing';
    if (dbInstanceId && !fingerprintMatchesHost(dbFingerprint)) return 'host_fingerprint_changed';
    if (file && !fingerprintMatchesHost(file.hostFingerprint)) return 'identity_file_fingerprint_changed';
    if (file && dbInstanceId && file.instanceId !== dbInstanceId) return 'identity_file_db_mismatch';
    return '';
  })();

  const liveMachine = String(liveMachineId || '').trim();
  const liveLocator = String(liveHostLocator || '').trim();
  const renameFacts = {};
  if (liveMachine) renameFacts.machineId = liveMachine;
  if (liveLocator) renameFacts.hostLocator = liveLocator;

  if (_isHostRename({
    mismatchReason,
    file,
    dbInstanceId,
    liveMachine,
    storedMachines: [storedMachineId ?? dbIdentityRow?.machine_id, file?.machineId],
    liveLocator,
    storedLocators: [storedHostLocator ?? dbIdentityRow?.host_locator, file?.hostLocator],
  })) {
    // Same machine, same port, same data path — only the hostname moved. Keep the instance id
    // (the DB row's, else the file's), restamp the file with the live fingerprint, no lineage.
    const identity = {
      instanceId: dbInstanceId || file.instanceId,
      createdAt: file?.createdAt || String((dbIdentityRow && dbIdentityRow.created_at) || '').trim() || now,
      hostFingerprint: liveFingerprint,
      source: (dbInstanceId ? String((dbIdentityRow && dbIdentityRow.source) || '').trim() : '') || file?.source || 'file',
      priorInstanceIds: file?.priorInstanceIds,
      ...renameFacts,
    };
    const filePath = writeIdentityFile(dataDir, identity, fileName);
    return {
      identity,
      filePath,
      cloneDetected: false,
      priorInstanceId: '',
      priorHostFingerprint: dbFingerprint || file?.hostFingerprint || '',
      reason: 'host_renamed',
      renamedFrom: mismatchReason,
      lineage: null,
    };
  }

  if (mismatchReason) {
    const priorInstanceId = dbInstanceId || file?.instanceId || '';
    // The caller's own fallback is FORWARDED here (gate-6 item 1). Dropping it made every
    // mismatch re-mint in `defaultInstanceId`'s CTM id space (`ctm-<host>-<CTM_PORT>`), whatever
    // the caller was: the brain (`packages/agent/lib/brain-host-identity.js brainDefaultInstanceId`,
    // `memda-<host>-<6hex>`) got a CTM-shaped id, and every later reader that keys on the brain's
    // own id space saw a foreign install. Each caller therefore keeps its own id space:
    //   * the brain passes `memda-<host>-<6hex>` -> a re-mint stays `memda-…`;
    //   * CTM passes its own `ctm-<host>-<port>` (db/parts/01-sync-outbox.js
    //     `_defaultHostedInstanceId`), which is exactly the value this branch used to compute, so
    //     CTM's own mint is byte-identical.
    // `mintInstanceId` still guarantees a re-mint differs from the id it replaces: when the
    // fallback IS the prior id it appends a fresh 6-hex suffix, so clone detection is never undone.
    const instanceId = mintInstanceId({ hostname, port, priorInstanceId, fallbackInstanceId });
    // The replaced id joins this machine's recorded lineage ONLY when every stored machine fact equals the live
    // one and at least one is known (same physical host). A copy on another host, or a file that cannot prove
    // its host, records no prior: GitHub account state bound to the old id is then NOT inherited (fail closed).
    const storedMachineFacts = [storedMachineId ?? dbIdentityRow?.machine_id, file?.machineId].map((v) => String(v || '').trim()).filter(Boolean);
    const sameHost = Boolean(liveMachine) && storedMachineFacts.length > 0 && storedMachineFacts.every((m) => m === liveMachine);
    const identity = {
      instanceId,
      createdAt: now,
      hostFingerprint: liveFingerprint,
      source: 'clone_detected',
      priorInstanceIds: normalizePriorInstanceIds(file?.priorInstanceIds, { append: sameHost ? [priorInstanceId] : [], exclude: instanceId }),
      ...renameFacts,
    };
    const filePath = writeIdentityFile(dataDir, identity, fileName);
    return {
      identity,
      filePath,
      cloneDetected: true,
      priorInstanceId,
      reason: mismatchReason,
      lineage: priorInstanceId ? {
        priorInstanceId,
        newInstanceId: instanceId,
        reason: 'clone_detected',
        detectedAt: now,
      } : null,
    };
  }

  if (file) {
    const identity = {
      instanceId: file.instanceId,
      createdAt: file.createdAt || now,
      hostFingerprint: liveFingerprint || file.hostFingerprint,
      source: file.source || 'file',
      machineId: liveMachine || file.machineId,
      hostLocator: liveLocator || file.hostLocator,
      priorInstanceIds: file.priorInstanceIds,
    };
    // Also restamp a file that lacks (or carries a stale) rename fact, so the NEXT hostname
    // change on this host is recognized as a rename instead of a clone.
    if (identity.hostFingerprint !== file.hostFingerprint
      || identity.machineId !== file.machineId
      || identity.hostLocator !== file.hostLocator) writeIdentityFile(dataDir, identity, fileName);
    return {
      identity,
      filePath: identityFilePath(dataDir, fileName),
      cloneDetected: false,
      priorInstanceId: '',
      reason: 'file',
      lineage: null,
    };
  }

  const instanceId = dbInstanceId || mintInstanceId({ hostname, port, fallbackInstanceId });
  const identity = {
    instanceId,
    createdAt: String((dbIdentityRow && dbIdentityRow.created_at) || '').trim() || now,
    hostFingerprint: liveFingerprint || dbFingerprint,
    source: dbIdentityRow ? 'db_bootstrap' : (fallbackInstanceId ? 'env' : 'generated'),
    ...renameFacts,
  };
  const filePath = writeIdentityFile(dataDir, identity, fileName);
  return {
    identity,
    filePath,
    cloneDetected: false,
    priorInstanceId: '',
    reason: dbIdentityRow ? 'db_bootstrap' : 'created',
    lineage: null,
  };
}

// The fingerprint mismatches a rename can explain. `identity_file_db_mismatch` (file id ≠ row id)
// is never one: two stored ids disagree, which no hostname change produces.
const RENAMEABLE_MISMATCHES = new Set(['host_fingerprint_changed', 'identity_file_fingerprint_changed', 'identity_file_missing']);

// A stored fact "agrees" when the live value is known, at least one stored copy is known, and
// EVERY known stored copy equals it. Unknown on either side ⇒ false ⇒ today's clone verdict.
function _factAgrees(live, storedValues) {
  if (!live) return false;
  const known = storedValues.map(value => String(value || '').trim()).filter(Boolean);
  return known.length > 0 && known.every(value => value === live);
}

function _isHostRename({ mismatchReason, file, dbInstanceId, liveMachine, storedMachines, liveLocator, storedLocators }) {
  if (!RENAMEABLE_MISMATCHES.has(mismatchReason)) return false;
  if (!dbInstanceId && !file) return false;
  if (file && dbInstanceId && file.instanceId !== dbInstanceId) return false;
  return _factAgrees(liveMachine, storedMachines) && _factAgrees(liveLocator, storedLocators);
}

// Instance ids
// ping-pong across restarts on a host whose live fingerprint is computed inconsistently by two
// call sites in the same boot (A -> B -> A -> C -> A, ...; see instance_lineage evidence in the
// Ownership checks that compare ids by raw equality then 409 a session stamped
// with a PRIOR id that is PROVABLY the same host — the live CTM_SESSION_OWNER_MISMATCH false
// positive this closes. Computes the TRANSITIVE, UNDIRECTED closure of the instance_lineage
// graph (both directions, since the ids ping-pong in either order) so a session stamped with
// ANY id in the current instance's lineage component is recognized as the same host, while a
// truly unrelated instance id (never connected to `currentId` by any lineage row) still fails.
//
// A row
// with cross_host = 1 was minted ACROSS MACHINES, so the id on its far side is another
// machine's — never this host's own history — and is not traversed unless the caller asks with
// `{ traverseCrossHost: true }`. cross_host 0 / NULL / absent traverses exactly as before.
//
// Pure: takes the lineage rows as data (caller reads them from instance_lineage) so this stays
// unit-testable with no database at all — see tests/local-remote-state-ownership.test.js.
// `lineageRows`: array of {priorInstanceId|prior_instance_id, newInstanceId|new_instance_id,
// cross_host|crossHost}.
// Returns the SET of every instance id transitively reachable from `currentId` (including
// `currentId` itself) — the connected component isSameOwnerLineage below tests membership of.
// Exposed separately (not just the boolean) so a caller that must stay synchronous and
// DB-access-free in its own function body (server.js's _sessionOwnerDecision — see that file's
// comment and tests/runtime-db-isolation.test.js's static "no dbModule." scan) can
// precompute this ONCE (e.g. at boot, alongside its own instance-id snapshot) and consult a
// plain in-memory Set forever after, instead of calling into the DB from the hot path.
function ownerLineageComponent(currentId, lineageRows, { traverseCrossHost = false } = {}) {
  const current = String(currentId || '').trim();
  const seen = new Set(current ? [current] : []);
  if (!current) return seen;
  const adjacency = new Map();
  const addEdge = (a, b) => {
    if (!a || !b || a === b) return;
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    if (!adjacency.has(b)) adjacency.set(b, new Set());
    adjacency.get(a).add(b);
    adjacency.get(b).add(a);
  };
  for (const row of (Array.isArray(lineageRows) ? lineageRows : [])) {
    if (!traverseCrossHost && Number(row?.cross_host ?? row?.crossHost) === 1) continue; // foreign machine's id
    addEdge(
      String((row && (row.priorInstanceId ?? row.prior_instance_id)) || '').trim(),
      String((row && (row.newInstanceId ?? row.new_instance_id)) || '').trim(),
    );
  }
  // BFS over the undirected lineage graph starting from `current`. A truly unrelated id (absent
  // from every lineage row involving `current`'s component) is never reached.
  const queue = [current];
  while (queue.length) {
    const node = queue.shift();
    for (const neighbor of (adjacency.get(node) || [])) {
      if (seen.has(neighbor)) continue;
      seen.add(neighbor);
      queue.push(neighbor);
    }
  }
  return seen;
}

function isSameOwnerLineage(candidateId, currentId, lineageRows) {
  const candidate = String(candidateId || '').trim();
  const current = String(currentId || '').trim();
  if (!candidate || !current) return false;
  return ownerLineageComponent(current, lineageRows).has(candidate);
}

// The port segments a default instance id can carry: `ctm-<host>-<port>` (defaultInstanceId) or
// `ctm-<host>-<port>-<6-hex suffix>` (mintInstanceId). The host token may itself contain digits
// and hyphens, so only the trailing forms are read. The two forms are mutually exclusive on the
// same tail (a 6-char suffix never fits the 1-5 digit bare port), so at most one port is returned;
// the result is a list so a caller iterates candidates without a null check.
function instanceIdPorts(instanceId) {
  const id = String(instanceId || '').trim();
  const match = id.match(/-(\d{1,5})-[0-9a-f]{6}$/) || id.match(/-(\d{1,5})$/);
  return match ? [match[1]] : [];
}

// Cross-host verdict for a re-mint edge.
// When BOTH sides know their OS machine id — `priorIdentityRow.machine_id` and `liveMachineId`
// both non-empty — the machine id decides ALONE (`prior === live` ⇒ 0 else 1), regardless of
// hostname / port / data-dir churn: a hostname rename or a data-dir move on ONE machine is a
// same-host edge, and a copied DB on a different machine is foreign even if the fingerprints match.
// Only when either side is unknown (legacy rows written before the column, an unsupported platform)
// do the head-comment's fingerprint rules below apply, byte-for-byte as before — never worse.
//   * prior row's stored host_fingerprint non-empty and equal to this host's live fingerprint or
//     one of its compatible variants — at this boot's port or at a port the prior instance id
//     names → 0 (proven same host),
//   * prior row's stored host_fingerprint empty → 0 (nothing to compare: FAIL TOWARD TODAY'S
//     BEHAVIOR, i.e. the edge stays claimable — a false "foreign" would strand legitimate rows),
//   * otherwise → 1 (the DB was minted on a different machine).
// The prior-port recompute exists because computeHostFingerprint hashes hostname:port:dbPath, so
// a same-host re-mint on a NEW port (restart-ctm onto a different port, the render harness's
// restartServer portPolicy 'fresh') never matches this boot's set; without it every port move
// was misclassified as a cross-host clone and its startup rows parked 'foreign-clone' on a
// plain same-dir restart.
// `fingerprintsAtPort(port)` returns a { live, compatible } set for this host at that port.
function lineageCrossHost(priorIdentityRow, fingerprints, fingerprintsAtPort = null, liveMachineId = '') {
  const priorMachineId = String(priorIdentityRow?.machine_id || '').trim();
  const live = String(liveMachineId || '').trim();
  if (priorMachineId && live) return priorMachineId === live ? 0 : 1;
  const stored = String((priorIdentityRow && priorIdentityRow.host_fingerprint) || '').trim();
  if (!stored) return 0;
  const matchesSet = (set) => {
    const live = String((set && set.live) || '').trim();
    if (live && stored === live) return true;
    const compatible = set && set.compatible;
    return Array.isArray(compatible)
      && compatible.some((value) => { const clean = String(value || '').trim(); return clean && clean === stored; });
  };
  if (matchesSet(fingerprints)) return 0;
  if (typeof fingerprintsAtPort === 'function') {
    for (const priorPort of instanceIdPorts(priorIdentityRow && priorIdentityRow.instance_id)) {
      let set = null;
      try { set = fingerprintsAtPort(priorPort); }
      catch { /* expected: a malformed prior id yields no candidate set; the verdict falls through to 1 */ }
      if (matchesSet(set)) return 0;
    }
  }
  return 1;
}

module.exports = {
  instanceIdPorts,
  lineageCrossHost,
  computeHostFingerprint,
  computeHostLocator,
  defaultInstanceId,
  ensureHostIdentity,
  identityFilePath,
  readOsMachineIdHash,
  readIdentityFile,
  writeIdentityFile,
  normalizePriorInstanceIds,
  PRIOR_INSTANCE_IDS_CAP,
  isSameOwnerLineage,
  ownerLineageComponent,
};
