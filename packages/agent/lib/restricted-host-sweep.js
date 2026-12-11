'use strict';

// The 08-14 hygiene (migration 54 + the insert-time
// detector at brain.js:4886) only redacts NEW/pre-existing category='rule'
// knowledge rows whose free prose matches a deny-intent regex
// (prohibit/deny/denylist/blocklist/avoid/never-access) — see
// tests/rule-host-hygiene.test.js's own "classification boundary" cases and
// migration 54's comment ("episodic memories never touched"). That is a
// deliberate, narrow scope, not a bug: it structurally misses (a) any
// non-'rule' category row that happens to name a restricted host, (b) a row
// asserting the OPPOSITE polarity — an "Allowed: Network(host)" row never
// matches a prohibition-intent regex, and (c) the entire `memories` table.
// This module is the broader, category/polarity-agnostic sweep that closes
// those three gaps by scanning every TEXT column for a small explicit
// registry of restricted hosts, independent of row category or wording.
//
// It reuses brain.js's existing `_ruleHostRedact` regex-replacement helper
// (do not reimplement redaction) and writes the SAME metadata shape
// established: `metadata_json.restricted_hosts = [...]`. Rows are redacted,
// never deleted (investigation lineage is knowledge).

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const brain = require('../brain.js');

const DB_FILENAME = 'memda-brain.db';
const SWEEP_PROVENANCE_TAG = 'restricted-host-sweep';

// Single registry of restricted hosts this sweep redacts: the plugin host's
// network registry (packages/shared/plugin-host api.network.addRestrictedHosts). Core
// ships none; the plugin host also guarantees no restricted host can be added
// to the dev launcher's egress allowlist (the never-allowlist anti-goal).
// Extend it through a plugin — never add a second ad hoc host check elsewhere.
function listRestrictedHosts() {
  return require('@memda/shared/plugin-host').listRestrictedHosts();
}

// Resolve via the SAME env-resolved default the live brain module
// itself uses (brain.js's DATA_DIR — MEMDA_DATA_DIR override, else the
// user's home directory via os.homedir()). Never a hardcoded path literal
// in this file.
function resolveDataDir() {
  return brain.dataDirForNewDb();
}

function _defaultDbPath(dataDir) {
  return path.join(dataDir, DB_FILENAME);
}

function _redactText(text, hosts) {
  if (text == null) return text;
  return brain._ruleHostRedact(text, hosts);
}

function _hostsIn(text, hosts) {
  const lower = String(text || '').toLowerCase();
  return hosts.filter((h) => lower.includes(h.toLowerCase()));
}

// A row asserting the restricted host is currently ALLOWED via a durable
// Network(...) rule that a global deny superseded.
// Narrowly matched: requires both "allow(ed)" wording AND a Network(...)
// call naming exactly one of our restricted hosts. Anything else — multiple
// hosts, no parenthesized call, mismatched host — is left to the ordinary
// redaction path or skipped, never guessed at.
const STALE_ALLOW_RE = /allow(?:ed)?\s*:?\s*network\(/i;
const NETWORK_PAREN_RE = /network\(([^)]*)\)/i;

function _planStaleAllow(row, hosts, mainHitHosts) {
  const combined = `${row.subject || ''} ${row.predicate || ''} ${row.object || ''}`;
  if (!STALE_ALLOW_RE.test(combined)) return undefined; // not applicable — fall through
  const parenMatch = combined.match(NETWORK_PAREN_RE);
  const parenHosts = parenMatch ? _hostsIn(parenMatch[1], hosts) : [];
  if (parenHosts.length !== 1 || mainHitHosts.length !== 1 || parenHosts[0] !== mainHitHosts[0]) {
    return { kind: 'skip', reason: 'stale-allow pattern (allow+Network(...)) matched but host extraction was ambiguous — needs manual review' };
  }
  const host = parenHosts[0];
  return {
    kind: 'stale-allow',
    hosts: [host],
    subject: _redactText(row.subject, [host]),
    predicate: _redactText(row.predicate, [host]),
    object: 'A global deny rule replaced this allow for [restricted host].',
  };
}

