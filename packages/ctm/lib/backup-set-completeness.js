'use strict';

// Directory-only COMPLETENESS verdict for a backup SET, the SET's naming helpers, and the retention
// sweep built on them.
//
// Pure by construction: no fs, no process state, no clock. The caller passes the parsed artifacts,
// the RAW directory names (the only place a `-journal`/`-wal` sidecar is visible — no artifact-name
// pattern matches those), the live-domain list, and, for the sweep, the shared retention policy plus
// the removal effect. Keeping it pure is what lets the sync and async backup paths share one verdict.
//
// WHY: a SIGKILL skips every in-process discard path, so the ON-DISK state
// alone has to decide whether a set is whole. Two rules follow:
//   * an incomplete set never counts as a retention day — it was never a completed backup;
//   * an incomplete set is removed whole once ANY set with a LATER key exists. An in-progress run is
//     always the NEWEST set, so an older incomplete set can only be a killed or corrupt leftover
//     (~40 GB each); without this, repeated killed retries pile up until a run finally succeeds.
//
// A set is judged by ITS OWN FILES, never by today's domain list (data-loss fix). The old
// rule (c) — "a domain that exists LIVE has no member in the set" — deleted good backups whole: a set
// taken before telemetry split in (base `.gz` + a `core` member, no telemetry member) was classed
// incomplete and the sweep removed it, and a pre-split legacy set (a lone `task-manager-*` base, the
// shape every install had before the domain split) was deleted by the very first post-split run.
// Absence of a domain member that happens to be live NOW is not positive evidence of a kill, so it
// never affects `complete`, never costs a retention slot, and is only REPORTED (`missingDomains`) for
// an operator. `restoreBackup` has its own flipped-member check for a base whose flipped domain
// members are missing, so completeness does not need to duplicate it.

const path = require('path');

// `<kind>-<YYYY-MM-DDTHH-MM-SS>[-<tag>].(db|db.gz|tar.gz)` — the one naming convention the writers
// use. Anything else in the dir (the migration runner's `<name>-pre-vNN-<stamp>.db`, dot-temp
// strands, unrelated files) is not ours.
const ARTIFACT_RE = /^(task-manager|core|telemetry|images)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})(-[A-Za-z0-9_-]+)?\.(?:db|db\.gz|tar\.gz)$/;

function parseArtifactName(name) {
  const m = ARTIFACT_RE.exec(String(name || ''));
  if (!m) return null;
  return {
    name,
    kind: m[1],
    stamp: m[2],
    day: m[2].slice(0, 10),
    setKey: `${m[2]}${m[3] || ''}`,
    compressed: String(name).endsWith('.gz'),
  };
}

// Group artifacts into sets by their `<stamp><tag>` key, oldest set first. Set keys are ISO stamps,
// so the lexicographic order is the chronological order.
function groupBySet(artifacts) {
  const sets = new Map();
  for (const a of artifacts) {
    if (!sets.has(a.setKey)) sets.set(a.setKey, []);
    sets.get(a.setKey).push(a);
  }
  return [...sets.entries()]
    .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
    .map(([key, members]) => ({ key, members }));
}

// Backup-set member name for a domain, derived from the base backup's own name so the set is always
// addressable from any one of its files: task-manager-<rest> -> <domain>-<rest>.
function domainBackupNameFor(baseBackupName, domain) {
  const rest = String(baseBackupName || '').replace(/^task-manager-/, '');
  return `${domain}-${rest}`;
}

// Candidate member filenames for one domain, in probe order. Accepts either compression form,
// mirroring listBackups()'s tolerance for.db and.db.gz.
function domainBackupNameCandidates(baseBackupName, domain) {
  const stem = domainBackupNameFor(baseBackupName, domain);
  return [...new Set([stem, stem.replace(/\.db$/, '.db.gz'), stem.replace(/\.db\.gz$/, '.db')])];
}

// Artifact view built from NAMES alone — presence in the listing is all completeness needs, so the
// listers never pay a per-file stat for it. `dir` is the backup directory.
function artifactsFromNames(names, dir) {
  const out = [];
  for (const name of names) {
    const parsed = parseArtifactName(name);
    if (parsed) out.push({ ...parsed, path: path.join(dir, name) });
  }
  return out;
}

