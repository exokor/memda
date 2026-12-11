#!/usr/bin/env node
'use strict';

// The read-only MEMBER REACH report: one line per pool member (self first) — the off-LAN origin it
// advertises and, when there is none, the NAMED reason plus the literal `tools/relay-ops.sh` fix.
//
//   node tools/member-reach-report.js [--data-dir DIR] [--json]
//
// READ-ONLY by construction: Node builtins only, it opens NO socket (it never probes — the SELF
// verdict it can read without dialling is `null`, which the report shape spells `verified: null`),
// writes nothing, and exits 0 with an empty pool or an unreadable file. A missing data dir, a
// missing pool, a locked database — each simply yields fewer lines.
//
// The `--data-dir` rule is the ONE stated by tools/hub-bridge-report.js `defaultDataDir()` and is
// copied from it (CTM_DATA_DIR -> MEMDA_DATA_DIR -> <home>/.memda/data); that file is the rule's
// home, this one cites it rather than inventing a second precedence.
//
// The reason/fix policy and the forbidden set are NOT restated here: `reachReport()` and
// `policyForbiddenRelayInstances()` come from packages/ctm/lib/machine-access-status.js —
// the same definition `status().reach` is built from, so the CLI and the API can never disagree.
//
// Data (all local, none of it dialled):
//   * `<dataDir>/relay/managed-relay.json` + `relay/settings.json` — this machine's own enrollment
//     (Origin = https://<configured relay hostname>, published only while enabled).
//   * `<dataDir>/instance-id.json` — this machine's own instance id (never listed as a member).
//   * `<dataDir>/machine-pool.json` — the pool roster (`members`), the same membership test the peer
//     lane's rows already pass (no pool ⇒ no peer rows).
//   * `<dataDir>/core.db` `machines` — every member row's display name and `peer_json` advertisement
//     Opened read-only with node:sqlite, exactly like the other read-only reports.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The ONE shared policy (reason enum, fixes, allowlist) — not a copy of it.
const { reachReport, policyForbiddenRelayInstances } = require('../packages/ctm/lib/machine-access-status');
// No new flag — the same reader lib/hub-bridge-box.js `_peerDirectOn()` uses.
const { peerDirectEnabled } = require('../packages/ctm/lib/peer-direct-flag');

const MANAGED_RELAY_FILE = path.join('relay', 'managed-relay.json');
const RELAY_SETTINGS_FILE = path.join('relay', 'settings.json');
const INSTANCE_ID_FILE = 'instance-id.json';
const POOL_FILE = 'machine-pool.json';
const CORE_DB_FILE = 'core.db';

/**
 * The default data dir, matching packages/ctm/lib/data-dir.js's precedence exactly
 * (CTM_DATA_DIR -> MEMDA_DATA_DIR -> <home>/.memda/data) — the same rule tools/hub-bridge-report.js
 * `defaultDataDir()` states, restated here for the same reason it is there: this script is safe to run
 * from a bare shell, so it requires no project module just to find its own data.
 */
function defaultDataDir(env = process.env) {
  const override = env.CTM_DATA_DIR || env.MEMDA_DATA_DIR;
  if (override) return path.resolve(override);
  return path.resolve(os.homedir(), '.memda', 'data');
}

/** Parse argv (no dependency, no hidden flag). Returns `{ opts }` or `{ error }`. */
function parseArgs(argv) {
  const opts = { dataDir: '', json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--data-dir') {
      opts.dataDir = String(argv[i + 1] || '');
      i += 1;
    } else {
      return { error: `unknown argument '${arg}'` };
    }
  }
  return { opts };
}

/** One JSON file, or null — a missing/torn/hostile file yields fewer lines, never a failure. */
function readJson(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // expected: no file, no permission, or a torn write ⇒ no data from this source
  }
}

/**
 * This machine's own tenant origin, read from its OWN enrollment record — `https://<hostname>`
 * while the relay is enabled, else ''. A record with no usable hostname is "not enrolled" (never a
 * guessed name). Mirrors the envelope lib/peer-identity.js `ownRelayOrigins()` publishes.
 */
function selfOrigin(dataDir) {
  const record = readJson(path.join(dataDir, MANAGED_RELAY_FILE));
  const hostname = String((record && record.hostname) || '').trim();
  // One lowercase dotted label run: the grammar the enrollment wrote, re-checked so a hand-edited
  // record can never make this report print a name that is not an origin.
  if (!hostname || hostname.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(hostname) || !hostname.includes('.')) return '';
  const settings = readJson(path.join(dataDir, RELAY_SETTINGS_FILE));
  if (settings && settings.enabled === false) return '';
  return `https://${hostname}`;
}

