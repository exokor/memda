'use strict';
// The LAYOUT-SPELLING normalization that lets the fence
// compare the identities a run NAMES with the rows the QUARANTINE LEDGER carries.
//
// The two spellings differ by exactly one thing: WHICH candidate spelling of the project directory each
// side uses. A run rooted at the repository root names a file repo-relative with one candidate spelling
// (`packages/agent/…`, `packages/ctm/…` — the candidates `@memda/shared/repo-root` probes), and a
// quarantine row's `repoFile` (`quarantine-reconcile.js#rowFor`) carries whichever spelling the ledger's
// own checkout uses. So a plain string compare missed and V held on `new_failure` a red its own ledger
// already promised.
//
// THE COMPARISON IS PROJECT-QUALIFIED, never project-stripped. Every candidate spelling of a moved
// project directory maps to that project's ONE canonical token, so every candidate spelling of the agent
// dir (`packages/agent/…`) canonicalizes to the same key and every candidate spelling of the CTM dir
// (`packages/ctm/…`) to another. The tokens are FIXED canonical values — the current layout directory —
// because a candidate list is "the current name plus an OPTIONAL legacy name read from a private file",
// so its first entry differs between machines.
//
// WHY NOT STRIP THE PROJECT (the defect this fixes): stripping it makes a row
// `tests/foo.test.js` in the AGENT ledger cover a CTM red `packages/ctm/tests/foo.test.js` — a DIFFERENT
// file — which advances the fence on a red nobody quarantined. Keeping the project as a token makes
// cross-project collisions impossible while still bridging the two spellings of the SAME project. A path
// with NO project prefix (a root-relative path, or a launcher dir like `plugins/relay/…`) is compared as
// written, so it matches only a row whose own path has no project prefix (a root ledger).
//
// PURE: string math only — no fs, no clock — so `fence-decision.js` keeps its testable, no-repository
// property. The async half (`readLedgerCovered`) is the one call into the EXISTING ledger reader
// (`quarantine-reconcile.js#readActiveQuarantineEntries`), never a second reader.

const path = require('path');
const { AGENT_DIR_CANDIDATES, CTM_DIR_CANDIDATES } = require('@memda/shared/repo-root');
const quarantineReconcile = require('./quarantine-reconcile');
const fixRequest = require('./fix-request');
const fenceDebt = require('./fence-debt');
const git = require('./git');

// One canonical token per moved project, FIXED to the current layout directory (never a candidate index,
// whose order depends on whether a legacy name is configured): every AGENT_DIR_CANDIDATES entry maps to
// AGENT_TOKEN, every CTM_DIR_CANDIDATES entry to CTM_TOKEN.
const AGENT_TOKEN = 'packages/agent';
const CTM_TOKEN = 'packages/ctm';

// `<dir>/` -> `<token>/`, longest dir first so a candidate that is a prefix of another can never shadow it.
const PROJECT_DIR_TOKENS = Object.freeze(
  [
    ...CTM_DIR_CANDIDATES.map((dir) => ({ dir, token: CTM_TOKEN })),
    ...AGENT_DIR_CANDIDATES.map((dir) => ({ dir, token: AGENT_TOKEN })),
  ]
    .filter(({ dir }) => typeof dir === 'string' && dir.length > 0)
    .sort((a, b) => b.dir.length - a.dir.length)
    .map(({ dir, token }) => Object.freeze({ prefix: `${dir}/`, token: `${token}/` })),
);

