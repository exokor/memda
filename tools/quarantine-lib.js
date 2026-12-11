'use strict';

// Shared quarantine-ledger machinery
// for BOTH projects' runners (packages/ctm/bin/run-test-suite.js,
// packages/agent/tests/run-hermetic.js). A quarantine entry lets a KNOWN-flaky test keep
// running (never silently skipped) while its failures don't fail the gate -- unlike
// the retired tests/baselines/failure-set.txt free-text baseline, every entry here is
// schema-validated, evidence-backed (tools/deflake.sh), owned, and time-boxed (`expires`).
//
// Side-effect-free except the two explicit read/write helpers -- a meta-test can drive
// every other function against an in-memory fixture object.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
// The ONE repository layout table (tools/lib-repo-layout.js). The gate's own
// project directory list, so a directory name is never typed here -- each tree's own
// project directory resolves through the same table.
const repoLayoutLib = require('./lib-repo-layout');

const REQUIRED_FIELDS = Object.freeze(['file', 'test', 'evidence', 'owner', 'created', 'expires']);
const REMOVAL_STREAK_THRESHOLD = 5;

// A ledger `test` is a test NAME. Two shapes are the runner's own MESSAGE text, never a name, and are
// refused by `validateQuarantine` below (a gate failure):
//   * a string opening with a bracketed runner tag (`[flaky-recurrence] …`, `[test-gate] …`,
//     `[privacy] …`, …) — produced by `tools/flaky-ledger-lib.js#checkRecurrence`;
//   * the recurrence message's own wording (`has recurred <N> times …`), which survives even if a
//     future producer drops the bracketed prefix.
// `(file)` — the whole-file sentinel the runner matches — carries neither shape and stays valid.
const RUNNER_MESSAGE_TEST_RE = /^\s*\[|\bhas recurred\b/;

// RELEASE ON PROOF. Two OPTIONAL entry fields are new and back-compatible:
//   release: { consecutivePasses: <int> }  -- this entry's own release threshold (default below)
//   proof:   { kind: 'deflake-seal'|'passes', runId?, passes?, runs? } -- a recorded green proof
// A six-field legacy entry has neither and keeps validating unchanged (`validateQuarantine` never read
// unknown keys). What is new is that a MALFORMED value of either field is refused LOUDLY, in this file's
// existing style (a thrown QuarantineValidationError), because a release predicate reads these values and
// must never be handed one it would misread.
const RELEASE_PASSES_DEFAULT = 3;
const RELEASE_PROOF_KINDS = Object.freeze(['deflake-seal', 'passes']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// --- OSS residue guard (design rule) ------------------------------------------
// This ledger is exported into the open-source tree, so no field may carry a personal home
// path or a deny term (the export routing registry `denyTerms`). `evidence` is already
// repo-relative (tools/deflake.sh prints a repo-relative log path); `owner` was the
// maintainer's login and normalizes to NEUTRAL_OWNER -- it labels "who to ask", and a
// per-entry personal login is not data the export can carry. Area labels pass through untouched.
//
// Kept in step with tools/platform-skips-lib.js's identical guard (the two ledgers share the
// rule but not a module -- neither lib may require the other).
const NEUTRAL_OWNER = 'maintainer';
const HOME_PATH_RE = /(?:\/Users\/|\/home\/)[A-Za-z0-9_.-]+|[A-Za-z]:\\Users\\/;

let denyTermCache = null;
function denyTermRegexes() {
  if (denyTermCache) return denyTermCache;
  let terms = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'export', 'routing.json'), 'utf8'));
    for (const [kind, list] of Object.entries(cfg.denyTerms || {})) {
      if (kind.startsWith('_') || !Array.isArray(list)) continue;
      for (const term of list) terms.push({ label: `${kind}:${term.name}`, re: new RegExp(term.re, 'i') });
    }
  } catch {
    /* expected: no routing.json beside this lib (a bare fixture checkout) -- the home-path
       rule below still applies; an unresolvable term list is not a schema failure. */
    terms = [];
  }
  denyTermCache = terms;
  return terms;
}

// null when the text is safe to export; otherwise a short reason naming what matched.
function residueReason(value) {
  if (typeof value !== 'string') return null;
  if (HOME_PATH_RE.test(value)) return 'a personal home path';
  for (const term of denyTermRegexes()) if (term.re.test(value)) return `the deny term ${term.label}`;
  return null;
}

function neutralizeOwner(owner) {
  return residueReason(owner) ? NEUTRAL_OWNER : owner;
}

class QuarantineValidationError extends Error {}

