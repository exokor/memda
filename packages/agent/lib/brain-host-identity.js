'use strict';

// Brain identity context.
//
// The brain DB is opened by TWO processes — the main daemon and the brain-owner
// worker — and each computes the host fingerprint for the SAME file. The owner's env is
// a whitelist (lib/brain-owner-env.js) that drops MEMDA_PORT / CTM_PORT / CTM_DATA_DIR /
// HOSTNAME, so while the formula read those variables the two processes hashed different
// inputs, each boot declared the other's value "changed", minted a new instance id,
// wiped loop_checkpoints and left the owner in responder observer mode (the Slack-inbound
// outage). The formula is now PURE (systemd machine-id: an identity
// must not change with local or network configuration):
//
//   fingerprint = sha256(`${os.hostname()}:${''}:${realpath(dirname(dbPath))/basename(dbPath)}`)
//
// No port, no CTM_*/MEMDA_* variable, no CTM data dir — the brain file's real path is
// the whole identity, and the compatibility list below is consulted only through
// `compatibleHostFingerprints`, never to compute the live value.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { computeHostFingerprint, computeHostLocator, readOsMachineIdHash } = require('@memda/shared/host-identity');
const { ctmPort: resolveCtmPort } = require('./ctm-endpoint');

// The brain's OWN identity file. The brain never reads or writes CTM's
// instance-id.json again, so two writers with two formulas can no longer
// clobber one file in a shared data dir.
const BRAIN_IDENTITY_FILE = 'memda-brain-identity.json';

function brainDefaultInstanceId(dbPath) {
  const host = String(os.hostname() || 'unknown-host')
    .replace(/[^a-zA-Z0-9_.:-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unknown-host';
  const suffix = crypto.createHash('sha1').update(String(dbPath || '')).digest('hex').slice(0, 6);
  return `memda-${host}-${suffix}`;
}

/** `fs.realpathSync` with the documented fallback: a data dir that does not exist yet resolves as spelled. */
function _realPathDir(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    // expected: ENOENT on a data dir the first boot has not created yet — resolve as
    // spelled rather than inventing a path; initDb mkdirs it immediately after.
    return dir;
  }
}

function _token(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * Every fingerprint shape an EXISTING install can hold in its kv row, so an
 * upgrade never reads as a clone. Built from THIS install's own paths (never a
 * fixed path), so a brain that was genuinely COPIED to another directory matches none of
 * them and is still caught.
 *
 * hosts  {env.HOSTNAME, os.hostname()}   ports  {'', ctmPort(), ctmPort()+1, MEMDA_PORT,
 *                                                 CTM_PORT}
 * paths  {db path as spelled, real db path, <dir>/task-manager.db as spelled and real}
 *
 * Empty env values are dropped and duplicates removed by the Sets below.
 */
function legacyBrainHostFingerprints({ env, asSpelledDbPath, fingerprintDbPath, hostname }) {
  const e = env || {};
  const hosts = new Set([_token(e.HOSTNAME), _token(hostname)].filter(Boolean));
  const ports = new Set(['']);
  // ctmPort() deliberately has no env parameter (lib/ctm-endpoint.js): it resolves the
  // PROCESS env, so an injected env's own CTM_PORT / DEV_CTM_PORT win first and the
  // resolver is only the fallback for the remaining (unset) case.
  const ctmPort = _token(e.CTM_PORT || e.DEV_CTM_PORT || resolveCtmPort());
  if (ctmPort) {
    ports.add(ctmPort);
    if (Number.isFinite(Number(ctmPort))) ports.add(String(Number(ctmPort) + 1));
  }
  for (const value of [e.MEMDA_PORT, e.CTM_PORT]) {
    const token = _token(value);
    if (token) ports.add(token);
  }
  const asSpelledDir = path.dirname(asSpelledDbPath);
  const realDir = path.dirname(fingerprintDbPath);
  const paths = new Set([
    asSpelledDbPath,
    fingerprintDbPath,
    path.join(asSpelledDir, 'task-manager.db'),
    path.join(realDir, 'task-manager.db'),
  ]);
  const fingerprints = new Set();
  for (const host of hosts) {
    for (const port of ports) {
      for (const dbPath of paths) {
        fingerprints.add(computeHostFingerprint({ hostname: host, port, dbPath }));
      }
    }
  }
  return [...fingerprints];
}

// Host rename ≠ clone (packages/shared/host-identity.js computeHostLocator): the hashed OS machine id,
// read ONCE per process (~21 ms on macOS). It reads no env at all, so the main daemon and the
// brain-owner worker (whose env is a whitelist) compute the same value for one host.
let _machineIdMemo = null;
function brainMachineIdHash() {
  if (_machineIdMemo === null) _machineIdMemo = readOsMachineIdHash();
  return _machineIdMemo;
}

/** The rename facts a stored kv identity row carries (hashed values; '' on a pre-rename-check row). */
function brainIdentityRenameFields(parsed) {
  return {
    machine_id: _token(parsed && parsed.machineId),
    host_locator: _token(parsed && parsed.hostLocator),
  };
}

function brainHostIdentityContext(dbPath, env = process.env) {
  const asSpelledDbPath = path.resolve(dbPath);
  const dataDir = _realPathDir(path.dirname(asSpelledDbPath));
  const fingerprintDbPath = path.join(dataDir, path.basename(asSpelledDbPath));
  const hostname = os.hostname();
  // Both are part of the printed context (the fingerprint inputs are explicit, not
  // read off the process) — `port` is empty and the host name is the OS's, always.
  const port = '';
  return {
    dataDir,
    fileName: BRAIN_IDENTITY_FILE,
    hostname,
    port,
    fingerprintDbPath,
    fallbackInstanceId: brainDefaultInstanceId(fingerprintDbPath),
    // The fingerprint's inputs minus the host name: port '' and the brain file's real path.
    liveHostLocator: computeHostLocator({ port, dbPath: fingerprintDbPath }),
    liveMachineId: brainMachineIdHash(),
    compatibleHostFingerprints: legacyBrainHostFingerprints({
      env,
      asSpelledDbPath,
      fingerprintDbPath,
      hostname,
    }),
  };
}

module.exports = {
  BRAIN_IDENTITY_FILE,
  brainDefaultInstanceId,
  brainHostIdentityContext,
  brainIdentityRenameFields,
  brainMachineIdHash,
  legacyBrainHostFingerprints,
};
