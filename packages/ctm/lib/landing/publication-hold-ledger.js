'use strict';

// The
// per-LANDING-ROOT hold ledger — the durable fact the RUNNER reads to decide whether a program-stamped
// job may be drawn into a train.
//
// WHY A LEDGER AND NOT THE MARKER. The queue-side freeze (lib/landing/publication-hold-queue.js) keys
// on `(submittedBy.cwd, branch)` and reads the LANE MARKER there. Two job paths have no such marker:
//   * a PROGRAM BATCH job — `bin/land.js submit --branch program-batch/<id>` run from the CTM checkout
//     by lib/program/batch-verdict.js, with no lane worktree and no marker;
//   * a FORWARDED job — the integrator's `land import` enqueues into ITS OWN root, whose lane marker
//     (if any) is the mirror's, unreachable from here.
// Both jobs DO carry a program id (the submit stamps `job.program = {id, ticketId}`), so the runner needs a
// program→hold fact that lives in the LANDING ROOT the job is queued in, not in a worktree. That is
// this file: `<landing root>/program-publication-holds.json`.
//
// WRITTEN BY CTM, READ BY THE RUNNER. CTM writes an entry on every hold write (lib/api/program-
// publication-hold.js) and seeds one at lane creation (lib/program/lane-workspace.js); the runner
// reads it once per pass. An entry is NEVER deleted: release rewrites `held:false`, so "this program is
// known here and not held" is a positive fact, distinct from "no entry at all" (which the runner reads
// as fail-closed `publication_hold_unverified` for a job that names the program).
//
// ASYNC FS ONLY. Every CTM-side caller runs on the server's single event loop, so nothing here spawns
// `git` (unlike lib/landing/state.js#landingDir, whose sync `commonDir` is fine inside the short-lived
// land CLI). `resolveLandingRoot` reimplements git's own `commondir` rule with plain `fs.promises`, so
// a lane worktree resolves to `<git common dir>/landing` — the same directory `state.landingDir`
// computes — without a child process.

const fs = require('node:fs');
const path = require('node:path');
const { renameReplace } = require('@memda/shared/platform/fs-replace'); // the platform seam's atomic replace (platform-seam-lint pattern 19)

/** The ledger's filename, inside the landing root. */
const LEDGER_FILENAME = 'program-publication-holds.json';
/** The document version. A reader treats any other value as unreadable (fail closed for known members). */
const LEDGER_VERSION = 1;
/** The document's monotonic REVISION field. Bumped on every write; a runner pass records the
 *  value it read and re-reads the document cheaply just before its take — a changed `rev` is the ONE
 *  proof that a write landed in the window between the pass's read and its draw. A document with no
 *  `rev` reads as 0 (its first write makes it 1). */
const LEDGER_REV_FIELD = 'rev';
/** `gitdir: <path>` — git's one-line pointer file a linked worktree keeps where `.git` would be. */
const GITDIR_POINTER_RE = /^gitdir:\s*(.+)$/m;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** A non-negative integer `rev`, or 0 for a document that carries none. */
function revOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** The ledger file inside `root`. */
function ledgerPath(root) {
  return path.join(String(root), LEDGER_FILENAME);
}

/**
 * One normalizer for a PARSED ledger document, shared by the async (`readHoldLedger`) and the
 * runner-side SYNC read (`lib/landing/batch-runner/parts/01-fast-path.js`), so a torn/hand-edited file
 * can never read two ways. `{ok:false}` is "cannot verify" (the runner fails closed for a known member);
 * `{ok:true, programs:{}, rev:0}` is a readable, empty ledger.
 *
 * @param {unknown} parsed
 * @returns {{ok:boolean, programs:object, rev:number}}
 */
function ledgerDocument(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, programs: {}, rev: 0 };
  if (parsed.version !== undefined && parsed.version !== LEDGER_VERSION) return { ok: false, programs: {}, rev: 0 };
  const programs = parsed.programs && typeof parsed.programs === 'object' && !Array.isArray(parsed.programs)
    ? parsed.programs
    : {};
  return { ok: true, programs, rev: revOf(parsed[LEDGER_REV_FIELD]) };
}