// The PROJECT-QUALIFIED file part of a path: a leading project directory that is one of the moved projects
// is replaced by that project's one canonical token (a single pass, so the result is idempotent). A path
// with no project prefix is returned unchanged, so a root-relative path (or a launcher dir) never collides
// with a project one.
function canonicalFile(file) {
  const text = String(file === undefined || file === null ? '' : file).replace(/\\/g, '/').replace(/^\.\//, '');
  for (const { prefix, token } of PROJECT_DIR_TOKENS) {
    if (text.startsWith(prefix)) return `${token}${text.slice(prefix.length)}`;
  }
  return text;
}

// The `kind`/`phase`/`key` an identity carries, in every shape it reaches the landing code in: the
// `{kind, phase, key}` object (`failure-identity.js#identityKey`'s inverse), the persisted
// `kind\0phase\0key` string, or a bare path (a file, or `file::case`).
function fieldsOf(identity) {
  if (typeof identity === 'string') {
    const parts = identity.split('\u0000');
    if (parts.length === 3) return { kind: parts[0], phase: parts[1], key: parts[2] };
    return { kind: 'test', phase: '', key: identity };
  }
  return {
    kind: (identity && identity.kind) || '',
    phase: (identity && identity.phase) || '',
    key: (identity && typeof identity.key === 'string') ? identity.key : '',
  };
}

/**
 * One identity, normalized to the project-qualified spelling a QUARANTINE LEDGER row is keyed by. PURE.
 *
 * A `test` identity comes back as the canonical `test\0\0<file>` key: the FILE part has its leading project
 * directory mapped to that project's one canonical token (see the header), and the PHASE is dropped,
 * because a ledger row carries no gate phase — the phase a real identity carries is a property of the RUN
 * (`ctm-unit`, `ctm-changed`, …), so keeping it would make every ledger-covered red miss. This is the same
 * file-level spelling `quarantine-reconcile.js#unitForIdentity` mints for a row (`NO_PHASE`).
 *
 * A non-`test` identity (a lint command, a phase name) is returned verbatim: a quarantine row names a test
 * FILE, never a lint command or a phase, so it can never cover one.
 *
 * An identity's key may carry a `::case` tail (`file::case`); only the FILE part is normalized, and the tail
 * is dropped for comparison, exactly as a run's own `test` identity is file-level (its failing case rides
 * `reason`, never the key — `failure-identity.js#identitiesFromLog`).
 *
 * @param {{kind?: string, phase?: string, key?: string}|string} identity
 * @returns {string} the canonical identity key
 */
function normalizeIdentity(identity) {
  const { kind, phase, key } = fieldsOf(identity);
  if (kind !== 'test') return `${kind}\u0000${phase}\u0000${key}`;
  const file = canonicalFile(key);
  const tail = file.indexOf('::');
  return `test\u0000\u0000${tail === -1 ? file : file.slice(0, tail)}`;
}

/**
 * The identities a set of ACTIVE quarantine-ledger rows covers. PURE.
 *
 * Each row is keyed by its `repoFile` — the REPO-RELATIVE path `quarantine-reconcile.js#rowFor` joins from
 * the ledger's own project directory and the entry's `file` (so the run identity and the row are compared
 * in the same project-qualified spelling). A row with no `repoFile` (a malformed record), or one the
 * routing inverse could not map (`mapped === false`, a destination row for a file no tools checkout has),
 * covers nothing — a junk row can never advance the fence.
 *
 * Coverage is FILE-granular, exactly as the queue's own readers spell it
 * (`quarantine-reconcile.js#requestCoversIdentity`, `never-block-settle.js#releasedCovers`): a row a ledger
 * carries is the queue's promise that this FILE is known debt, whatever case it names.
 *
 * @param {Array<{repoFile?: string, mapped?: boolean}>} rows `quarantine-reconcile.js#readActiveQuarantineEntries` rows
 * @returns {Set<string>}
 */
function ledgerCoveredKeys(rows) {
  const covered = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.mapped === false) continue;
    const repoFile = row.repoFile;
    if (typeof repoFile !== 'string' || !repoFile) continue;
    covered.add(normalizeIdentity({ kind: 'test', phase: '', key: repoFile }));
  }
  return covered;
}