// The release-policy fields, validated loudly. Called for EVERY entry -- a legacy six-field
// entry reaches neither `if`, so it validates exactly as before.
function validateReleasePolicy(entry, i) {
  if (entry.release !== undefined) {
    if (!isPlainObject(entry.release)) {
      throw new QuarantineValidationError(`quarantine.json: entries[${i}].release must be an object`);
    }
    const { consecutivePasses } = entry.release;
    if (consecutivePasses !== undefined && (!Number.isInteger(consecutivePasses) || consecutivePasses < 1)) {
      throw new QuarantineValidationError(
        `quarantine.json: entries[${i}].release.consecutivePasses must be a positive integer, got ${JSON.stringify(consecutivePasses)}`,
      );
    }
  }
  if (entry.proof !== undefined) {
    if (!isPlainObject(entry.proof)) {
      throw new QuarantineValidationError(`quarantine.json: entries[${i}].proof must be an object`);
    }
    const { kind, runId, passes, runs } = entry.proof;
    if (!RELEASE_PROOF_KINDS.includes(kind)) {
      throw new QuarantineValidationError(
        `quarantine.json: entries[${i}].proof.kind must be one of ${RELEASE_PROOF_KINDS.join(', ')}, got ${JSON.stringify(kind)}`,
      );
    }
    if (runId !== undefined && (typeof runId !== 'string' || !runId)) {
      throw new QuarantineValidationError(`quarantine.json: entries[${i}].proof.runId must be a non-empty string`);
    }
    for (const field of ['passes', 'runs']) {
      const value = entry.proof[field];
      if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
        throw new QuarantineValidationError(`quarantine.json: entries[${i}].proof.${field} must be a positive integer, got ${JSON.stringify(value)}`);
      }
    }
    if (Number.isInteger(passes) && Number.isInteger(runs) && passes > runs) {
      throw new QuarantineValidationError(
        `quarantine.json: entries[${i}].proof.passes (${passes}) may not exceed proof.runs (${runs})`,
      );
    }
  }
}

// Throws QuarantineValidationError on ANY schema problem -- a missing field or an
// unparseable date must FAIL THE RUN. An entry past `expires` is
// NOT a schema problem: it stops being quarantined (excluded from `entries`, so the
// test's failures count again) and is listed in `expired` for the runner to report
// loudly; the nightly check (tools/flaky-report.js --nightly-check) is what fails on it.
function validateQuarantine(data, { now = new Date() } = {}) {
  if (data == null || typeof data !== 'object' || !Array.isArray(data.entries)) {
    throw new QuarantineValidationError('quarantine.json: expected { "entries": [...] }');
  }
  const active = [];
  const expired = [];
  for (const [i, entry] of data.entries.entries()) {
    if (entry == null || typeof entry !== 'object') {
      throw new QuarantineValidationError(`quarantine.json: entries[${i}] is not an object`);
    }
    for (const field of REQUIRED_FIELDS) {
      if (typeof entry[field] !== 'string' || !entry[field]) {
        throw new QuarantineValidationError(
          `quarantine.json: entries[${i}] missing required field "${field}" (schema: ${REQUIRED_FIELDS.join(', ')})`,
        );
      }
    }
    for (const field of REQUIRED_FIELDS) {
      const reason = residueReason(entry[field]);
      if (reason) throw new QuarantineValidationError(
        `quarantine.json: entries[${i}].${field} carries ${reason}; this ledger is exported (regenerate it with the lib's --write mode)`,
      );
    }
    // `test` is a test NAME, never the runner's own message text. In one gate failure an
    // automated writer wrote the flaky-recurrence MESSAGE
    // (`tools/flaky-ledger-lib.js#checkRecurrence`: `[flaky-recurrence] <file>::<title> has recurred N
    // times in the last D days`) as a row's `test`. `findQuarantineEntry` below matches an exact key or
    // `row testName.includes(entry.test)`, so that string matched nothing and the red it was meant to
    // hold stayed red on every verify. The two shapes are refused here so no writer, hand or automatic,
    // can land them; the whole-file sentinel `(file)` carries neither and stays valid.
    if (RUNNER_MESSAGE_TEST_RE.test(entry.test)) {
      throw new QuarantineValidationError(
        `quarantine.json: entries[${i}].test is the runner's message text, not a test name: ${JSON.stringify(entry.test).slice(0, 120)}`,
      );
    }
    validateReleasePolicy(entry, i);
    const expiresAt = new Date(entry.expires);
    if (Number.isNaN(expiresAt.getTime())) {
      throw new QuarantineValidationError(
        `quarantine.json: entries[${i}] ("${entry.file}" / "${entry.test}") has an unparseable expires date: ${entry.expires}`,
      );
    }
    (expiresAt.getTime() < now.getTime() ? expired : active).push(entry);
  }
  return { ...data, entries: active, expired };
}

