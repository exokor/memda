'use strict';
const S = require('../state');
const codeRed = require('./01-code-red');
// The release-close reads the ledgers through `fix-request.js`'s ONE at-revision
// reader, reached through the split entry's `S` and reading the VALIDATED TIP, never
// the working checkout — `tools/lib-repo-layout.js#projectDirs` discovers every ledger, no project dir is
// spelled here, and the destination ledgers are read through `fix-landed.js#quarantineReaderAt`.
// The fixer CLAIM (atomic single-flight) and the ended-session FINALIZER, each
// in its own module so this part fits its file-size ceiling.
const fixerSpawnGuard = require('../../landing/fixer-spawn-guard');
const fixerSessionEnd = require('../../landing/fixer-session-end');
//  (fixture-remint): the consumer-side defer of a `quarantine_fix` whose row is not live at the
// landing target — an OLD checkout's re-mint the release close cannot retire yet (see the module).
const quarantineTargetDefer = require('../../landing/quarantine-target-defer');
// the landing-writer gate asks the ONE instance-role resolver (test/dev/primary/installed/
// unknown) rather than re-deriving it — the same positive signal the CLI sandbox path already trusts.
const { resolveInstanceRole } = require('../../instance-role');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { linkDir } = require('@memda/shared/platform/link-primitives.js'); // POSIX symlink / win32 junction choice
// File-size split: the pass helpers and the ancestry/memo readers moved out of this file — it sits
// at its `lint/file-size.config.json` ceiling — into the plain sibling module `./04-pass-helpers`
// (the `03-transient-spawn.js` precedent). Nothing changed in the move: this part still exports the
// same names with the same values, so `init/01.js` and every caller are untouched.
const helpers = require('./04-pass-helpers');
const {
  isAncestor, isAncestorMemo, _resetAncestryMemoForTests, _ancestryMemoSizeForTests,
  utcDayOf, spawnsTodayOf, lastSpawnAtOf,
  fixerLiveness, nudgeIdleFixer, plannerFacts, reportCapDefer, deliverOverdueEscalations,
  landedPassDeps, releasedCloseDeps, closeReleasedQuarantineRequests, readClaimFactsForPass,
} = helpers;
const DEFAULT_AGENT = 'claude';
const BASE_REF = 'main';
const DEFAULT_INTERVAL_MS = 30000;
const JOB_ID_RE = /^[A-Za-z0-9_-]+$/;
const JOB_FILE_SUFFIX = '.json';
const AUTO_CLOSE_MAX = 20;
// The request kind a fence advance must never retire (its own advance IS the quarantine landing).
const QUARANTINE_FIX_KIND = 'quarantine_fix';



/**
 * The fence's own state — `<landing root>/fence-state.json` — read ONCE,
 * ASYNCHRONOUSLY (CTM's main thread), as the two facts the tick needs from it:
 *
 *   `validated`   the tip the verifier proved clean (nothing was validated yet → `''`), which
 *                 `closeAdvancedRequests` compares against;
 *   `lastVerdict` `'PASS'`/`'FAIL'`/… of the newest verifier observation (`''` when unrecorded), which is
 *                 what makes the pass a CODE RED — `fenceRed = lastVerdict === 'FAIL'`.
 *
 * A missing/torn/unwritten file is `{validated:'', lastVerdict:''}`: nothing has been validated yet
 * (which closes nothing) and no verdict is red (a torn file must never be read as a red main — a false
 * red would only ever spend an extra over-cap spawn, but the safe direction is still "not red").
 * @param {string} root the landing root
 * @returns {Promise<{validated: string, lastVerdict: string}>}
 */
async function readFenceFacts(root) {
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(root, 'fence-state.json'), 'utf8'));
    return {
      validated: parsed && typeof parsed.validated === 'string' ? parsed.validated : '',
      lastVerdict: parsed && typeof parsed.lastVerdict === 'string' ? parsed.lastVerdict : '',
    };
  } catch (error) {
    /* expected: the fence has not advanced in this repository yet (or the file is mid-rename) — there
       is no validated tip to compare against (which closes nothing) and no verdict to call red */
    void error;
    return { validated: '', lastVerdict: '' };
  }
}

/**
 * The fence's own validated tip — `<landing root>/fence-state.json#validated`. Kept as its own
 * name because it has its own callers; it is the SAME read `readFenceFacts` does (one parse, one home).
 * @param {string} root the landing root
 * @returns {Promise<string>}
 */
async function readValidatedTip(root) {
  return (await readFenceFacts(root)).validated;
}

/**
 * The node_modules symlinks a fresh fix worktree needs — one per project directory that has
 * a `node_modules` in the MAIN checkout, plus the checkout root's own. Derived from `projectDirs()`, so
 * no directory name is spelled here.
 * @param {string} repoRoot the main checkout the tick was created with
 * @returns {string[]} repo-relative paths, e.g. `packages/ctm/node_modules`
 */
function nodeModulesLinks(repoRoot) {
  const links = [];
  for (const dir of Object.values(codeRed.projectDirs(repoRoot))) {
    if (!dir || dir === '.') continue;
    links.push(`${dir}/node_modules`);
  }
  links.push('node_modules');
  return links;
}

/** `fs.promises.stat`, as a boolean: an absent path is `false`, never a throw. */
async function isDirectory(target) {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch (error) {
    /* expected: the path does not exist (or is a dangling symlink) — "not a directory" is the answer */
    void error;
    return false;
  }
}

/**
 * Give a fresh fix workspace the main checkout's dependencies as SYMLINKS —
 * for each `node_modules` the main checkout has and the workspace does not. A failure is REPORTed and
 * never stops the spawn (a missing link only makes the session slower; it can create one itself, and
 * the brief tells it how).
 * @param {string} repoRoot the main checkout
 * @param {string} workspace the fresh worktree's path
 * @param {(line: string) => void} warn the REPORT sink
 * @returns {Promise<string[]>} the repo-relative links created
 */
async function linkNodeModules(repoRoot, workspace, warn) {
  const created = [];
  if (!repoRoot || !workspace) return created;
  for (const rel of nodeModulesLinks(repoRoot)) {
    const source = path.join(repoRoot, rel);
    const target = path.join(workspace, rel);
    try {
      if (!(await isDirectory(source))) continue;
      if (await isDirectory(target)) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      linkDir(source, target);
      created.push(rel);
    } catch (error) {
      // REPORT: a link that could not be made is a slow session, never a failed spawn.
      warn(`[landing-fix-sessions] node_modules symlink ${rel} skipped: ${codeRed.messageOf(error)}`);
    }
  }
  return created;
}

/**
 * The attempt number this cluster's spawn carries — one past the highest attempt any request in
 * it has already been through. PURE.
 *
 * `request.attempts` is NOT the whole story. A REOPEN (`writeFixRequest`) moves
 * the closed record's `attempts[]` into `history[]` and starts a fresh, empty `attempts[]`, so a
 * request that had already spent attempt 1 answered attempt 1 again — the same worktree and branch name
 * as the earlier attempt, whose branch was still on disk (already merged into main), which is exactly
 * how `git branch -m fix/red-<id>-a1` came to fail on every 30 s pass. A history entry's own
 * `attempts[]` therefore counts too: the number may only ever move FORWARD.
 */
