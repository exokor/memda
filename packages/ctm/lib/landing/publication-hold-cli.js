'use strict';

// The
// CLI-side publication-hold guard — the second belt, run by `bin/land.js` and `lib/landing/resolve-cli.js`
// in the SAME process as `land submit` / `land resolve`, before either enqueues a job.
//
// WHY BOTH LAYERS. The server guard (lib/program/landing-publication-guard.js) refuses an MCP/Memda
// submit at the route. A `land submit` typed by a human, a hook or a script never passes through the
// route, so it is refused here instead — same rule, same refusal code, same sentence. The CLI accepts an
// admitted submit ONLY from the server layer: the server proves the grant and hands its verdict down as
// the `CTM_LANDING_PUBLICATION_ADMISSION` env pair, which this module believes only when it parses
// and names the SAME program the lane marker does.
//
// WHERE THE FACTS COME FROM. Everything here is read from the LANE MARKER the lane's own worktree git dir
// carries (`<git dir>/ctm-program-lane.json`, written by lib/program/lane-marker.js, mirrored by the hold
// route and by lane creation) — no hub call, no db, no port. The read is ASYNC fs (`fs.promises`): this
// module runs in the CLI's own short-lived process, and although a bare `readFileSync` there is harmless,
// bin/main-thread-lint.js forbids that spelling anywhere under lib/ (a sync file site needs an owner
// ledger entry), so the async form keeps the ratchet green without a new exemption.
//
// THE ASYMMETRY IS THE POINT. Like the push guard and tools/program-precheck-mode.js, a missing /
// unreadable / branch-mismatched marker is a PASS, not a refusal: a plain checkout outside a program lane
// must submit exactly as it did before. Only a marker that really names THIS branch, with
// `publicationHold.held === true`, and a queue that really auto-publishes, can refuse.

const fs = require('node:fs');
const path = require('node:path');

const { publicationHoldEnabled, NEXT_STEP } = require('../program/publication-hold');
const { landingError, currentBranch } = require('./git');
const { strFlag } = require('../env-flags');

/** The marker's filename, inside the per-worktree git dir. Mirrored in lib/program/lane-marker.js. */
const MARKER_FILENAME = 'ctm-program-lane.json';
/** `gitdir: <path>` — git's one-line pointer file a linked worktree keeps where `.git` would be. */
const GITDIR_POINTER_RE = /^gitdir:\s*(.+)$/m;
/** The env pair the server hands its `land submit` child. */
const ADMISSION_ENV = 'CTM_LANDING_PUBLICATION_ADMISSION';
// The env pair a PROGRAM BATCH's landing submit hands its own `land submit` child — the
// program id the batch row carries, JSON `{"id": "<programId>"}`. A batch job runs from the CTM
// checkout with no lane marker, so this is the only program identity its submit can name.
const PROGRAM_ENV = 'CTM_LANDING_PROGRAM';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * The git dir of the checkout at `cwd`, resolved with plain ASYNC fs (no subprocess) — the exact rule
 * lib/program/lane-marker.js#resolveWorktreeGitDir applies on the writer side (`<cwd>/.git` is either
 * the git dir itself, or a `gitdir: <path>` pointer file). `null` when it is neither, which the caller
 * reads as "no marker here".
 *
 * @param {string} cwd
 * @returns {Promise<string|null>}
 */
async function resolveWorktreeGitDir(cwd) {
  const dotGit = path.join(cwd, '.git');
  let stats;
  try {
    stats = await fs.promises.stat(dotGit);
  } catch {
    /* expected: not a checkout (or no permission) — no marker, so the caller passes */
    return null;
  }
  if (stats.isDirectory()) return dotGit;
  if (stats.isFile()) {
    let raw = '';
    try {
      raw = await fs.promises.readFile(dotGit, 'utf8');
    } catch {
      /* expected: an unreadable pointer file — no marker */
      return null;
    }
    const match = GITDIR_POINTER_RE.exec(raw);
    const target = match ? match[1].trim() : '';
    if (!target) return null;
    return path.resolve(cwd, target);
  }
  return null;
}

/**
 * The hold the checkout at `cwd` is under, read from its lane marker — `{programId, ticketId,
 * branch, held, publicationHold}` — or `null` when there is no marker, it is unreadable, it is
 * incomplete, or it does not name `branch`.
 *
 * `branch` is the branch being submitted (its caller already resolved it); when omitted, this resolves it
 * with the one sync branch reader. A marker that names a DIFFERENT branch is not believed (the same
 * stale-marker rule tools/program-precheck-mode.js applies), so a leftover marker can never hold an
 * unrelated branch.
 *
 * @param {string} cwd
 * @param {string} [branch] the branch being submitted
 * @returns {Promise<{programId:string, ticketId:string, branch:string, held:boolean,
 *   publicationHold:object|null}|null>}
 */
async function laneHoldOf(cwd, branch) {
  let wantBranch = nonEmptyString(branch) ? String(branch).trim() : '';
  if (!wantBranch) {
    let resolved = null;
    try {
      resolved = currentBranch(cwd);
    } catch {
      /* expected: not a git checkout — no marker to believe */
      return null;
    }
    wantBranch = resolved ? String(resolved) : '';
  }
  if (!wantBranch) return null;

  const gitDir = await resolveWorktreeGitDir(cwd);
  if (!gitDir) return null;
  let marker = null;
  try {
    marker = JSON.parse(await fs.promises.readFile(path.join(gitDir, MARKER_FILENAME), 'utf8'));
  } catch {
    /* expected: no marker / unparsable marker — the caller passes (the fail-safe direction) */
    return null;
  }
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  if (String(marker.branch || '') !== wantBranch) return null;
  const programId = nonEmptyString(marker.programId) ? String(marker.programId).trim() : '';
  const ticketId = nonEmptyString(marker.ticketId) ? String(marker.ticketId).trim() : '';
  if (!programId || !ticketId) return null;

  const publicationHold = marker.publicationHold && typeof marker.publicationHold === 'object' && !Array.isArray(marker.publicationHold)
    ? marker.publicationHold
    : null;
  return {
    programId,
    ticketId,
    branch: wantBranch,
    held: !!(publicationHold && publicationHold.held === true),
    publicationHold,
  };
}