// The expiry rule as a TOTAL predicate, for readers that run on bytes they did not validate (`git show <tip>:<ledger>` in
// `lib/landing/auto-quarantine.js`): a row quarantines its red only while `expires` is in the future. An
// ABSENT or unparseable `expires` is not a provable lapse, so such a row keeps covering here — refusing it
// is `validateQuarantine`'s job (it throws on the writer's side), never this read's.
function isExpired(entry, { now = new Date() } = {}) {
  if (entry == null || typeof entry !== 'object') return false;
  const expiresAt = new Date(entry.expires);
  if (Number.isNaN(expiresAt.getTime())) return false;
  return expiresAt.getTime() < now.getTime();
}

// The `file\ttest` keys of the rows that still COVER their red — `validateQuarantine`'s ACTIVE entries,
// keyed the way `quarantineKey` spells them. An EXPIRED row stays in the ledger but no longer
// quarantines, so a coverage question ("does this ledger already carry this red?") must not count it: a
// still-red test whose row has lapsed would otherwise never be re-quarantined and its red would hold the
// validated fence for good. TOTAL — a missing/non-array list is the empty key set.
function coverageKeys(entries, { now = new Date() } = {}) {
  const keys = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (isExpired(entry, { now })) continue;
    keys.add(quarantineKey(entry && entry.file, entry && entry.test));
  }
  return keys;
}

// The rows to write: `current` with every EXPIRED row the batch `kept` supersedes REMOVED — a renewed row
// REPLACES the lapsed row it refreshes instead of being appended beside it, so one `file\ttest` never
// appears twice. Rows the batch does not name (active or expired) are returned untouched, in place.
function supersedeEntries(current, kept, { now = new Date() } = {}) {
  const refreshed = new Set((Array.isArray(kept) ? kept : []).map((entry) => quarantineKey(entry && entry.file, entry && entry.test)));
  return (Array.isArray(current) ? current : []).filter(
    (entry) => !(refreshed.has(quarantineKey(entry && entry.file, entry && entry.test)) && isExpired(entry, { now })),
  );
}

function expiredLines(data) {
  return (data.expired || []).map((entry) => `[quarantine] EXPIRED ${entry.file} :: ${entry.test} (expired ${entry.expires}) \u2014 no longer quarantined`);
}

// Missing file = empty ledger (a project that hasn't quarantined anything yet still
// gets a valid, empty quarantine.json committed -- see the deliverable list --
// so "missing" only happens in a fixture/meta-test context).
function loadQuarantine(quarantinePath, opts) {
  let raw;
  try {
    raw = fs.readFileSync(quarantinePath, 'utf8');
  } catch {
    /* expected: no quarantine.json at this path -- treat as an empty, valid ledger. */
    return { entries: [] };
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new QuarantineValidationError(`quarantine.json: invalid JSON at ${quarantinePath}: ${err.message}`);
  }
  return validateQuarantine(data, opts);
}

function quarantineKey(file, test) {
  return `${file}\t${test}`;
}

function buildQuarantineIndex(entries) {
  const index = new Map();
  for (const entry of entries) index.set(quarantineKey(entry.file, entry.test), entry);
  return index;
}

// Exact (file, test) match, then a looser fallback: same file + the quarantine
// entry's test string is a substring of the observed failure name (node's TAP
// output sometimes prefixes/suffixes a subtest path onto the bare test() name).
function findQuarantineEntry(index, file, testName) {
  const exact = index.get(quarantineKey(file, testName));
  if (exact) return exact;
  for (const entry of index.values()) {
    if (entry.file === file && testName.includes(entry.test)) return entry;
  }
  return null;
}

// --- whole-file rows excuse every file-level failure class --------------------------------------
// A `(file)` row excuses EVERY file-level FAIL of that file in non-release mode: failing records
// (classifyRecordFacts in tools/test-process-launcher.js), a timeout kill, an exit-hang, a crash, zero
// or unattributable TAP, or a nonzero exit. `(exit-hang)` is narrower: it excuses only an exit-hang
// attempt. Release mode forbids quarantine acceptance for both. Called by the launcher's
// classifyAttempt AFTER its verdict chain; the attempt's facts (records/failed/exitHang/
// tapAttribution) are never changed -- only the verdict, plus one `excusedBy` row naming the class.
// Observed once: an automated writer's `(file)` row for tests/lint-differential.test.js
// was ignored under a terminal EXIT-HANG kill. Shared contract:
// the export layout's default-run helper#quarantineExcuseFor.
const FILE_SENTINEL = '(file)';
const EXIT_HANG_SENTINEL = '(exit-hang)';