/**
 * The landing root the checkout at `cwd` belongs to — `path.join(<git common dir>, 'landing')`, the
 * value `lib/landing/state.js#landingDir` computes, resolved with ASYNC fs only (no `git` spawn):
 *   * `<cwd>/.git` a directory → that IS the git dir (a main checkout);
 *   * `<cwd>/.git` a `gitdir: <path>` file → a linked worktree;
 *   * a linked worktree's git dir carries git's own `commondir` file naming the common dir (often
 *     `../..`), which is the directory the landing root lives under.
 * `null` when `cwd` is not a checkout, so a caller skips a lane it cannot place.
 *
 * @param {string} cwd
 * @returns {Promise<string|null>}
 */
async function resolveLandingRoot(cwd) {
  if (!nonEmptyString(cwd)) return null;
  const dotGit = path.join(cwd, '.git');
  let stats;
  try {
    stats = await fs.promises.stat(dotGit);
  } catch {
    /* expected: not a checkout (or no permission) — the caller has no landing root to write */
    return null;
  }
  let gitDir;
  if (stats.isDirectory()) {
    gitDir = dotGit;
  } else if (stats.isFile()) {
    let raw = '';
    try {
      raw = await fs.promises.readFile(dotGit, 'utf8');
    } catch {
      /* expected: an unreadable pointer file — no landing root */
      return null;
    }
    const match = GITDIR_POINTER_RE.exec(raw);
    if (!match || !nonEmptyString(match[1])) return null;
    gitDir = path.resolve(cwd, match[1].trim());
  } else {
    return null;
  }
  let common = gitDir;
  try {
    const raw = await fs.promises.readFile(path.join(gitDir, 'commondir'), 'utf8');
    if (nonEmptyString(raw)) common = path.resolve(gitDir, raw.trim());
  } catch {
    /* expected: no `commondir` file — this git dir IS the common dir (a main checkout) */
  }
  return path.join(common, 'landing');
}

/**
 * The ledger of a landing root, as `{ok, programs, rev}`.
 *   * `ok:true, programs:{...}` — the file parsed (a MISSING file is a readable, empty ledger);
 *   * `ok:false, programs:{}` — unreadable (I/O error) or unparsable. The runner reads `ok !== true`
 *     as "cannot verify", never as "not held" (fail-closed for known program members).
 *
 * This adds `rev`: the document's monotonic revision (0 for a document that carries none).
 *
 * @param {string} root the landing root (`lib/landing/state.js#landingDir`)
 * @returns {Promise<{ok:boolean, programs:object, rev:number}>}
 */
async function readHoldLedger(root) {
  if (!nonEmptyString(root)) return { ok: false, programs: {}, rev: 0 };
  let raw;
  try {
    raw = await fs.promises.readFile(ledgerPath(root), 'utf8');
  } catch (error) {
    // A file that is not there is a valid, empty ledger; any OTHER read failure is unreadable.
    if (error && error.code === 'ENOENT') return { ok: true, programs: {}, rev: 0 };
    return { ok: false, programs: {}, rev: 0 };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    /* expected: a torn/hand-edited ledger is unreadable — fail closed for a known program member */
    return { ok: false, programs: {}, rev: 0 };
  }
  return ledgerDocument(parsed);
}

/** One entry, coerced to its declared shape. Never throws (a hand-edited row reads as `held:false`). */
function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  return {
    held: entry.held === true,
    at: entry.at === undefined || entry.at === null ? null : String(entry.at),
    reason: entry.reason === undefined || entry.reason === null ? '' : String(entry.reason),
    writtenAt: entry.writtenAt === undefined || entry.writtenAt === null ? null : String(entry.writtenAt),
    by: entry.by === undefined || entry.by === null ? '' : String(entry.by),
    // The box that OWNS this program's hold (`home`). `''` is "unbound" — an entry written
    // by a box that did not know its own id (an un-identified clone), which any writer may then claim.
    home: entry.home === undefined || entry.home === null ? '' : String(entry.home),
  };
}