/**
 * The server's admission, parsed from the env pair it handed this child. Read through
 * lib/env-flags.js (the one flag reader) rather than raw, so the flag-read ratchet needs no baseline
 * entry; the `env` argument exists so a caller (and a unit test) can hand its own environment.
 *
 * @param {NodeJS.ProcessEnv|object} [env]
 * @returns {{kind:string, grantId:string|null, standing:boolean, programId:string}|null}
 */
function admissionFromEnv(env) {
  const raw = env && env[ADMISSION_ENV] !== undefined ? env[ADMISSION_ENV] : strFlag(ADMISSION_ENV);
  if (!nonEmptyString(raw)) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    /* expected: a malformed admission is no admission — the caller refuses as an unadmitted held lane */
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.kind !== 'grant') return null;
  const programId = nonEmptyString(parsed.programId) ? String(parsed.programId).trim() : '';
  if (!programId) return null;
  return {
    kind: 'grant',
    grantId: nonEmptyString(parsed.grantId) ? String(parsed.grantId) : null,
    standing: parsed.standing === true,
    programId,
  };
}

/** The program a lane marker names, as the record's `program` field (`{id, ticketId}`). */
function programOfLane(lane) {
  return { id: String(lane.programId), ticketId: String(lane.ticketId) };
}

/**
 * The program a `program-batch/<id>` landing submit names through its ENV (`CTM_LANDING_
 * PROGRAM`, JSON `{"id": "<programId>"}`), or `null`. Read through lib/env-flags.js's `strFlag` (the
 * one flag reader; tools/flag-lint.js) unless a caller hands its own environment. Trusting this is safe:
 * a stamp can only make a job MORE restricted (the runner consults the ledger only for stamped jobs),
 * never admit one.
 *
 * @param {NodeJS.ProcessEnv|object} [env]
 * @returns {{id:string, ticketId:string}|null}
 */
function programFromEnv(env) {
  const raw = env && env[PROGRAM_ENV] !== undefined ? env[PROGRAM_ENV] : strFlag(PROGRAM_ENV);
  if (!nonEmptyString(raw)) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    /* expected: a malformed stamp is no stamp — the job is simply not program-stamped */
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const id = nonEmptyString(parsed.id) ? String(parsed.id).trim() : '';
  if (!id) return null;
  const ticketId = nonEmptyString(parsed.ticketId) ? String(parsed.ticketId).trim() : '';
  return { id, ticketId };
}

/** The refusal text — program, `<publish.remote>/<publish.branch>` target and the next step. */
function refusalMessage(programId, publish) {
  const remote = publish && publish.remote ? String(publish.remote) : '';
  const branch = publish && publish.branch ? String(publish.branch) : '';
  const target = remote || branch ? `${remote}/${branch}` : 'the configured publish target';
  return `Program ${programId || '(unknown)'} is under a publication hold; publishing to ${target} needs the owner's grant. ${NEXT_STEP}`;
}

/**
 * Refuse a held lane's submit, or admit it — and, in every non-refusing case,
 * hand back the PROGRAM the job should be STAMPED with (`job.program = {id, ticketId}`), read
 * from the lane marker, else from the `CTM_LANDING_PROGRAM` env a program batch sets. Returns
 * `null` when the submit names no program at all (flag off); otherwise `{program, admission?}` where
 * `admission` is present only when the server admitted it. Throws the typed
 * `landingError('program_publication_held', …)` for a held, unadmitted lane.
 *
 * @param {{cwd:string, branch?:string, config?:object, env?:object}} args
 * @returns {Promise<{program:{id:string, ticketId:string},
 *   admission?:{kind:'grant', grantId:string|null, standing:boolean, programId:string, at:string}}|null>}
 * @throws {Error} landingError('program_publication_held', …)
 */
async function assertNotPublicationHeld({ cwd, branch, config, env } = {}) {
  if (!publicationHoldEnabled()) return null;
  const lane = await laneHoldOf(cwd, branch);
  // The marker wins; the batch env is the fallback when there is no marker naming this branch.
  const program = lane ? programOfLane(lane) : programFromEnv(env);
  if (!lane || !lane.held) return program ? { program } : null;
  const publish = config && typeof config === 'object' ? config.publish : null;
  if (!publish || publish.auto !== true) return program ? { program } : null;

  // Accepted ONLY from the server layer, and only when it names this same program.
  const admission = admissionFromEnv(env);
  if (admission && admission.programId === lane.programId) {
    return { admission: { ...admission, at: new Date().toISOString() }, program };
  }
  throw landingError('program_publication_held', refusalMessage(lane.programId, publish), {
    programId: lane.programId,
    next_step: NEXT_STEP,
  });
}

module.exports = {
  laneHoldOf,
  assertNotPublicationHeld,
  resolveWorktreeGitDir,
  admissionFromEnv,
  programFromEnv,
  MARKER_FILENAME,
  ADMISSION_ENV,
  PROGRAM_ENV,
};