function failureClassOf({ timedOut, postTestStall, error, records = [], tapAttribution = null, exitCode }) {
  if (timedOut) return 'timeout';
  if (postTestStall) return 'exit-hang';
  if (error) return 'error';
  if (!records.length) return 'no-records';
  if (tapAttribution !== null) return 'unattributed';
  if (exitCode !== 0) return 'exit-code';
  return 'records';
}

// Returns the verdict to use; pushes the excuse row onto `quarantined` when a whole-file row applies.
function excuseWholeFileFailure({ verdict, mode, index, relFile, exitHang, quarantined, facts }) {
  if (verdict !== 'FAIL' || mode === 'release' || !index) return verdict;
  const fileEntry = findQuarantineEntry(index, relFile, FILE_SENTINEL);
  const entry = fileEntry || (exitHang ? findQuarantineEntry(index, relFile, EXIT_HANG_SENTINEL) : null);
  if (!entry) return verdict;
  const sentinel = fileEntry ? FILE_SENTINEL : EXIT_HANG_SENTINEL;
  quarantined.push({
    file: relFile, test: sentinel, owner: entry.owner, evidence: entry.evidence, excusedBy: sentinel, failureClass: failureClassOf(facts),
  });
  return 'QUARANTINED';
}

// --- a repo-rooted run resolves a test file in its OWNING project's ledger --------
// The gate's `*-selected` phases run from the REPOSITORY ROOT (tools/test-gate.sh#
// project_phase_command's `root|shared-storage|create-memda` arm), so a test file's lookup
// key is repo-relative (`<project>/tests/x.test.js`) while its quarantine entry lives in its
// OWNING project's own ledger, keyed PROJECT-relative (`tests/x.test.js`). One exact
// `findQuarantineEntry` match then never lines up, and a real quarantine is reported FAILED.
//
// The fix is at THIS matcher boundary, not in either runner: fold every project ledger the
// RUN root CONTAINS into the run's own entry set, each entry re-prefixed by the project's
// directory relative to that run root. A run rooted INSIDE a project (ctm-unit, memda-unit,
// installer-selected, ...) contains only that project, whose relative directory is the empty
// string, so such a run is byte-identical to today's single-ledger index; a repo-rooted run
// gains exactly the project ledgers, nothing else. The project list is the gate's own layout
// table (tools/lib-repo-layout.js#projectDirs), never a hardcoded directory name.
//
// A project ledger that fails schema validation throws QuarantineValidationError, exactly as
// the run's own ledger does: a file this run executes must never be excused by a
// ledger the library could not read. `expired` entries are carried through re-prefixed so the
// one EXPIRED report names the same repo-relative path the run keys on.
function scopeQuarantineToProjects(data, { runRoot, repoRoot = path.resolve(runRoot, '..') } = {}) {
  const entries = [...(data?.entries || [])];
  const expired = [...(data?.expired || [])];
  const seen = new Set(entries.map((entry) => quarantineKey(entry.file, entry.test)));
  let dirs;
  try {
    dirs = repoLayoutLib.projectDirs(repoRoot);
  } catch {
    /* expected: this run root has no layout table (a bare fixture tree) -- the run's own
       ledger is the whole answer, exactly as before this function existed. */
    return { ...data, entries, expired };
  }
  for (const dir of Object.values(dirs)) {
    const prefix = path.relative(runRoot, path.resolve(repoRoot, dir)).split(path.sep).join('/');
    // '' (the run's own project, already loaded), '..'-escapes (not contained) and absolute
    // spellings (a different volume on Windows) are all "not this run's" -- skip them.
    if (!prefix || prefix.startsWith('..') || path.isAbsolute(prefix)) continue;
    const ledger = loadQuarantine(path.join(repoRoot, dir, 'tests', 'quarantine.json'));
    for (const entry of ledger.expired || []) expired.push({ ...entry, file: `${prefix}/${entry.file}` });
    for (const entry of ledger.entries || []) {
      const scoped = { ...entry, file: `${prefix}/${entry.file}` };
      const key = quarantineKey(scoped.file, scoped.test);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(scoped);
    }
  }
  return { ...data, entries, expired };
}