function attemptForCluster(cluster) {
  let highest = 0;
  const consider = (attempts) => {
    for (const attempt of Array.isArray(attempts) ? attempts : []) {
      const number = Number(attempt && attempt.attempt);
      if (Number.isFinite(number) && number > highest) highest = number;
    }
  };
  for (const request of Array.isArray(cluster) ? cluster : []) {
    if (!request) continue;
    consider(request.attempts);
    for (const entry of Array.isArray(request.history) ? request.history : []) {
      consider(entry && entry.attempts);
    }
  }
  return highest + 1;
}

// The in-memory twin of `fixRequest.recordAttempt`, so the REST of this pass (planFixer's filters) sees
// the record the writer just produced without a second read: it IS the writer's own stamping rule
// (`fixRequest.stampAttempt`), never a second copy of it — a twin that drifted would make the record
// this pass plans on differ from the record the next pass reads from disk.
function applyAttemptLocally(record, entry) {
  if (!record) return;
  S.fixRequest.stampAttempt(record, entry || {});
}

/**
 * Amendment: the reconcile's `readLive` — `fix-landed.js#quarantineReaderAtTarget` bound
 * to the repository's LANDING TARGET branch (`.ctm.json`'s `landing.target`, else the main/master probe),
 * never a hardcoded `main`: a repo whose target is `trunk` must reconcile against `trunk`.
 *
 * The reader is built ONCE per `createFixSessionTick` call and this factory's closure holds it, so the
 * policy cache survives every 30 s pass — `landingRoot()` is itself memoised, so the `root` it is handed
 * cannot move. Module-level (like this file's other helpers) so `createFixSessionTick` keeps its own-line
 * budget.
 *
 * @param {string} repoRoot the checkout the git reads run in (and where `.ctm.json` lives)
 * @param {(args: string[], o: {cwd: string}) => Promise<string>} runGit the injected async git
 * @param {(() => Promise<string>)|null} readTarget the test seam; production passes null
 * @param {object} logger the REPORT sink for an unresolvable target (`fix-landed.js`)
 * @returns {(root: string) => Function} the tick's `readLive`
 */
function liveLedgerReaderFactory(repoRoot, runGit, readTarget, logger) {
  let reader = null;
  return (root) => {
    if (!reader) reader = S.fixLanded.quarantineReaderAtTarget(root, repoRoot, runGit, { readTarget, logger });
    return reader;
  };
}

/**
 * THE queue-owned red fixer tick.
 *
 * @param {{repoRoot?: string, effects?: object, notifier?: object, attention?: object,
 *          intervalMs?: number, setIntervalImpl?: Function, clearIntervalImpl?: Function,
 *          now?: Function}} options
 *   repoRoot          the checkout whose `<git common dir>/landing/fix-requests/` is read
 *   effects           the fleet resolver's effects (`prepareWorkspace`, `resolvePick`, `createSession`,
 *                     `sessionAlive`, `sessionIdle`, `sessionSpend`, `closeSession`, `nudgeSession`) — the
 *                     SAME object lib/api/fleet.js hands the resolver tick. An OPTIONAL `removeWorkspace({repoRoot,
 *                     cwd, branch, baseRef})` overrides the built-in rollback (a runGit-shaped
 *                     worktree removal + branch delete); production wires nothing and gets the built-in
 *   notifier          `{ codeRed(request), escalated(requests, reason, waiting) }` (see createCodeRedNotifier)
 *   ledger            the one-off attempt ledger (lib/oneoff/ledger.js); production wiring passes it
 *   attention         accepted for wiring symmetry; the owner-visible half is `land status` and the push
 *   now               the clock (ms epoch), so the tick stamps ISO instants from one source
 *   runGit            the async git runner (`(args, {cwd}) -> stdout`) used for the one
 *                     `rev-parse --git-common-dir`; production omits it (runGitAsync), a test injects
 *                     a recorder so the suite spawns no git and no child process
 *   readLandingTarget `() => Promise<string>`, the branch the reconcile reads the ledgers
 *                     at. Production omits it — the reader resolves it from `<repoRoot>/.ctm.json`'s
 *                     `landing.target` (`readLandingPolicy`), falling back to `resolveMainBranchAsync`.
 * @returns {{start: Function, stop: Function, tick: Function}}
 */
/**
 * Across processes: a /ctm-dev instance resolves its repo root to a worktree of the SAME repository,
 * so it would read the SAME `<common>/landing/fix-requests/` as the primary. Its session map does not
 * hold the primary's fixer, so it would read that fixer as `gone`, fail its attempt and spawn a second
 * one. The fixer is therefore armed only on a non-dev instance (the rule fleet-hub#isFleetLeader uses).
 *
 * Only the
 * INTEGRATOR consumes landing work. `role` is this box's landing role — `lib/landing/integrator.js#role`
 * over `.ctm.json#landing.integrator` and local git config `landing.boxId` — read ONCE at arm time by
 * `lib/api/fleet.js` (one `git config`, never a per-tick probe). A MIRROR arms neither the fixer nor the
 * reaper: its own copy of the red is not its work, and its open requests are closed
 * `not_integrator:<integrator box id>` by `closeMirrorRequests` instead (arm time, exactly once).
 * No role passed (an older caller, a unit test) keeps the earlier answer — every box qualifies.
 *
 *  (the stale-worktree re-mint): the writers also require a POSITIVE INSTANCE role. A
 * test-booted CTM server's repoRoot is the checkout itself (`lib/api/fleet.js` `DEFAULT_REPO_ROOT`), so
 * its `<git common dir>/landing` IS the REAL shared store — a stale worktree's fixture-booted server
 * re-minted real `quarantine_fix` requests from its own stale ledger. Only a `primary`/`installed`
 * instance (or an `unknown` one that opted in with `CTM_LANDING_WRITER=1`) may write that store; a
 * `test`/`dev` instance never may. `instanceRole` defaults to `resolveInstanceRole()` from this
 * process's env, so a new or forgotten caller on a test server is refused (fail closed).
 *
 * @param {string} [instanceTag] defaults to CTM_INSTANCE_TAG
 * @param {{role?: {role?: string, integrator?: string|null, boxId?: string|null, configured?: boolean}|null, instanceRole?: string}} [options]
 * @returns {boolean}
 */
function fixTickArmable(instanceTag = S.strFlag('CTM_INSTANCE_TAG', ''), { role = null, instanceRole = undefined } = {}) {
  if (role && role.role === 'mirror') return false;
  if (S.isDevInstanceTag(instanceTag)) return false;
  const resolved = instanceRole === undefined ? resolveInstanceRole().role : instanceRole;
  return isLandingWriterRole(resolved);
}