/** The current document's `{programs, rev}` — a torn/missing file merges from empty (REPORTed), and
 *  its revision restarts at 0. A copy of the `programs` map (never the parsed object's own). */
async function readProgramsMap(file) {
  let parsed;
  try {
    parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    /* expected: no ledger yet, or one this writer cannot merge from — start fresh rather than throw */
    return { programs: {}, rev: 0 };
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== undefined && parsed.version !== LEDGER_VERSION) {
    return { programs: {}, rev: 0 };
  }
  return {
    programs: parsed.programs && typeof parsed.programs === 'object' && !Array.isArray(parsed.programs)
      ? { ...parsed.programs }
      : {},
    rev: revOf(parsed[LEDGER_REV_FIELD]),
  };
}

/**
 * Write `programId`'s entry into `root`'s ledger, MERGING by program id (every other
 * program's entry is kept). Atomic (tmp + rename, same filesystem), and async only, so it is safe on
 * CTM's event loop. Release is a rewrite with `held:false`, never a delete.
 *
 * (`home` binding): a program's hold belongs to ONE box — its HOME. `deps.home` stamps that
 * id onto the entry (a local writer stamping its own box id), and `deps.requireHome` REFUSES a write
 * whose home is already a DIFFERENT box: `{ok:false, error:'hold_home_mismatch'}` and the entry is
 * left exactly as it was. An entry whose home is `''` (unbound) is claimable by any writer, so an
 * un-identified clone never locks a program out of its own hold.
 *
 * @param {string} root the landing root
 * @param {string} programId
 * @param {{held?:boolean, at?:string|null, reason?:string, writtenAt?:string, by?:string, home?:string}} entry
 * @param {{now?:Function, home?:string, requireHome?:string}} [deps] injectable clock (tests) and the
 *   home binding above
 * @returns {Promise<{ok:boolean, path:string|null, entry:object|null, rev?:number, error?:string,
 *   home?:string}>} `rev` is the document's NEW revision (the previous one + 1) on success.
 */
async function writeHoldEntry(root, programId, entry, deps = {}) {
  const id = nonEmptyString(programId) ? String(programId).trim() : '';
  if (!nonEmptyString(root) || !id) return { ok: false, path: null, entry: null };
  const file = ledgerPath(root);
  const current = await readProgramsMap(file);
  const programs = current.programs;
  const nextRev = current.rev + 1;
  // A different box may not overwrite a program this box does not own. The check is on the
  // EXISTING row, so a first write (or one into an unbound row) always succeeds.
  const requireHome = nonEmptyString(deps.requireHome) ? String(deps.requireHome).trim() : '';
  const existing = normalizeEntry(programs[id]);
  if (requireHome && existing && nonEmptyString(existing.home) && existing.home !== requireHome) {
    return { ok: false, path: file, entry: null, error: 'hold_home_mismatch', home: existing.home };
  }
  const nowMs = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  const writtenAt = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  const normalized = normalizeEntry(entry) || { held: false, at: null, reason: '', writtenAt: null, by: '', home: '' };
  if (!normalized.writtenAt) normalized.writtenAt = writtenAt;
  // The home is the writer's own box id when it names one; otherwise the entry keeps whatever home it
  // carried (a forward relays the sender's home verbatim).
  if (nonEmptyString(deps.home)) normalized.home = String(deps.home).trim();
  programs[id] = normalized;
  const payload = { version: LEDGER_VERSION, [LEDGER_REV_FIELD]: nextRev, programs };
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  // The rename COMPLETING is the write's acknowledgement — the `hold` stage's exit 0 is only
  // reported after this line resolves (`lib/landing/forward-op.js` stage `hold`).
  await renameReplace(tmp, file);
  return { ok: true, path: file, entry: normalized, rev: nextRev };
}

module.exports = {
  LEDGER_FILENAME,
  LEDGER_VERSION,
  LEDGER_REV_FIELD,
  ledgerPath,
  ledgerDocument,
  resolveLandingRoot,
  readHoldLedger,
  writeHoldEntry,
};