// --- Phase / lint quarantine -------------------------------------------------
// A gate PHASE (a lint/ratchet phase, never a test phase) is quarantined by an entry
// whose `file` is `phase:<phaseName>`: a whole-phase entry uses the `(phase)` sentinel
// `test`, and a single lint command inside a lint phase uses the exact cmd string the
// runner prints on its row (`[lint-parallel] FAIL <cmd>`). Both live under the ROOT
// ledger tests/quarantine.json (the gate writes them there -- see
// packages/ctm/lib/landing/auto-quarantine.js), so the `phase:` prefix is what
// keeps a phase entry from ever colliding with a test record's (file, test) key.
const PHASE_SENTINEL = '(phase)';
const PHASE_FILE_PREFIX = 'phase:';

function phaseFileFor(phaseName) {
  return `${PHASE_FILE_PREFIX}${phaseName}`;
}

function isPhaseFile(file) {
  return typeof file === 'string' && file.startsWith(PHASE_FILE_PREFIX);
}

function phaseNameFromFile(file) {
  return isPhaseFile(file) ? file.slice(PHASE_FILE_PREFIX.length) : null;
}

// EXACT match only, never findQuarantineEntry's substring fallback: a phase name is a
// closed, gate-owned token, so a fuzzy match here could excuse a phase nobody named.
// `cmd` (the lint runner's row command) selects a per-command entry; omit it for the
// whole-phase `(phase)` sentinel, which also excuses any single command in the phase.
// Returns null when nothing matches, so callers branch on truthiness.
function findPhaseQuarantine(index, phaseName, cmd) {
  if (!index || !phaseName) return null;
  const file = phaseFileFor(phaseName);
  if (cmd) {
    const exact = index.get(quarantineKey(file, cmd));
    if (exact) return exact;
  }
  return index.get(quarantineKey(file, PHASE_SENTINEL)) || null;
}

// --- Streak tracking (5-consecutive-pass streak prints a removal prompt) ---
// Streak evidence is only meaningful when a run can attribute PASSING tests to a
// specific quarantine entry -- that requires single-file TAP output (the isolated
// phase, or tools/deflake.sh's repeated single-file runs). A batched multi-file core
// group's TAP output can't be reliably split back into per-file passes, so callers
// should only call recordOutcome for single-file invocations.

function loadStreaks(streaksPath) {
  try {
    return JSON.parse(fs.readFileSync(streaksPath, 'utf8'));
  } catch {
    /* expected: no streaks file yet, or corrupt -- start fresh. This file is
       gitignored (evidence lives in quarantine.json + deflake logs, not here). */
    return {};
  }
}