// A set is INCOMPLETE on POSITIVE evidence of a kill, only:
//   (a) any member carries a `-journal`/`-wal` sidecar (a VACUUM INTO killed mid-write — the sidecar
//       names come from `sidecarNames`, the raw readdir list, since the artifact pattern skips them);
//   (b) it has no `task-manager-` base member (.db or.db.gz).
// A raw `core-*.db` with no sidecar counts complete; `images-*` is
// optional. A set is NEVER incomplete merely because a domain that is live NOW has no member here:
// that is reported as `missingDomains` (warning only — it does not touch `complete` or `reasons`), and
// `liveDomains` is accepted only to build that report (injectable so a test can drive it directly).
function classifyBackupSets(artifacts, sidecarNames, liveDomains) {
  const present = new Set(Array.isArray(sidecarNames) ? sidecarNames : []);
  const domains = Array.isArray(liveDomains) ? liveDomains : [];
  const isDbMember = (a) => /\.db(\.gz)?$/.test(a.name);
  return groupBySet(artifacts).map(({ key, members }) => {
    const reasons = [];
    for (const m of members) {
      for (const suffix of ['-journal', '-wal']) {
        if (present.has(`${m.name}${suffix}`)) reasons.push(`${m.name}${suffix}`);
      }
    }
    const dbMembers = members.filter(isDbMember);
    if (!dbMembers.some((m) => m.kind === 'task-manager')) reasons.push('no task-manager base member');
    // Reporting only — see the header. Never pushed into `reasons`.
    const missingDomains = domains.filter((domain) => !dbMembers.some((m) => m.kind === domain));
    return { key, members, complete: reasons.length === 0, reasons, missingDomains };
  });
}

function completenessBySetKey(names, dir, liveDomains) {
  const map = new Map();
  for (const set of classifyBackupSets(artifactsFromNames(names, dir), names, liveDomains)) map.set(set.key, set);
  return map;
}

// The SQLite sidecars a killed writer can strand beside a member. `-journal` is the one a
// VACUUM INTO leaves behind when it never committed; `-wal`/`-shm` are the WAL-mode pair.
const SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm'];

// The shared retention policy, applied to every artifact kind: delete the whole set for any UTC day
// outside the N most recent days that have one. Because the day comes from each artifact's OWN name,
// an orphan sibling (base already pruned, or a base that was never written) is still bounded.
// Returns the removed names.
//
// RETENTION INTEGRITY (rewritten): a SIGKILL skips the in-process discard
// (`_discardBackupSetByStamp` in the finalizers, the runner's `discardIncompleteSet` after a
// timeout/crash), so a corrupt/partial set CAN reach retention and must never take a keep-N-day
// slot: the window is computed from COMPLETE sets only. An incomplete set is removed whole (every
// member plus its sidecars) once ANY set with a later key exists — the newest set may be the run in
// progress, so it is kept while incomplete. `missingDomains` is deliberately IGNORED here: a live
// domain without a member is not a kill signal, so it must never log or remove a set (
// this is the path that deleted pre-telemetry and pre-split backups). `selectExpired` and
// `removeArtifact` are the impure effects, passed in so this stays a pure, throw-free sweep.
// `removeSupersededSidecars` (default off so the pure module is unchanged for a
// caller that does not opt in): when a superseded INCOMPLETE set's members go, its
// `-journal`/`-wal`/`-shm` sidecars go with them. The evidence is exactly the evidence the removal
// already used — a later set exists and this one is incomplete — so a complete set keeps its
// sidecars, and the newest set (which may be the run in progress) is never reached at all. A
// `-shm` matters here in a way it does not for `classifyBackupSets`, which only reads
// `-journal`/`-wal`: a complete set is never sidecar-swept, so this can never delete one.
function sweepExpiredBackupArtifacts({ artifacts, retentionDays, sidecarNames, liveDomains, removeSupersededSidecars = false, selectExpired, removeArtifact, log = console.error }) {
  const sets = classifyBackupSets(artifacts, sidecarNames, liveDomains);
  const present = new Set(Array.isArray(sidecarNames) ? sidecarNames : []);
  const complete = sets.filter((s) => s.complete);
  const rows = complete.map((s) => ({ name: s.key, createdAt: `${s.key.slice(0, 10)}T00:00:00.000Z` }));
  const expired = new Set(selectExpired(rows, retentionDays).map((r) => r.name));
  const newestKey = sets.length ? sets[sets.length - 1].key : null;
  const removed = [];
  for (const set of sets) {
    if (set.complete) {
      if (!expired.has(set.key)) continue;
    } else {
      if (!newestKey || newestKey <= set.key) continue; // the newest set may be the run in progress
      log(`[db] retention removed incomplete backup set ${set.key}: ${set.reasons.join('; ')}`);
    }
    for (const m of set.members) { removeArtifact(m.path); removed.push(m.name); }
    // The sidecars of a superseded INCOMPLETE set. Only a name the caller actually listed
    // is removed, and only from a set the loop above already decided to drop whole.
    if (!set.complete && removeSupersededSidecars) {
      for (const m of set.members) {
        for (const suffix of SIDECAR_SUFFIXES) {
          const sidecar = `${m.name}${suffix}`;
          if (!present.has(sidecar)) continue;
          removeArtifact(path.join(path.dirname(m.path), sidecar));
        }
      }
    }
  }
  return removed;
}

module.exports = {
  ARTIFACT_RE,
  SIDECAR_SUFFIXES,
  parseArtifactName,
  groupBySet,
  domainBackupNameFor,
  domainBackupNameCandidates,
  artifactsFromNames,
  classifyBackupSets,
  completenessBySetKey,
  sweepExpiredBackupArtifacts,
};