/**
 * The ACTIVE quarantine ledger of the repository at `repoRoot`, as the set of project-qualified identities
 * it covers (see `ledgerCoveredKeys`) — the input `fenceDecision` reads as `ledgerCovered`.
 *
 * Reuses the ONE existing ledger reader (`quarantine-reconcile.js#readActiveQuarantineEntries`: schema
 * validation, the 7-day expiry, per-destination ledgers and its own per-ledger error reporting) rather than
 * a second JSON reader. ASYNC (`fs.promises`), so it adds no synchronous fs call to a main thread.
 *
 * A read that cannot be answered is the EMPTY set: `readActiveQuarantineEntries` reports its own per-ledger
 * failures and never throws, and "nothing covered" only ever WITHHOLDS an advance — the fence then holds on
 * `new_failure` exactly as it did before this module existed.
 *
 * @param {string} repoRoot the VERIFIED repository root (`merge-first.js`'s `workdir`)
 * @param {{now?: Date}} [options]
 * @returns {Promise<Set<string>>}
 */
async function readLedgerCovered(repoRoot, { now = new Date() } = {}) {
  if (!repoRoot) return new Set();
  let read;
  try {
    read = await quarantineReconcile.readActiveQuarantineEntries(repoRoot, { now });
  } catch (error) {
    /* expected: an unreadable ledger is "nothing known", which only withholds an advance — the reader
       reports its own per-ledger failures and never throws, so this guards a future change from turning
       a read failure into a crash inside the verifier tick */
    void error;
    return new Set();
  }
  return ledgerCoveredKeys(read && read.entries);
}

// `git show <revision>:<relPath>` through the shared landing git wrapper (the same `runGitRaw`
// every other landing reader uses), so the at-revision ledger read needs NO checkout. A path not in that
// revision — or a git that cannot answer — is `null` ("no ledger there"), never a throw and never proof.
function gitShowAt(repoRoot, revision, relPath) {
  try {
    const res = git.runGitRaw(repoRoot, ['show', `${revision}:${relPath}`]);
    return res && res.status === 0 ? res.stdout : null;
  } catch (error) {
    /* expected: the path is not in that revision, or git cannot answer — "no ledger there", which only
       ever withholds coverage */
    void error;
    return null;
  }
}

/**
 * The ACTIVE quarantine ledger AT a revision, as the set of project-qualified keys it
 * covers — read WITHOUT a checkout ("main's head when the decision is made", so no second worktree
 * is created). The one reader is `fix-request.js#readActiveQuarantineEntriesAt` (its `git show` seam is
 * supplied here); the covered keys come from the SAME `ledgerCoveredKeys` the tip read uses, so the two
 * halves can never spell an identity differently.
 *
 * A read that cannot be answered is the EMPTY set: the reader fails closed (`known:false`) and never
 * throws, and "nothing covered" only ever WITHHOLDS an advance. ASYNC, and the git read is async at the
 * seam (`runGitRaw` is the one synchronous call, inside this module's async half).
 *
 * @param {string} repoRoot the VERIFIED checkout the git reads run in
 * @param {string} revision the commit whose ledgers are read (main's current head)
 * @param {{now?: Date, showFile?: Function}} [options]
 * @returns {Promise<Set<string>>}
 */
async function readLedgerCoveredAt(repoRoot, revision, { now = new Date(), showFile = null } = {}) {
  if (!repoRoot || !revision) return new Set();
  let read;
  try {
    const root = path.join(git.commonDir(repoRoot), 'landing');
    read = await fixRequest.readActiveQuarantineEntriesAt(root, String(revision), {
      repoRoot,
      showFile: typeof showFile === 'function' ? showFile : (rev, rel) => gitShowAt(repoRoot, rev, rel),
      discoverDestinations: quarantineReconcile.discoverDestinationLedgers,
    });
  } catch (error) {
    /* expected: an unreadable ledger at that revision is "nothing known", which only withholds an
       advance — the reader fails closed and never throws, so this guards a future change from turning a
       read failure into a crash inside the verifier tick */
    void error;
    return new Set();
  }
  return read && read.known ? ledgerCoveredKeys(read.active) : new Set();
}

/**
 * The OPEN fix-requests (`closed == null`) as `Map<normalizedKey, requestId>`, over
 * every unit's `identityKey` (`fix-request.js#unitKey`'s field). PURE.
 *
 * A request is OPEN while `closed` is null/absent — the queue's own rule (`fix-request.js#readFixRequests`
 * documents `closed == null` as open). A request with no id, or a unit with no `identityKey`, covers
 * nothing. Requests opened by this same run's red stream count: ownership
 * at decision time is the bar, not age.
 *
 * @param {Array<object>} requests `fix-request.js#readFixRequests` records
 * @returns {Map<string, string|null>}
 */