// The instance roles that may own the shared landing store (`<git common dir>/landing/`). `test` and
// `dev` are deliberately absent: a test/dev CTM server shares the primary's landing root (its repoRoot
// is the checkout itself), so arming a writer there mints, closes and pushes REAL landing state.
const LANDING_WRITER_ROLES = Object.freeze(new Set(['primary', 'installed']));

/**
 * The role half of the landing-writer gate, as ONE predicate: `true` iff an instance with this INSTANCE
 * role (lib/instance-role.js#resolveInstanceRole's answer) may own the shared landing store. `primary`
 * and `installed` always; `unknown` only with the ONE explicit opt-in `CTM_LANDING_WRITER=1` (a real
 * primary whose data dir is non-canonical); `test`/`dev` NEVER — the opt-in cannot arm them. Fail closed
 * on anything else, including `undefined`.
 * @param {string} [role]
 * @returns {boolean}
 */
function isLandingWriterRole(role) {
  if (LANDING_WRITER_ROLES.has(role)) return true;
  return role === 'unknown' && S.boolFlag('CTM_LANDING_WRITER', false);
}

/**
 * The MIRROR half of the integrator gate — every
 * OPEN fix request in THIS box's landing root is closed once, with reason `not_integrator:<integrator>`,
 * when the box learns it is a mirror. The red stays the integrator's to fix: its own post-merge verifier
 * raises its own request over the merged tree, so nothing here spawns, stamps or
 * escalates. The attempt a mirror's request had is ended by the reaper's step (all its work keys
 * are closed) — deliberately NOT here, so there is one ender.
 *
 * IDEMPOTENT: `closeFixRequest` refuses an already-closed record (`already_closed`), so a second arm (a
 * CTM restart, a re-configure, a second call in one process) closes nothing more and writes nothing. One
 * line is logged with the count.
 *
 * @param {{repoRoot?: string, integrator?: string, runGit?: Function, logger?: object, at?: string}} options
 *   repoRoot    the checkout whose `<git common dir>/landing/fix-requests/` is closed
 *   integrator  the configured integrator box id — the reason string's suffix (never a machine name)
 *   runGit      the async git runner used for the one `rev-parse --git-common-dir`; production omits it
 *   logger      the log sink (production console); injected so the suite can assert the one line
 * @returns {Promise<{closed: string[], skipped: number}>} the ids closed by THIS call
 */
async function closeMirrorRequests({ repoRoot = '', integrator = '', runGit = S.runGitAsync, logger = console, at = '' } = {}) {
  const reason = `not_integrator:${codeRed.stringOf(integrator)}`;
  const instant = at || new Date().toISOString();
  let root = '';
  try {
    const common = await S.resolveCommonDir(repoRoot, runGit);
    root = common ? path.join(common, 'landing') : '';
  } catch (error) {
    // REPORT: an unresolvable repo root means no landing state to close in; boot continues (the mirror
    // simply keeps its requests until a later restart) rather than failing on optional bookkeeping.
    logger.warn(`[landing-fix-sessions] mirror close skipped, landing root not resolved: ${codeRed.messageOf(error)}`);
    return { closed: [], skipped: 0 };
  }
  if (!root) {
    logger.warn('[landing-fix-sessions] mirror close skipped: this checkout has no landing root');
    return { closed: [], skipped: 0 };
  }
  // `readFixRequests` never throws: a missing directory is an empty list and a torn file is REPORTed
  // and skipped, so a mirror with no requests is the quiet, correct no-op.
  const requests = await S.fixRequest.readFixRequests(root);
  const closed = [];
  let skipped = 0;
  for (const request of requests) {
    if (!request || !request.id || request.closed) {
      if (request && request.id) skipped += 1;
      continue;
    }
    try {
      const result = await S.fixRequest.closeFixRequest(root, codeRed.stringOf(request.id), {
        reason, by: 'landing-fix-sessions', at: instant,
      });
      // Branch on the CODE, never `ok` — only `code:'closed'` means a close was written
      // (`not_integrator:<id>` claims no fix, so this path can never be `claimed`).
      if (result && result.code === 'closed') closed.push(codeRed.stringOf(request.id));
      else skipped += 1; // `already_closed` (raced by another closer) or `not_found`: nothing to do
    } catch (error) {
      // REPORT: one request's close must never stop the sweep — the next boot tries it again.
      skipped += 1;
      logger.warn(`[landing-fix-sessions] mirror close of ${request.id} failed: ${codeRed.messageOf(error)}`);
    }
  }
  logger.log(`[landing-fix-sessions] mirror (integrator ${codeRed.stringOf(integrator)}): closed ${closed.length} open fix request(s) not_integrator; ${skipped} already settled`);
  return { closed, skipped };
}