// Redacts every metadata_json field EXCEPT `restricted_hosts` (which is
// allowed — expected — to carry the raw host by design) and reports any
// host found in those other fields, then merges the redacted fields with
// the (possibly-extended) restricted_hosts array and any extra provenance.
function _rebuildMetadataJson(rawJson, hosts, hitHostsElsewhere, extra) {
  let meta = {};
  if (rawJson) {
    try { meta = JSON.parse(rawJson) || {}; } catch { meta = {}; /* expected: malformed pre-existing metadata is treated as empty and rebuilt structurally below */ }
  }
  const { restricted_hosts: existingHostsRaw, ...rest } = meta;
  const existingHosts = Array.isArray(existingHostsRaw) ? existingHostsRaw : [];
  let redactedRest = rest;
  if (hitHostsElsewhere.length > 0) {
    const restSerialized = JSON.stringify(rest);
    const redactedSerialized = _redactText(restSerialized, hitHostsElsewhere);
    try { redactedRest = JSON.parse(redactedSerialized); } catch { redactedRest = rest; /* expected: redaction of free text produced invalid JSON in a pathological case — keep prior structured fields, the host is still recorded in restricted_hosts below */ }
  }
  const merged = {
    ...redactedRest,
    restricted_hosts: Array.from(new Set([...existingHosts, ...hosts])).sort(),
  };
  if (extra) Object.assign(merged, extra);
  return JSON.stringify(merged);
}

function _metadataOtherFieldHits(rawJson, hosts) {
  let meta = {};
  if (rawJson) {
    try { meta = JSON.parse(rawJson) || {}; } catch { meta = {}; /* expected: malformed metadata is treated as empty for hit-detection purposes */ }
  }
  const { restricted_hosts: _ignored, ...rest } = meta;
  return _hostsIn(JSON.stringify(rest), hosts);
}

function _alreadySwept(rawJson) {
  if (!rawJson) return false;
  let meta;
  try { meta = JSON.parse(rawJson); } catch { return false; /* expected: unparsable metadata cannot carry our provenance stamp */ }
  return !!meta && meta.corrected_by === SWEEP_PROVENANCE_TAG;
}

function _planKnowledgeRow(row, hosts) {
  const mainHitHosts = _hostsIn(`${row.subject || ''} ${row.predicate || ''} ${row.object || ''}`, hosts);
  const metaHitHosts = _metadataOtherFieldHits(row.metadata_json, hosts);
  if (mainHitHosts.length === 0 && metaHitHosts.length === 0) return null;
  if (_alreadySwept(row.metadata_json) && mainHitHosts.length === 0) return null;

  const staleAllowPlan = _planStaleAllow(row, hosts, mainHitHosts);
  if (staleAllowPlan) {
    if (staleAllowPlan.kind === 'skip') return staleAllowPlan;
    return {
      ...staleAllowPlan,
      metadataJson: _rebuildMetadataJson(row.metadata_json, staleAllowPlan.hosts, metaHitHosts, {
        corrected_by: SWEEP_PROVENANCE_TAG,
        corrected_at: new Date().toISOString(),
        previous_assertion: 'allow',
      }),
    };
  }

  const allHosts = Array.from(new Set([...mainHitHosts, ...metaHitHosts]));
  return {
    kind: 'redact',
    hosts: allHosts,
    subject: _redactText(row.subject, allHosts),
    predicate: _redactText(row.predicate, allHosts),
    object: _redactText(row.object, allHosts),
    metadataJson: _rebuildMetadataJson(row.metadata_json, allHosts, metaHitHosts),
  };
}

function _planMemoryRow(row, hosts) {
  const mainHitHosts = _hostsIn(`${row.subject || ''} ${row.content || ''} ${row.content_raw || ''}`, hosts);
  const metaHitHosts = _metadataOtherFieldHits(row.metadata, hosts);
  if (mainHitHosts.length === 0 && metaHitHosts.length === 0) return null;
  if (_alreadySwept(row.metadata) && mainHitHosts.length === 0) return null;

  const allHosts = Array.from(new Set([...mainHitHosts, ...metaHitHosts]));
  return {
    kind: 'redact',
    hosts: allHosts,
    subject: _redactText(row.subject, allHosts),
    content: _redactText(row.content, allHosts),
    contentRaw: row.content_raw != null ? _redactText(row.content_raw, allHosts) : row.content_raw,
    metadataJson: _rebuildMetadataJson(row.metadata, allHosts, metaHitHosts),
  };
}