function writeStreaksAtomic(streaks, streaksPath) {
  fs.mkdirSync(path.dirname(streaksPath), { recursive: true });
  const tmp = `${streaksPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(streaks, null, 2));
  fs.renameSync(tmp, streaksPath);
}

// The PERSISTENT, per-project streak store. The gate writes its streak tally into a
// THROWAWAY train worktree that it removes after the run, so a
// checkout-local `tests/.quarantine-streaks.json` can never accumulate past 1 and `releaseCandidates`
// (`RELEASE_PASSES_DEFAULT = 3`) never fires. When the gate exports a shared landing-root directory
// (`CTM_TEST_QUARANTINE_STREAKS_DIR`) the runner resolves its store HERE instead, keyed by the project's
// path relative to the repo root (a project directory, or `root` for the top-level ledger).
// One file per project, never one shared file: streak keys are `file\ttest` and collide across projects.
// `dir` is the caller's store root (the env value, or `<landing root>/quarantine-streaks`).
function persistentStreaksPath(dir, projectRel) {
  const rel = typeof projectRel === 'string' ? projectRel.replace(/\\/g, '/').replace(/^\.?\/*/, '').replace(/\/+$/, '') : '';
  return path.join(dir, rel || 'root', '.quarantine-streaks.json');
}

// tests/.quarantine-streaks.json is shared per-project, not per-process --
// two gates running the SAME project's lanes concurrently (this branch's own overlap
// groups, or two worktrees) each do their own load-mutate-write of it. A bare
// writeStreaksAtomic(streaks, path) after a long test run clobbers whatever a sibling
// process wrote in the meantime with this process's (now-stale) full snapshot. A mkdir
// lock beside the file serializes the read-modify-write; a stale lock (owner dead, or
// older than staleMs) is reaped rather than waited on forever.
const STREAKS_LOCK_STALE_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); /* deadline-exempt: acquireStreaksLock's fixed retry cadence for a host mkdir lock, not a recovery/resume deadline; bounded by the caller's own timeoutMs */ });
}

function isLockStale(lockDir, pid, staleMs) {
  try {
    const stat = fs.statSync(lockDir);
    if (Date.now() - stat.mtimeMs > staleMs) return true;
  } catch {
    /* expected: lock dir vanished between our failed mkdir and this stat -- not stale,
       just gone; the next mkdir attempt will succeed or find a fresh lock. */
    return false;
  }
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    if (owner && Number.isInteger(owner.pid) && owner.pid !== pid) {
      try {
        process.kill(owner.pid, 0);
      } catch {
        /* expected: ESRCH -- the owning pid is dead, so the lock it left is stale. */
        return true;
      }
    }
  } catch {
    /* expected: owner.json missing or mid-write by the current holder -- fall back to
       the age check above, already evaluated. */
  }
  return false;
}

// release() must never remove a lock dir whose
// owner.json no longer matches THIS acquisition's own stamp -- same rule as
// tools/test-slot-broker.js's _verifiedRemove (CRITICAL #2). Without this, a
// release() called after this holder's own stamp was reaped as stale (it ran
// past staleMs, or its pid looked dead to a racing stale-check) and the lock
// re-acquired by someone else would delete THAT new holder's live lock out
// from under them. `token` makes the stamp unique per acquisition even for
// the same pid re-acquiring in quick succession (startedAt alone is only
// millisecond-resolution).
function ownerRecordsEqual(a, b) {
  return !!a && !!b && a.pid === b.pid && a.startedAt === b.startedAt && a.token === b.token;
}

// Returns an async release() closure once the lock is held. Never waits forever: a
// stale lock (dead owner pid, or older than staleMs) is reaped and retried immediately;
// timeoutMs bounds the wait against a live, well-behaved holder.
async function acquireStreaksLock(streaksPath, { pid = process.pid, staleMs = STREAKS_LOCK_STALE_MS, retryMs = 25, timeoutMs = 5000 } = {}) {
  const lockDir = `${streaksPath}.lock`;
  fs.mkdirSync(path.dirname(streaksPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      const record = { pid, startedAt: new Date().toISOString(), token: crypto.randomBytes(8).toString('hex') };
      fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(record));
      return () => {
        try {
          const current = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
          if (!ownerRecordsEqual(current, record)) return;
        } catch {
          /* expected: owner.json already gone (reaped, or a prior release already ran) --
             nothing of ours left to remove. */
          return;
        }
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* expected: lost the race to a reaper between the re-read above and this rmSync */ }
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (isLockStale(lockDir, pid, staleMs)) {
        try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* expected: lost the reap race to a sibling */ }
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`quarantine-lib: timed out waiting for the streaks lock at ${lockDir}`);
      }
      await sleep(retryMs);
    }
  }
}

// mergeAndWriteStreaksAtomic: `touched` is ONLY the keys this run's own recordOutcome()
// calls updated (test-runner-adapter.js tracks these separately from its full in-memory
// `streaks` object, which is loaded once at start-of-run and would otherwise silently
// win a last-writer-wins race against a sibling process's own updates to OTHER keys).
async function mergeAndWriteStreaksAtomic(touched, streaksPath) {
  const keys = Object.keys(touched || {});
  if (!keys.length) return;
  const release = await acquireStreaksLock(streaksPath);
  try {
    const current = loadStreaks(streaksPath);
    for (const key of keys) current[key] = touched[key];
    writeStreaksAtomic(current, streaksPath);
  } finally {
    release();
  }
}

// Returns the new streak count. Callers check `count >= REMOVAL_STREAK_THRESHOLD` to
// print the removal prompt (kept as a caller-side check, not inside this function, so
// the "5 consecutive passes" boundary is exercised directly by a meta-test without
// needing five real spawned processes).
//
// An outcome is a PASS only when
// the case was EXECUTED. A caller may hand over the runner's own record (`{ok, skip}` / `{ok, skipped}`)
// instead of a bare boolean, and a SKIPPED/TODO record then ADDS NOTHING and RESETS NOTHING: the count
// it never earned is left exactly as it was. That is deliberate, and it is the difference between the
// two halves of "never counts as a pass" --
//   * it adds nothing, so a `# SKIP`/`# TODO` line (the runner's own quarantine excusal, or a case the
//     runner never reached) can never manufacture release credit; and
//   * it resets nothing, because a skip is not evidence about the test either way: resetting would let a
//     single skipped run silently erase passes the case genuinely earned.
// Every other non-pass (a FAIL, a QUARANTINED excusal, a file whose cases did not run) still resets the
// count to 0, exactly as before. A caller that already filtered skips out of its own record list keeps
// the earlier boolean contract byte for byte.
function recordOutcome(streaks, key, passed) {
  if (passed && typeof passed === 'object') {
    if (passed.skip || passed.skipped) return Number.isInteger(streaks[key]) ? streaks[key] : 0;
    return recordOutcome(streaks, key, passed.ok === true);
  }
  streaks[key] = passed ? (streaks[key] || 0) + 1 : 0;
  return streaks[key];
}

function removalPromptLine(entry, streakCount) {
  return `[quarantine] ${entry.file} :: ${entry.test} has passed ${streakCount} consecutive times `
    + `(owner=${entry.owner}) — consider removing it from quarantine.json`;
}

// --- Release on proof -------------------------------------------------------------------------
// The runners already COUNT consecutive passes per quarantined test (`recordOutcome`) and stopped at a
// printed prompt; this turns that count into a DECISION. Pure: no I/O, no clock, no environment -- a
// meta-test drives it against an in-memory fixture (the "side-effect-free except the two explicit
// read/write helpers" contract of this file).

// `LAND_QUARANTINE_RELEASE_PASSES` -- how many consecutive passes release an entry. Default 3, ON in
// source: only an explicit `0` turns release OFF (the `!== '0'` polarity: "Flags default ON
// in source"). A malformed value falls back to the default rather than disabling the feature by accident.
// Read per call, never cached at module scope.
function releasePassesFromEnv(env = process.env) {
  const raw = env && env.LAND_QUARANTINE_RELEASE_PASSES;
  if (raw === undefined || raw === null || String(raw).trim() === '') return RELEASE_PASSES_DEFAULT;
  const value = Number(String(raw).trim());
  return Number.isInteger(value) && value >= 0 ? value : RELEASE_PASSES_DEFAULT;
}

// The entry's own threshold wins over the caller's default (`release.consecutivePasses`); 0 or a
// non-positive value means "no release by counting" for this entry.
function releaseThresholdFor(entry, fallback) {
  if (isPlainObject(entry.release) && Number.isInteger(entry.release.consecutivePasses)) {
    return entry.release.consecutivePasses;
  }
  return Number.isInteger(fallback) && fallback > 0 ? fallback : 0;
}

// A sealed deflake campaign is the one sanctioned green proof: `tools/deflake.sh` seals a campaign
// only once EVERY one of the N attempts is a strict PASS, so a seal carries runId + passes === runs. A
// proof missing any of those is not a proof (never release on a guess).
function sealedProofOf(entry) {
  const proof = isPlainObject(entry.proof) ? entry.proof : null;
  if (!proof || proof.kind !== 'deflake-seal') return null;
  if (typeof proof.runId !== 'string' || !proof.runId) return null;
  if (!Number.isInteger(proof.passes) || !Number.isInteger(proof.runs) || proof.passes !== proof.runs) return null;
  return { reason: 'deflake_seal', runId: proof.runId, passes: proof.passes, runs: proof.runs };
}

// A `passes` proof is an ENTRY-RECORDED tally (as opposed to the streak store): release once it reaches
// the entry's own threshold.
function recordedProofOf(entry, threshold) {
  const proof = isPlainObject(entry.proof) ? entry.proof : null;
  if (!proof || proof.kind !== 'passes') return null;
  if (!Number.isInteger(proof.passes) || proof.passes < 1) return null;
  if (threshold <= 0 || proof.passes < threshold) return null;
  return { reason: 'recorded_passes', passes: proof.passes };
}

/**
 * The entries that have EARNED release, with the reason. `entries` is one project's validated
 * ledger; `streaks` is that project's `tests/.quarantine-streaks.json` (`recordOutcome`'s store).
 *
 * A missing or unparseable streak value is NOT a pass: an entry with no tally and no proof is never
 * released -- the two CTM `(exit-hang)` rows carry no pass tally and drop out here.
 *
 * @param {object[]} entries
 * @param {object} streaks `file\ttest` -> consecutive-pass count
 * @param {{passes?: number}} [options]
 * @returns {Array<{file: string, test: string, reason: string}>}
 */
function releaseCandidates(entries, streaks, { passes = RELEASE_PASSES_DEFAULT } = {}) {
  const store = isPlainObject(streaks) ? streaks : {};
  const out = [];
  for (const entry of entries || []) {
    if (!isPlainObject(entry)) continue;
    const threshold = releaseThresholdFor(entry, passes);
    const raw = store[quarantineKey(entry.file, entry.test)];
    const count = Number.isInteger(raw) && raw >= 0 ? raw : null;
    if (threshold > 0 && count !== null && count >= threshold) {
      out.push({ file: entry.file, test: entry.test, reason: 'consecutive_passes', passes: count });
      continue;
    }
    const single = sealedProofOf(entry) || recordedProofOf(entry, threshold);
    if (single) out.push({ file: entry.file, test: entry.test, ...single });
  }
  return out;
}

// --- TAP parsing (single-file scope: caller guarantees one file's output) ---
// Mirrors run-test-suite.js's parseTapFailures idiom but records EVERY test (ok and
// not ok), since streak tracking needs positive pass evidence, not just failures.
//
// A TAP line carrying a `# SKIP` (or `# TODO`) directive is
// NOT a pass. `ok 3 - name # SKIP quarantined` says the case was NOT executed -- the runner prints it
// because the case is in `quarantine.json`, or because the case was never reached -- so reading it as an
// executed pass is exactly how a skip became a released quarantine. Such a line is returned with
// `ok: false` and its directive in `skipped`, and `recordOutcome` then adds nothing. The directive group
// is the same one `tools/test-process-launcher.js#parseTapRecords` (the ONE TAP reader that already got
// this right, and the reader the runners' own receipts are built from) uses, so the two readers can
// never disagree about which lines were executed.
function parseTapAllResults(tapOutput) {
  const lines = String(tapOutput === undefined || tapOutput === null ? '' : tapOutput).split('\n');
  const results = [];
  for (const line of lines) {
    const match = line.match(/^\s*(not )?ok \d+ - (.*?)(?:\s+#\s+(SKIP|TODO)\b\s*(.*))?\s*$/i);
    if (!match) continue;
    results.push({
      name: match[2].trim(),
      ok: !match[1] && !match[3],
      skipped: match[3] ? match[3].toUpperCase() : null,
      skipReason: String(match[4] || '').trim(),
    });
  }
  return results;
}

// The ledger's one write mode: normalize every personal-looking owner to NEUTRAL_OWNER,
// re-validate (so an entry carrying a home path or a deny term can never be emitted), then
// write canonical JSON. `node tools/quarantine-lib.js --write <quarantine.json>` regenerates
// a checked-in ledger in place; a caller holding ledger data calls writeQuarantine direct.
function writeQuarantine(file, data, { now } = {}) {
  const entries = (data.entries || []).map((entry) => ({ ...entry, owner: neutralizeOwner(entry.owner) }));
  // validateQuarantine splits active/expired, so write the RAW normalized entries, not its
  // return value: an expired entry must stay in the file, it just stops quarantining.
  validateQuarantine({ ...data, entries }, { now });
  const out = { ...data, entries };
  fs.writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  return out;
}

module.exports = {
  REQUIRED_FIELDS,
  REMOVAL_STREAK_THRESHOLD,
  RELEASE_PASSES_DEFAULT,
  RELEASE_PROOF_KINDS,
  writeQuarantine,
  neutralizeOwner,
  residueReason,
  NEUTRAL_OWNER,
  QuarantineValidationError,
  validateQuarantine,
  isExpired,
  coverageKeys,
  supersedeEntries,
  expiredLines,
  loadQuarantine,
  quarantineKey,
  buildQuarantineIndex,
  findQuarantineEntry,
  excuseWholeFileFailure,
  failureClassOf,
  scopeQuarantineToProjects,
  PHASE_SENTINEL,
  PHASE_FILE_PREFIX,
  phaseFileFor,
  isPhaseFile,
  phaseNameFromFile,
  findPhaseQuarantine,
  loadStreaks,
  writeStreaksAtomic,
  persistentStreaksPath,
  acquireStreaksLock,
  mergeAndWriteStreaksAtomic,
  recordOutcome,
  removalPromptLine,
  releasePassesFromEnv,
  releaseCandidates,
  parseTapAllResults,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const index = args.indexOf('--write');
  if (index < 0 || !args[index + 1]) {
    process.stderr.write('usage: node tools/quarantine-lib.js --write <quarantine.json>\n');
    process.exitCode = 2;
  } else {
    try {
      const target = path.resolve(args[index + 1]);
      // Parsed raw, never through loadQuarantine: normalizing is exactly what a
      // residue-carrying ledger needs, and the loader's own guard would refuse it first.
      writeQuarantine(target, JSON.parse(fs.readFileSync(target, 'utf8')));
      process.stdout.write(`[quarantine] wrote ${path.relative(process.cwd(), target)}\n`);
    } catch (err) {
      process.stderr.write(`[quarantine] ${err.message}\n`);
      process.exitCode = 1;
    }
  }
}