/** The pool roster's member ids (no readable pool ⇒ no peer rows, so no members are reported). */
function poolMembers(dataDir) {
  const pool = readJson(path.join(dataDir, POOL_FILE));
  const members = pool && Array.isArray(pool.members) ? pool.members : null;
  if (!members) return null;
  return new Set(members.map((id) => String(id || '')).filter(Boolean));
}

/** This machine's own instance id (`''` when the file is missing), so self is never a member row. */
function selfInstanceId(dataDir) {
  const record = readJson(path.join(dataDir, INSTANCE_ID_FILE));
  return String((record && record.instanceId) || '');
}

/**
 * Every machine row this machine DIALS, in the peer lane's own shape — the SAME rows
 * lib/hub-bridge-box.js `_peerRegistryRows()` hands `peerCandidates()`: enabled, a pool member. The
 * read is `node:sqlite` read-only (never a write, never `journal_mode`) and every fault is "no rows":
 * this report must survive a locked or not-yet-migrated database by printing less, never by failing.
 */
function machineRows(dataDir, selfId, members) {
  if (!members) return [];
  let db = null;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(path.join(dataDir, CORE_DB_FILE), { readOnly: true });
    const rows = db.prepare('SELECT instance_id, display_name, peer_json, enabled FROM machines').all();
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const instanceId = String((row && row.instance_id) || '');
      if (!instanceId || instanceId === selfId) continue;
      if (Number(row.enabled ?? 1) === 0) continue;
      if (!members.has(instanceId)) continue;
      let peer = null;
      try {
        const parsed = JSON.parse(String(row.peer_json || ''));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) peer = parsed;
      } catch {
        peer = null; // expected: a garbled column is "no advertisement", never a failed report
      }
      out.push({ instanceId, displayName: String((row && row.display_name) || ''), peer });
    }
    return out;
  } catch {
    return []; // expected: no database, no `machines` table, or a locked file ⇒ no member rows
  } finally {
    try {
      if (db) db.close();
    } catch {
      // expected: already closed / never opened — nothing to release
    }
  }
}

/** `2025-01-02T03:04:05Z` / `—`: the report's timestamps, never a bare NaN. */
function stamp(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : '—';
}

/** `yes` / `no` / `unknown` — a `verified` that is `null` has not been judged, and says so. */
function verdictText(verified) {
  if (verified === true) return 'yes';
  if (verified === false) return 'no';
  return 'unknown';
}

/** The reason/fix tail of a line — present exactly when the report gives the member a reason. */
function reasonTail(entry) {
  if (!entry.reason) return '';
  return `  reason=${entry.reason}  fix=${entry.fix}`;
}

function renderText(reach) {
  const lines = [];
  const self = reach.self || {};
  lines.push(`self${' '.repeat(6)}${self.origin || '—'}  verified=${verdictText(self.verified)}  at=${stamp(self.at)}${reasonTail(self)}`);
  for (const member of Array.isArray(reach.members) ? reach.members : []) {
    const name = member.displayName || member.instanceId || '(unnamed)';
    lines.push(`${name}  ${member.origin || '—'}  lastOk=${stamp(member.lastOkAt)}${reasonTail(member)}`);
  }
  return lines.join('\n');
}

/**
 * The report — the `reach` block, built by the ONE shared `reachReport()`. With the
 * peer-direct lane off (`CTM_PEER_DIRECT=0`) there are NO member rows at all, exactly as
 * `status()` carries no `reach` key, so this CLI prints only self.
 */
function collect(dataDir) {
  const selfId = selfInstanceId(dataDir);
  const enabled = peerDirectEnabled();
  const members = enabled ? poolMembers(dataDir) : null;
  return reachReport({
    selfIdentity: { instanceId: selfId, displayName: '' },
    selfOrigin: selfOrigin(dataDir),
    // No probe, no socket: this process has read no verdict, so `verified` is null (unknown).
    selfVerdict: null,
    rows: enabled ? machineRows(dataDir, selfId, members) : [],
    peerStatus: [], // the peer lane's dial history is process state; a fresh process has none
    // The deployment-configured policy-forbidden set (CTM_RELAY_FORBIDDEN_INSTANCES) — never a literal.
    forbiddenInstances: policyForbiddenRelayInstances(),
  });
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`member-reach-report: ${parsed.error}\n`);
    process.stderr.write('usage: node tools/member-reach-report.js [--data-dir DIR] [--json]\n');
    return 2;
  }
  const { dataDir, json } = parsed.opts;
  const dir = path.resolve(dataDir || defaultDataDir());
  const reach = collect(dir);
  process.stdout.write(`${json ? JSON.stringify(reach) : renderText(reach)}\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  defaultDataDir,
  parseArgs,
  readJson,
  selfOrigin,
  poolMembers,
  selfInstanceId,
  machineRows,
  stamp,
  verdictText,
  renderText,
  collect,
  main,
};