/**
 * Scan (and, unless dryRun, redact) restricted-host text across the
 * knowledge and memories tables of a Memda brain DB.
 *
 * @returns {Promise<{scanned:number, knowledgeRedacted:number, memoriesRedacted:number,
 *   staleAllowCorrected:number, skipped:Array<{id:string,reason:string}>,
 *   knowledgeIds:string[], memoryIds:string[]}>}
 */
async function sweepRestrictedHostText({
  dataDir = resolveDataDir(),
  hosts = listRestrictedHosts(),
  dryRun = true,
  dbPath,
} = {}) {
  const resolvedDbPath = dbPath || _defaultDbPath(dataDir);
  if (!fs.existsSync(resolvedDbPath)) {
    throw new Error(`restricted-host-sweep: no database at ${resolvedDbPath}`);
  }

  const readDb = new Database(resolvedDbPath, { readonly: true, fileMustExist: true });
  let knowledgeRows;
  let memoryRows;
  try {
    knowledgeRows = readDb.prepare('SELECT id, subject, predicate, object, metadata_json FROM knowledge').all();
    memoryRows = readDb.prepare('SELECT id, subject, content, content_raw, metadata FROM memories').all();
  } finally {
    readDb.close();
  }

  const result = {
    scanned: knowledgeRows.length + memoryRows.length,
    knowledgeRedacted: 0,
    memoriesRedacted: 0,
    staleAllowCorrected: 0,
    skipped: [],
    knowledgeIds: [],
    memoryIds: [],
  };

  const knowledgePlans = [];
  for (const row of knowledgeRows) {
    const plan = _planKnowledgeRow(row, hosts);
    if (!plan) continue;
    if (plan.kind === 'skip') { result.skipped.push({ id: row.id, reason: plan.reason }); continue; }
    knowledgePlans.push({ id: row.id, plan });
    if (plan.kind === 'stale-allow') result.staleAllowCorrected += 1;
    else result.knowledgeRedacted += 1;
    result.knowledgeIds.push(row.id);
  }

  const memoryPlans = [];
  for (const row of memoryRows) {
    const plan = _planMemoryRow(row, hosts);
    if (!plan) continue;
    memoryPlans.push({ id: row.id, plan });
    result.memoriesRedacted += 1;
    result.memoryIds.push(row.id);
  }

  if (dryRun) return result;

  // When the sweep's target is the SAME file the live process
  // already owns a writer connection for, go through brain.ensureDb() — a second raw
  // better-sqlite3 handle open on the live db file is the actual hazard (write-lock
  // contention against the daemon's own pragma/WAL setup), not just a style nit. A sweep
  // against an arbitrary other dbPath/dataDir (tests, another worktree's db) still opens —
  // and owns the lifecycle of — its own private connection; there is no live brain singleton
  // for that path to mediate through.
  const usesLiveBrainDb = brain.isDbOpen() && brain.getDbPath() === resolvedDbPath;
  const rwDb = usesLiveBrainDb ? brain.ensureDb() : new Database(resolvedDbPath, { fileMustExist: true });
  try {
    const updateKnowledge = rwDb.prepare('UPDATE knowledge SET subject = ?, predicate = ?, object = ?, metadata_json = ? WHERE id = ?');
    const updateMemory = rwDb.prepare('UPDATE memories SET subject = ?, content = ?, content_raw = ?, metadata = ? WHERE id = ?');
    const txn = rwDb.transaction(() => {
      for (const { id, plan } of knowledgePlans) {
        updateKnowledge.run(plan.subject, plan.predicate, plan.object, plan.metadataJson, id);
      }
      for (const { id, plan } of memoryPlans) {
        updateMemory.run(plan.subject, plan.content, plan.contentRaw, plan.metadataJson, id);
      }
    });
    txn();
  } finally {
    if (!usesLiveBrainDb) rwDb.close(); // never close the shared brain-owned handle — brain.js owns that lifecycle
  }

  return result;
}

module.exports = {
  sweepRestrictedHostText,
  listRestrictedHosts,
  resolveDataDir,
  SWEEP_PROVENANCE_TAG,
};