function openFixRequestKeys(requests) {
  const keys = new Map();
  for (const request of Array.isArray(requests) ? requests : []) {
    if (!request || request.closed != null) continue;
    const id = request.id === undefined || request.id === null ? null : String(request.id);
    for (const unit of Array.isArray(request.units) ? request.units : []) {
      const identityKey = unit && typeof unit.identityKey === 'string' ? unit.identityKey : '';
      if (!identityKey) continue;
      const normalized = normalizeIdentity(identityKey);
      if (!keys.has(normalized)) keys.set(normalized, id);
    }
  }
  return keys;
}

/**
 * The four coverage sources `fenceDecision` reads, gathered in ONE tick — the tip
 * ledger (`readLedgerCovered`), main's CURRENT-head ledger (`readLedgerCoveredAt` at
 * `refs/heads/<due.target>`), the OPEN main-red debt WITHOUT the at-or-before-V bound
 * (`fence-debt.js#readOpenDebt` `unbounded: true`) and the OPEN fix-requests (`openFixRequestKeys`).
 *
 * Called by `merge-first.js#runVerifier` on a FAIL, replacing the two-source `Promise.all`. EVERY read
 * degrades to "covers nothing" — an empty Set, or `null` for the two Map sources — and none may throw: a
 * coverage read must never turn into a crash inside the verifier tick (the whole point is that a red
 * whose evidence is late still lets the run be decided).
 *
 * @param {{ctx?: object|null, workdir?: string, due?: object|null}} o
 *   `ctx.root` the landing root, `ctx.cwd` the checkout the head ref and git reads run in, `due.target`
 *   the branch whose current head supplies `headLedgerCovered`
 * @returns {Promise<{publishedDebt: Map<string, object>|null, ledgerCovered: Set<string>,
 *   headLedgerCovered: Set<string>, openFixRequests: Map<string, string|null>|null}>}
 */
async function readFenceCoverage({ ctx = null, workdir = '', due = null } = {}) {
  const root = ctx && ctx.root ? ctx.root : null;
  const cwd = (ctx && ctx.cwd) || workdir || '';
  const target = due && due.target ? String(due.target) : '';
  const [publishedDebt, ledgerCovered, openFixRequests] = await Promise.all([
    readDebtSafe(root, workdir),
    readLedgerCovered(workdir),
    readFixRequestsSafe(root),
  ]);
  const head = cwd && target ? git.revParseOrNull(cwd, `refs/heads/${target}`) : null;
  const headLedgerCovered = head ? await readLedgerCoveredAt(cwd, head) : new Set();
  return { publishedDebt, ledgerCovered, headLedgerCovered, openFixRequests };
}

// The unbounded open-debt read, total: a null root or a read failure is `null` ("covers nothing").
// ASYNC so a REJECTED `readOpenDebt` is caught too — a `try`/`catch` around a returned promise would
// not: it rejects `Promise.all` inside `readFenceCoverage` and throws into the verifier tick.
async function readDebtSafe(root, workdir) {
  if (!root) return null;
  try {
    return await fenceDebt.readOpenDebt(root, workdir, { unbounded: true });
  } catch (error) {
    /* expected: a read that cannot be answered covers nothing — only ever withholds an advance */
    void error;
    return null;
  }
}

// The open fix-requests read, total: a null root or a read failure is `null` ("covers nothing").
async function readFixRequestsSafe(root) {
  if (!root) return null;
  try {
    return openFixRequestKeys(await fixRequest.readFixRequests(root));
  } catch (error) {
    /* expected: an unreadable fix-request store covers nothing — only ever withholds an advance */
    void error;
    return null;
  }
}

module.exports = { AGENT_TOKEN, CTM_TOKEN, PROJECT_DIR_TOKENS, normalizeIdentity, ledgerCoveredKeys, readLedgerCovered, readLedgerCoveredAt, openFixRequestKeys, readFenceCoverage };