function createFixSessionTick({
  repoRoot = '',
  effects = null,
  notifier = null,
  attention = null,
  // The one-off attempt ledger, injected by the production wiring (lib/api/fleet.js).
  // Absent → the door runs the effects without writing a ledger row (the unit-test seam).
  ledger = null,
  // This box's landing role, read once at arm time by lib/api/fleet.js. A mirror
  // never plans, spawns or ends — the tick is not armed there at all, and this is the defence in depth
  // behind that gate, so a future wiring that arms it on a mirror still consumes nothing.
  role = null,
  // Seam: the planner is injectable (`setIntervalImpl`'s house pattern) so the suite can
  // prove a mirror never reaches it. Production omits it.
  planFixerImpl = codeRed.planFixer,
  intervalMs = DEFAULT_INTERVAL_MS,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
  now = Date.now,
  runGit = S.runGitAsync,
  readLandingTarget = null, // The reconcile's landing-target seam (see `liveLedgerReaderFactory`)
} = {}) {
  const deps = ledger ? { ...(effects || {}), ledger } : (effects || {});
  const logger = console;
  let timer = null;
  let running = false;
  let commonPromise = null;
  // `state.idle` is the consecutive idle passes AND the re-prompts spent on ONE fixer
  // session, kept here (never on disk — it is a property of this process's observation, and a restart
  // starts counting again). `nudges` is what `planFixer`'s `idleNudges` option reads and what makes the
  // pass AFTER the nudge the `why:'idle'` end.
  //
  // `state.lastCapNoticeDay` is the UTC day this process last pushed the OWNER about the daily
  // cap — so a red at the cap is told about ONCE per day, not on every 30 s pass (the tick's other
  // in-process memory: `state.idle`, `spawnFailures`). In memory on purpose: a restart re-announces a red
  // nobody has acted on yet.
  //
  // Both ride ONE object (`state`) rather than locals because their readers/executors — `idlePassesFor`,
  // `idleNudgesFor`, `nudgeIdleFixer`, `reportCapDefer` — are module-level helpers now, so the memo has to
  // outlive one call to them.
  // `claimClose`/`claimCloseEscalated` are `closeExpiredClaimSessions`'s memo.
  const state = { idle: { sessionId: '', passes: 0, nudges: 0 }, lastCapNoticeDay: '', claimClose: new Map(), claimCloseEscalated: new Set() };
  // CONSECUTIVE spawn failures per cluster LEAD request id, `{count, error}` — in memory on
  // purpose (a restart starts counting again, and a failed spawn wrote nothing to count on disk). A
  // successful spawn deletes the entry; `planFixer` escalates the cluster once the count is reached.
  const spawnFailures = new Map();
  // The landed-fix pass's memo — the `git log` is a pure function of the tip, read ONCE
  // per validated tip, not once per 30 s pass (`fix-landed.js`'s `cache`).
  const landedCache = {};
  const liveLedgerReader = liveLedgerReaderFactory(repoRoot, runGit, readLandingTarget, logger);

  function nowMs() {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }

  function isoNow() {
    return new Date(nowMs()).toISOString();
  }

  /** `<git common dir>/landing`, resolved once per process (a repository's common dir cannot move). */
  function landingRoot() {
    if (!commonPromise) {
      commonPromise = S.resolveCommonDir(repoRoot, runGit)
        .then((common) => (common ? path.join(common, 'landing') : ''))
        .catch((error) => {
          /* REPORT: an unresolvable repo root means no landing state this tick; the timer keeps running
             and the next tick retries */
          logger.warn(`[landing-fix-sessions] landing root not resolved: ${codeRed.messageOf(error)}`);
          return '';
        });
    }
    return commonPromise;
  }

  /**
   * Close the requests the fence has ALREADY advanced past. `fence-state.json#validated` is
   * the tip the verifier proved clean; every open request whose own `verifierTip` is an ancestor of it
   * saw the red fixed on the way there, so it is closed `fence_advanced` — which is what stops `land
   * status` over-counting and retires the CTM attention. At most AUTO_CLOSE_MAX git probes per pass,
   * errors REPORTed and the pass continues.
   *
   * The probe itself is `isAncestorMemo`, so a pair of FULL ids is asked once per
   * process — the steady state for a request the fence has NOT passed is zero git forks per pass.
   *
   * A closed request is marked IN PLACE (`request.closed`) so this same pass's plan skips it.
   *
   * The validated tip may be handed IN (`validatedTip`), because the tick already reads
   * `fence-state.json` once per pass for the red fact — one read per tick, never two. `null` (the
   * default, and every non-tick caller) keeps the lazy read exactly as before.
   * @param {string} root
   * @param {object[]} requests
   * @param {string|null} [validatedTip] the tip `readFenceFacts` just read, or null to read it here
   * @returns {Promise<string[]>} the ids closed here
   */
  async function closeAdvancedRequests(root, requests, validatedTip = null) {
    const open = (Array.isArray(requests) ? requests : [])
      .filter((request) => request && request.id && !request.closed && request.verifierTip
        // Kind-scoped, so every other kind keeps closing `fence_advanced` exactly as before.
        && request.kind !== QUARANTINE_FIX_KIND);
    if (!open.length) return [];
    const validated = validatedTip === null ? await readValidatedTip(root) : codeRed.stringOf(validatedTip);
    if (!validated) return [];
    const closed = [];
    for (const request of open.slice(0, AUTO_CLOSE_MAX)) {
      try {
        const tip = codeRed.stringOf(request.verifierTip);
        if (!(await isAncestorMemo(tip, validated, (a, b) => isAncestor(runGit, repoRoot, a, b)))) continue;
        const result = await S.fixRequest.closeFixRequest(root, codeRed.stringOf(request.id), {
          reason: 'fence_advanced', by: 'landing-fix-sessions', at: isoNow(),
        });
        // Only `code:'closed'` marks the record closed in this pass's view (`fence_advanced`
        // claims no fix, so it is written byte-for-byte and can never be `claimed`).
        if (!result || result.code !== 'closed') continue;
        request.closed = result.closed;
        closed.push(codeRed.stringOf(request.id));
      } catch (error) {
        // REPORT: one request's close must never stop the pass or the timer; the next pass retries it.
        logger.warn(`[landing-fix-sessions] auto-close ${request.id} failed: ${codeRed.messageOf(error)}`);
      }
    }
    return closed;
  }

  /**
   * WHO the live fixer is, derived from the REQUEST FILES rather than from process memory —
   * so single-flight holds across a CTM restart. Every request still carrying a `fixer` stamp names a
   * session (open OR closed: the stamp is cleared only when the attempt is settled, so a request the
   * fixer already closed with `land fix-request close` still holds the single-flight lock — otherwise a
   * red arriving after the fixer closed its last request would start a SECOND live fixer). The
   * newest stamp wins, and a request whose stamp names a DIFFERENT session is recorded as a failed
   * attempt with `why:'superseded'` (it can only happen if two attempts raced a restart).
   *
   * CLOSED stamps are read on purpose (the attempt must be settled); the stall a
   * never-dead stamp caused is fixed in `planFixer` (`why:'work_item_closed'`).
   *
   * @returns {Promise<{sessionId: string, attempt: number, at: string, startedAt: string}|null>}
   */
  async function resolveFixerStamp(root, requests) {
    const stamps = [];
    for (const request of Array.isArray(requests) ? requests : []) {
      if (!request || !request.id) continue;
      const fixer = request.fixer;
      const sessionId = fixer && fixer.sessionId ? codeRed.stringOf(fixer.sessionId) : '';
      if (!sessionId) continue;
      stamps.push({ request, sessionId, at: codeRed.stringOf(fixer.at), startedAt: codeRed.stringOf(fixer.startedAt), attempt: fixer.attempt });
    }
    if (!stamps.length) return null;
    let winner = stamps[0];
    for (const stamp of stamps) {
      const newer = Date.parse(stamp.at);
      if (!Number.isFinite(newer)) continue;
      const best = Date.parse(winner.at);
      if (!Number.isFinite(best) || newer > best) winner = stamp;
    }
    for (const stamp of stamps) {
      if (stamp.sessionId === winner.sessionId) continue;
      const entry = { sessionId: stamp.sessionId, attempt: stamp.attempt, at: stamp.at || isoNow(), outcome: 'failed', why: 'superseded' };
      try {
        // The write is the record; the in-memory mutation keeps THIS pass's plan consistent with it.
        await S.fixRequest.recordAttempt(root, codeRed.stringOf(stamp.request.id), entry);
        applyAttemptLocally(stamp.request, entry);
      } catch (error) {
        // REPORT: an unrecorded supersession only means one request keeps a stale stamp for another pass;
        // it must never stop the tick.
        logger.warn(`[landing-fix-sessions] superseded attempt on ${stamp.request.id} not recorded: ${codeRed.messageOf(error)}`);
      }
    }
    return { sessionId: winner.sessionId, attempt: winner.attempt, at: winner.at, startedAt: winner.startedAt };
  }

  /** Read this session's OWN `<root>/jobs/*.json` ONCE — `active` (a
   *  non-terminal job) answers the idle rule, `commit` (the newest `landedCommit`) is what a claiming
   *  close is PROVEN against. `fs.promises`; an unreadable dir or one torn file is "no job", no throw. */
  async function ownJobs(root, sessionId) {
    const found = { active: false, commit: '' };
    if (!sessionId) return found;
    const dir = path.join(root, 'jobs');
    let names = [];
    try {
      names = await fsp.readdir(dir);
    } catch (error) {
      /* expected: the fixer has never submitted a job here, so `<root>/jobs` may not exist yet */
      void error;
      return found;
    }
    let at = '';
    for (const name of names) {
      if (!name.endsWith(JOB_FILE_SUFFIX) || !JOB_ID_RE.test(name.slice(0, -JOB_FILE_SUFFIX.length))) continue;
      let job;
      try {
        job = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'));
      } catch (error) {
        /* expected: the job file is mid-rename or pruned under us — one unreadable job names no commit */
        void error;
        continue;
      }
      if (!job || typeof job !== 'object') continue;
      if (codeRed.stringOf(job.submittedBy && job.submittedBy.session) !== sessionId) continue;
      if (!S.TERMINAL_STATES.includes(job.state)) found.active = true;
      const landedAt = codeRed.stringOf(job.timestamps && job.timestamps.landed);
      if (job.landedCommit && (!found.commit || landedAt > at)) { found.commit = codeRed.stringOf(job.landedCommit); at = landedAt; }
    }
    return found;
  }

  /** The CLAIMING close for ONE request of an ending attempt — the fixer says "this
   *  commit fixed the red" and the MODULE decides it. `{state:'claimed'}` writes NOTHING and means the
   *  request stays OPEN AWAITING A VERDICT, NOT a failure; `still_red` is a real failure, retried. */
  async function claimEndedAttempt(root, request, { fixCommit, at }) {
    if (request.closed) return { outcome: 'ok' };
    if (!fixCommit) return { outcome: 'failed' };
    let result = null;
    try {
      result = await S.fixRequest.closeFixRequest(root, codeRed.stringOf(request.id), {
        reason: 'fixed', by: 'red-fixer', at, fixCommit,
        isAncestor: (ancestor, descendant) => isAncestor(runGit, repoRoot, ancestor, descendant),
        // The claim's own at-revision read — the SAME seam the release path uses, so
        // `fix-request.js` launches no git of its own (`bin/main-thread-lint.js` ledgers each launch site).
        readActiveAt: S.fixLanded.quarantineReaderAt(root, repoRoot, runGit),
      });
    } catch (error) {
      // REPORT: an unreadable proof leaves the request OPEN — the next pass can still retire it.
      logger.warn(`[landing-fix-sessions] claim close of ${request.id} failed: ${codeRed.messageOf(error)}`);
    }
    if (result && result.code === 'closed') { request.closed = result.closed; return { outcome: 'ok' }; }
    if (result && result.state === 'claimed') return { outcome: 'awaiting' };
    return { outcome: 'failed' };
  }

  /** The fixer session's provider-call count, from the usage ledger through the injected effect.
   *  An unwired or failing reader is `0` — a cap that cannot be read must not end an attempt. */
  async function callsFor(sessionId) {
    if (typeof deps.sessionSpend !== 'function') return 0;
    try {
      const spend = await deps.sessionSpend(sessionId);
      const calls = Number(spend && spend.calls);
      return Number.isFinite(calls) ? calls : 0;
    } catch (error) {
      // REPORT: a ledger this process cannot read is 0 calls; the attempt keeps running.
      logger.warn(`[landing-fix-sessions] sessionSpend ${sessionId} failed: ${codeRed.messageOf(error)}`);
      return 0;
    }
  }

  /** The live fixer's facts, or null when the request files name none. */
  async function buildLiveFixer(root, requests) {
    const stamp = await resolveFixerStamp(root, requests);
    if (!stamp) return null;
    const sessionId = stamp.sessionId;
    const idleNow = typeof deps.sessionIdle === 'function' ? Boolean(deps.sessionIdle(sessionId)) : false;
    // `alive` is TRI-STATE — `true` alive, `false` POSITIVELY gone, `null` this
    // process cannot tell (`planFixer` ends an attempt only on `false`).
    const liveness = fixerLiveness(deps, ledgerRowFor, sessionId);
    return {
      sessionId,
      attempt: stamp.attempt,
      attemptAgeMs: codeRed.attemptAgeMsOf(stamp, nowMs()), // Read by planFixer's `stale` arm
      alive: liveness === 'alive' ? true : (liveness === 'gone' ? false : null),
      idle: idleNow,
      ownJobActive: (await ownJobs(root, sessionId)).active,
      calls: await callsFor(sessionId),
    };
  }

  function effect(name) {
    if (typeof deps[name] !== 'function') throw new Error(`fix-session effects are missing ${name}`);
    return deps[name];
  }

  /**
   * ONE spawn for the whole cluster — fresh worktree from main -> queue-policy model -> session with
   * the cluster brief -> a `fixer` stamp on every request of the cluster. The stamp is the record that
   * makes the next pass (and a restarted CTM) single-flight.
   *
   *  (both halves of the silent-unstarted failure):
   *
   *   - The names are probed FIRST (`freeAttemptNames`): `git rev-parse --verify --quiet
   *     refs/heads/<name>` against the tick's own `runGit`, bumped `-2`, `-3`, … and a typed refusal
   *     once the bound is spent. Attempt numbering alone cannot promise a free name — a branch from an
   *     earlier attempt survives on disk after its worktree is gone, which is how `git branch -m` came
   *     to fail on every pass.
   *   - ANY failure after the workspace exists rolls it back (worktree removed + its branch deleted,
   *     only when that branch carries no commit past `main`) before the error is rethrown, so a failed
   *     pass leaks nothing. The rollback goes through the optional `removeWorkspace` effect when the
   *     caller wires one, and through `runGit` otherwise — production needs no extra wiring.
   *
   * @returns {Promise<string|null>} the new session id, or `null` when the single-flight CLAIM refused
   *          this spawn (another live fixer owns the repository — see below; nothing was created).
   */
  async function spawnOne(root, cluster) {
    const prepareWorkspace = effect('prepareWorkspace');
    const resolvePick = effect('resolvePick');
    const createSession = effect('createSession');
    const attempt = attemptForCluster(cluster);
    // The cluster IS the work item set: every request this attempt serves.
    const workKeys = (Array.isArray(cluster) ? cluster : []).map((request) => codeRed.stringOf(request && request.id)).filter(Boolean);
    // THE CLAIM COMES FIRST — the request STAMP is only written after
    // `spawnOneOff` returns, so two racing ticks both saw "no stamp". `null` = another live owner.
    const claim = fixerSpawnGuard.acquireFixerClaim(root, {
      requests: workKeys, startedAt: isoNow(), nowMs: nowMs(), maxAgeMs: fixerSpawnGuard.fixerClaimMaxAgeMs(),
    });
    if (!claim) {
      logger.warn(`[landing-fix-sessions] fixer claim refused (cluster ${workKeys[0] || '(none)'}): another live fixer owns this repository; no session was created`);
      return null;
    }
    // `names` is assigned inside the try so a name that cannot be had is reported with its attempt;
    // `cwd` is captured by the door's prepare step so a later failure can roll the workspace back.
    let names = codeRed.attemptNameFor(cluster, attempt);
    let cwd = '';
    try {
      names = await S.freeAttemptNames(runGit, {
        repoRoot, branchName: names.branchName, worktreeName: names.worktreeName,
      });
      // The node_modules-symlink step is preserved INSIDE the door's prepareWorkspace step: the fresh worktree carries
      // no dependencies of its own, so the main checkout's node_modules are symlinked into it right after
      // the worktree exists and before the session does.
      const prepareFixWorkspace = async (args) => {
        const workspace = await prepareWorkspace(args);
        cwd = workspace && workspace.cwd ? codeRed.stringOf(workspace.cwd) : '';
        if (cwd) await linkNodeModules(repoRoot, cwd, (line) => logger.warn(line));
        return workspace;
      };
      const spawned = await S.spawnOneOff({
        family: 'red_fixer',
        workKind: 'fix_request',
        workKeys,
        landingRoot: root,
        repoRoot,
        baseRef: BASE_REF,
        worktreeName: names.worktreeName,
        branchName: names.branchName,
        title: codeRed.fixerTitleFor(cluster),
        label: codeRed.fixerWorkLabel(cluster),
        // A request that is still open after a stuck attempt gets a NEW
        // attempt whose brief names what the last one left behind (the archive ref) and why it stopped.
        brief: codeRed.clusterBriefFor(cluster, S.priorAttemptNoteOf(deps.ledger || null, workKeys)),
        agent: DEFAULT_AGENT,
      }, {
        // Production wiring passes the ledger (lib/api/fleet.js); a unit test that drives the tick
        // with fakes and no database omits it, and the door then only runs the effects.
        ledger: deps.ledger || null,
        effects: { prepareWorkspace: prepareFixWorkspace, resolvePick, createSession },
        logger,
      });
      const sessionId = spawned.ctmSessionId;
      if (!sessionId) throw new Error('createSession returned no session id');
      // The claim names the session it owns, so a later pass can ask if it is alive.
      await fixerSpawnGuard.attachFixerSession(root, { token: claim.token, sessionId });
      const at = isoNow();
      for (const request of cluster) {
        const entry = { sessionId, attempt, at, outcome: 'started', why: '' };
        await S.fixRequest.recordAttempt(root, codeRed.stringOf(request.id), entry);
        applyAttemptLocally(request, entry);
      }
      return sessionId;
    } catch (error) {
      // HANDLE (rollback + release + rethrow): nothing may be left on disk, and the CLAIM is released
      // so the next pass may try again (a failed spawn never holds the single-flight slot for its max
      // age); the ORIGINAL error is what the tick's caller sees (and what the counter counts).
      try {
        await fixerSpawnGuard.releaseFixerClaim(root, { token: claim.token });
      } catch (releaseError) {
        // REPORT: a claim that could not be released is a stalled attempt, not a lost one — the max
        // age expires it (`fixerClaimMaxAgeMs`), so the next fixer gets the repository either way.
        logger.warn(`[landing-fix-sessions] fixer claim ${claim.token} not released after a failed spawn: ${codeRed.messageOf(releaseError)}`);
      }
      if (cwd) {
        const removeWorkspace = typeof deps.removeWorkspace === 'function' ? deps.removeWorkspace : null;
        const target = { repoRoot, cwd, branch: names.branchName, baseRef: BASE_REF };
        try {
          const failures = removeWorkspace
            ? await removeWorkspace(target)
            : await S.removeWorktreeAndBranch(runGit, target);
          for (const line of Array.isArray(failures) ? failures : []) {
            logger.warn(`[landing-fix-sessions] spawn rollback: ${line}`);
          }
        } catch (rollbackError) {
          // REPORT: a rollback that itself failed is a leaked worktree+branch — named loudly, because
          // the next pass will collide with it.
          logger.warn(`[landing-fix-sessions] spawn rollback failed for ${cwd}: ${codeRed.messageOf(rollbackError)}`);
        }
      }
      logger.warn(
        `[landing-fix-sessions] spawn failed (attempt ${attempt}, worktree ${names.worktreeName}, branch ${names.branchName}): ${codeRed.messageOf(error)}`,
      );
      throw error;
    }
  }

  /** The ledger row for a session, or null when this process has no ledger (or no row for it). */
  function ledgerRowFor(sessionId) {
    const ledger = deps.ledger;
    if (!ledger || typeof ledger.bySession !== 'function' || !sessionId) return null;
    try {
      return ledger.bySession(sessionId) || null;
    } catch (error) {
      // REPORT: an unreadable ledger falls back to the direct close below — a leaked session is worse
      // than a duplicate record, and the next pass retries either way.
      logger.warn(`[landing-fix-sessions] ledger lookup for ${sessionId} failed: ${codeRed.messageOf(error)}`);
      return null;
    }
  }

  /**
   * The attempt has ENDED — settle every request that carries its stamp. The body (the reaper /
   * direct close of the SESSION, including the TERMINAL-but-UNREAPED fall-through, and
   * the per-request settlement) lives in `lib/landing/fixer-session-end.js`; this is the delegation.
   * @returns {Promise<string[]>} the request ids stamped
   */
  async function endAttempt(root, requests, end) {
    return fixerSessionEnd.endFixerAttempt({
      root, requests, end, deps, logger, ledgerRowFor, ownJobs, claimEndedAttempt, applyAttemptLocally, isoNow,
    });
  }

  /**
   * One pass: read every fix request, close the ones the fence has passed, plan, then act in the
   * documented order — notify, nudge, end, escalate, defer, spawn. Never throws and never stops the
   * timer: every step is caught on its own (REPORT) and the next pass retries whatever was left.
   *
   * `defer` (3c) is the daily cap as a NON-TERMINAL parking of the PASS, never of the request —
   * nothing is stamped and the owner is told once per UTC day. A red main still spawns over the cap
   * (`spawn.overCap`), one attempt per `overCapSpacingMs`, so "main is always green" holds even on the
   * busiest day.
   *
   * With `LAND_RED_FIXER` off this still closes advanced requests and still runs the code_red
   * owner push; nothing is nudged, spawned, ended or escalated.
   *
   * The landed-fix pass runs BEFORE the plan (after the release-close), so a request whose fix is
   * already on the validated tip is closed or stamped `fixLanded` before `planFixer` decides anything.
   *
   * Step 4 is the SAME spawn path for a re-arm cluster (`spawn.rearm === 'attempts'`)
   * as for a normal one — `spawnOne` reads no `escalated` stamp, so a re-armed request is stamped with the
   * fixer, runs and is settled by `endAttempt` like any other. The escalation-aware site below is the
   * spawn-failure counter's cleanup: an OPEN request escalated `'attempts'` OR `'spawn_failed'` keeps its
   * count (both are re-armable on either fence colour); closed requests and leads keep the drop.
   *
   * @returns {Promise<string[]>} the request ids this pass acted on
   */
  async function tick() {
    if (running) return []; // a slow pass must not overlap itself on the timer
    running = true;
    const acted = [];
    try {
      // A MIRROR consumes no landing work — its open requests were closed at arm time, once.
      if (role && role.role === 'mirror') return acted;
      const root = await landingRoot();
      if (!root) return acted;
      let requests;
      try {
        requests = await S.fixRequest.readFixRequests(root);
      } catch (error) {
        // REPORT: an unreadable fix-requests directory loses this tick, not the record.
        logger.warn(`[landing-fix-sessions] fix requests not read: ${codeRed.messageOf(error)}`);
        return acted;
      }
      // Retire the requests the fence has already moved past, BEFORE planning — a request
      // this pass closes must not be spawned for now.
      //
      // `fence-state.json` is read ONCE per pass, here, and the SAME read answers both the
      // auto-close tip and `fenceRed` — the fact that lets the daily cap defer instead of abandoning a
      // red. A torn read is "not red": see `readFenceFacts`.
      const fence = await readFenceFacts(root);
      await closeAdvancedRequests(root, requests, fence.validated);
      // A `quarantine_fix` request the fence has passed is NOT retired by that advance.
      // It is retired `released` only once every entry it names is gone from the
      // ledgers AND the fence has passed the request's OWN verifierTip — never in the pre-landing window.
      // An overdue ALARM is decided on the tick's OWN landing-target reader — never V, never the working tree.
      await closeReleasedQuarantineRequests(root, requests, releasedCloseDeps(root, repoRoot, runGit, fence.validated, nowMs, logger, liveLedgerReader(root)));
      await S.fixLanded.runLandedFixPass(root, requests, landedPassDeps(root, repoRoot, runGit, fence, nowMs, logger, landedCache));

      const fixerOn = codeRed.redFixerEnabled();
      let plan = { notify: codeRed.codeRedNotifyIds(requests), nudge: null, end: null, escalate: [], spawn: null, defer: null };
      // The DEADLINE escalations this pass CREATED, carried out of the
      // reconcile step below and delivered later in this pass (order notify -> nudge -> end -> escalate -> defer ->
      // spawn). Empty on every later pass — the escalation record's content-addressed id makes the write
      // idempotent.
      let overdueEscalations = [];
      // The claim facts are also read further down this pass, so declared here.
      let claimFacts = { claims: [], claimedIds: [], expiredClaims: [] };
      if (fixerOn) {
        // Reconcile the ledgers BEFORE
        // planning, so an entry that had no fix request gets one (and is dispatched) on THIS pass. Safe
        // here: it runs after `closeAdvancedRequests`, and it neither reorders notify/end/escalate/defer/
        // spawn nor adds a dispatch mechanism — `planFixer` and its `!isTerminalEscalation(request) &&
        // !request.fixer` filter stay the only one (nothing new happens with the fixer off).
        // `readLive` gives the reconciler the SAME ledger read AT the branch the queue lands into — the repository's LANDING TARGET (`.ctm.json`'s `landing.target`, else the main/master probe; see `liveLedgerReaderFactory`), never a hardcoded `main`, so a STALE worktree's rows (released on the target long ago) are skipped instead of dispatched; `git show <ref>:<path>` fails closed (`known:false` → write nothing) when the ref cannot be read.
        const reconciled = await S.reconcileQuarantineRequests(root, requests, { repoRoot, now: new Date(nowMs()), logger, readLive: liveLedgerReader(root) });
        requests.push(...reconciled.records);
        // fixture-remint: DEFER — never close — a re-minted quarantine_fix not live at the target.
        requests = (await quarantineTargetDefer.deferUnliveQuarantineRequests(requests, { readAtTarget: liveLedgerReader(root), logger })).kept;
        // The escalations that read produced (one per entry PAST `dueAt`, from the SAME ledger read
        // the dispatch above used). Recomputed from the LEDGER — never from `plan` — so no rolling cap can
        // swallow one: `planFixer`'s `attempts` clause parks a REQUEST (the `daily_cap` clause is
        // gone — it defers), and this is not one.
        overdueEscalations = reconciled.escalations;
        const liveFixer = await buildLiveFixer(root, requests);
        // The single-flight CLAIM, read ONCE per pass; a claim past its max age
        // is handed off and its session finalized below.
        claimFacts = await readClaimFactsForPass(root, { deps, ledgerRowFor, nowMs, logger });
        // The facts for this pass — the fence read above, `lastSpawnAtOf`, the two idle
        // readers and the claim facts — assembled by `plannerFacts` (module-level, so the ordering rule
        // lives in one place).
        plan = planFixerImpl(requests, plannerFacts({
          requests, fence, liveFixer, nowMs, spawnFailures, deps, state, claimFacts,
        }));
      }

      const byId = new Map(
        requests.filter((request) => request && request.id).map((request) => [codeRed.stringOf(request.id), request]),
      );
      // 1. notify — the flag gates BOTH the push and the desktop call; nothing else changes.
      const notifyOk = codeRed.codeRedNotifyEnabled();
      for (const id of plan.notify) {
        const request = byId.get(id);
        if (!request) continue;
        try {
          if (!notifyOk) continue;
          if (notifier && typeof notifier.codeRed === 'function') await notifier.codeRed(request);
          else logger.warn('[landing-fix-sessions] no code-red notifier wired; recording the request as notified');
          await S.fixRequest.recordNotified(root, id, { at: isoNow() });
          acted.push(id);
        } catch (error) {
          // REPORT: one request's failed notification must never stop the pass or the timer.
          logger.warn(`[landing-fix-sessions] notify ${id} failed: ${codeRed.messageOf(error)}`);
        }
      }
      if (!fixerOn) return acted;

      // 1b. nudge — the idle fixer is RE-PROMPTED once before the attempt is given
      //     up on (`planFixer` emits the rung INSTEAD of the idle end; the spend is what turns the NEXT
      //     idle pass into the `why:'idle'` end). The step itself is the `nudgeIdleFixer` helper, and it
      //     is REPORT-and-continue like every other one: a nudge that cannot be delivered never stops the
      //     pass or the timer.
      if (plan.nudge) await nudgeIdleFixer({ nudge: plan.nudge, deps, logger, state });

      // 2. end — the attempt is over: the session is closed and every request it stamped is settled.
      if (plan.end) acted.push(...await endAttempt(root, requests, plan.end));
      // 2b. end — the EXPIRED claims' sessions `plan.end` cannot reach (see `finalizeExpiredClaims`).
      acted.push(...await fixerSessionEnd.finalizeExpiredClaims({ claimFacts, plan, requests, deps, notifier, notifyOk, logger, nowMs, state }));

      // 3. escalate — one record per request, then ONE owner push for the whole pass.
      if (plan.escalate.length) {
        const escalatedRequests = [];
        for (const entry of plan.escalate) {
          const request = byId.get(entry.id);
          if (!request) continue;
          try {
            const attempts = Array.isArray(request.attempts) ? request.attempts.length : 0;
            // `error` is the last failed spawn's message for a `'spawn_failed'` escalation, and '' for
            // every other reason (the writer omits an empty one, so those records keep their old shape).
            const written = await S.fixRequest.recordEscalated(root, entry.id, {
              at: isoNow(), reason: entry.reason, attempts, error: entry.error,
            });
            if (written && written.escalated) request.escalated = written.escalated;
            escalatedRequests.push(request);
            acted.push(entry.id);
          } catch (error) {
            // REPORT: an unrecorded escalation is retried next pass (the request is not spawned for
            // while its escalation is pending only if the write landed — so it must be reported loudly).
            logger.warn(`[landing-fix-sessions] escalate ${entry.id} failed: ${codeRed.messageOf(error)}`);
          }
        }
        const reasons = [...new Set(plan.escalate.map((entry) => codeRed.stringOf(entry.reason)))].join(',');
        if (escalatedRequests.length && notifyOk) {
          if (notifier && typeof notifier.escalated === 'function') {
            try {
              await notifier.escalated(escalatedRequests, reasons);
            } catch (error) {
              // REPORT: the push is best-effort; the records on disk are the durable half.
              logger.warn(`[landing-fix-sessions] escalation push failed: ${codeRed.messageOf(error)}`);
            }
          } else {
            logger.warn('[landing-fix-sessions] no escalation notifier wired; the owner push was skipped');
          }
        }
      }

      // 3b. escalate — the QUARANTINE DEADLINE escalations the reconcile step wrote this pass,
      //     delivered on the same seam as the pass above. The rule, the ordering rationale and the anti-goal it
      //     honours (the rolling cap can never swallow one) live with `deliverOverdueEscalations` above.
      await deliverOverdueEscalations({ overdueEscalations, notifier, notifyOk, logger });

      // 3c. defer — the cap was reached and this pass may NOT spawn. It is a
      //     non-terminal parking of the PASS, never of a request: `reportCapDefer` (module-level) warns,
      //     tells the owner once per UTC day per process, and writes nothing to any record.
      if (plan.defer) await reportCapDefer({ plan, byId, notifier, notifyOk, logger, nowMs, state });

      // 4. spawn — ONE session for the whole cluster; the stamps are what keeps the next pass single-flight.
      if (plan.spawn) {
        const cluster = plan.spawn.cluster
          .map((id) => byId.get(id))
          .filter((request) => request && request.id);
        if (cluster.length) {
          // the cluster lead is the key of this process's CONSECUTIVE failure count, so a
          // spawn that keeps failing is escalated (`'spawn_failed'`) by the NEXT pass's plan instead of
          // being retried for ever with nothing but a warn line.
          const lead = codeRed.stringOf(cluster[0].id);
          try {
            // `null` means the single-flight CLAIM refused this spawn. That is NOT
            // a failure — nothing was created — so the counter and `acted` are untouched.
            const spawnedId = await spawnOne(root, cluster);
            if (spawnedId) {
              spawnFailures.delete(lead);
              acted.push(...cluster.map((request) => codeRed.stringOf(request.id)));
            }
          } catch (error) {
            // REPORT: a failed worktree/session must never stop the pass or the timer — no request was
            // stamped (the stamps are written after the session exists), so the next pass retries.
            // A TRANSIENT failure never adds to a PERMANENT run's count — one rule for
            // this counter and the planner (`parts/03-transient-spawn.js`); `lastAt` is the wait instant.
            const failure = codeRed.nextSpawnFailure(codeRed.spawnFailureOf(Object.fromEntries(spawnFailures), lead), error, nowMs());
            spawnFailures.set(lead, failure);
            logger.warn(`[landing-fix-sessions] spawn failed for cluster ${lead} (${failure.count} consecutive): ${codeRed.messageOf(error)}`);
          }
        }
      }
      // The counter is the tick's own memory: a cluster lead that is gone, closed or TERMINALLY
      // escalated can never be spawned for again, so its entry is dropped rather than kept for the life
      // of the process: `isTerminalEscalation`, not a bare truthiness read — a legacy
      // `daily_cap` parking stamp is NOT terminal, so a request that still carries one keeps its
      // consecutive-failure count and can reach the `'spawn_failed'` escalation like any other.
      //
      // An OPEN request whose escalation is `'attempts'` OR
      // `'spawn_failed'` IS still spawnable — the bounded re-arm `planFixer` emits on either fence colour —
      // so its count SURVIVES the pass (dropping it would reset the counter every 30 s pass and no spawn
      // failure could reach `FIXER_MAX_SPAWN_FAILURES`. Closed requests and leads keep the drop.
      for (const id of [...spawnFailures.keys()]) {
        const request = byId.get(id);
        const reArmable = request && !request.closed
          && ['attempts', 'spawn_failed'].includes(codeRed.escalationReasonOf(request));
        if (!request || request.closed || (!reArmable && S.fixRequest.isTerminalEscalation(request))) spawnFailures.delete(id);
      }
      return acted;
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer || typeof setIntervalImpl !== 'function') return;
    timer = setIntervalImpl(() => {
      tick().catch((error) => {
        /* REPORT: a throw out of tick() (never expected — tick catches per step) must not kill the
           timer; the next pass retries */
        logger.warn(`[landing-fix-sessions] tick failed: ${codeRed.messageOf(error)}`);
      });
    }, intervalMs);
    // Unref'd: an optional background timer must never hold CTM open.
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    if (typeof clearIntervalImpl === 'function') clearIntervalImpl(timer);
    timer = null;
  }

  // `attention` is accepted (and documented) for wiring symmetry with the resolver tick; the
  // owner-visible half of a red is the push and `land status`, and no CTM attention addresses a session.
  void attention;

  return { start, stop, tick };
}
exports.readValidatedTip = readValidatedTip;
exports.readFenceFacts = readFenceFacts;
exports.nodeModulesLinks = nodeModulesLinks;
exports.isDirectory = isDirectory;
exports.linkNodeModules = linkNodeModules;
exports.isAncestor = isAncestor;
exports.isAncestorMemo = isAncestorMemo;
exports._resetAncestryMemoForTests = _resetAncestryMemoForTests;
exports._ancestryMemoSizeForTests = _ancestryMemoSizeForTests;
exports.utcDayOf = utcDayOf;
exports.spawnsTodayOf = spawnsTodayOf;
exports.lastSpawnAtOf = lastSpawnAtOf;
exports.attemptForCluster = attemptForCluster;
exports.applyAttemptLocally = applyAttemptLocally;
exports.fixTickArmable = fixTickArmable;
// the landing-writer role set and its ONE predicate, surfaced so `lib/api/fleet.js` and
// `lib/fleet-origin-follower.js` name the same roles the gate does (never a second copy of the set).
exports.LANDING_WRITER_ROLES = LANDING_WRITER_ROLES;
exports.isLandingWriterRole = isLandingWriterRole;
exports.closeMirrorRequests = closeMirrorRequests;
exports.createFixSessionTick = createFixSessionTick;
// The two module-level pieces of one pass — the fact object `planFixer` is handed, and the
// daily-cap defer's owner notice. Exported like every other module-level function here; the split entry
// (`init/01.js`) surfaces the public subset.
exports.plannerFacts = plannerFacts;
exports.reportCapDefer = reportCapDefer;
