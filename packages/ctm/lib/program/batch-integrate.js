'use strict';

// The program BATCH INTEGRATOR — the code, not a session, that turns a batch of
// lane hand-ins into ONE batch commit plus at most one follow-up commit on top of it.
//
// WHY ITS OWN MODULE. lib/program/batch.js owns the hand-in and the close rule. The
// integration is the other half of the hand-in, and keeping it here holds both files inside the file-size
// budget. Nothing here is a second batch SELECTOR: membership is what the hand-in already wrote (hand-in
// order = rowid), and the conflict-preview shape is the queue's own — lib/landing/train.js
// #buildBatchTrain hands `onSkip(member, paths, head)` the `{base, paths}` preview and
// lib/landing/batch-evidence.js#copyConflictPreview normalizes exactly that shape for the evidence
// contract, so this module re-uses it instead of inventing a new one.
//
// THE ORDER, every step an INJECTED async dep so the unit tier runs on fakes:
//   (a) createIntegrationWorktree({repoRoot, batchId, base}) -> {dir, baseSha}: a FRESH worktree from
//       current main. lib/landing/train.js#addTrainWorktree is the same git call
//       (`worktree add --detach --lock`) but SYNC, so it is unusable on CTM's single event loop;
//       productionIntegrationDeps below does the async equivalent (main-thread-lint).
//   (b) mergeMember({dir, member}) in hand-in order. A conflicting member answers
//       {ok:false, conflictPreview}: it is aborted, marked `ejected` with the preview, and its lane
//       is woken with a `lane.stage`-style program event (the enqueue lib/program/escalation.js
//       uses). The remaining members keep merging — a conflicting member never blocks the rest.
//   (c) resetWorktreeToBase({dir, baseSha}) collapses the transient merge commits back to base, so
//       the combined tree really is ONE diff — and so `bash tools/regen-golden.sh --changed`, whose
//       default base is HEAD, sees the whole batch as its changed-path list.
//   (d) runGenerator({dir, command}) once per `.ctm.json#program.regenerate` entry (regenerate
//       all the generated-file families ONCE on the combined tree). A generator that exits non-zero
//       fails the batch closed — state `failed`, NO commit at all — with the command and its output
//       tail in the batch evidence.
//   (e) deps.classifyIsolated({repoRoot, files}) — the split as the INTEGRATED repo's own
//       tools/check-isolated-commit.js defines it, asked through that script's READ-ONLY
//       `--classify-json` mode: code plus companion goldens make the ONE batch commit; lint
//       baselines and quarantine.json go in a SEPARATE follow-up commit on top. Both go through the
//       NORMAL hook — `deps.commit` never passes --no-verify, and neither does this module. The
//       split is a SUBPROCESS and never an in-process load: lib/program/ ships in the npm payload
//       and the repo-root bin/ tree does not, so requiring that script here is a payload-closure
//       violation whichever form it takes. `splitIsolatedChanges(files, rule)` is the same split as
//       a PURE function of an injected rule, kept for the unit tier.
//   (f) `commit_sha`, `followup_sha`, `base_sha`, state `gating`, and the batch evidence
//       (`handin_spread_ms` = last - first hand-in, and `size`) on the batch row.
//   (g) THE HOOK POINT — WHERE A GATE VERDICT FOR A BATCH COMMIT ARRIVES. The batch commit's
//       pre-commit hook IS the batch's one full gate, and (e) is where it runs: `deps.commit`
//       is a normal `git commit` that never passes --no-verify, so a hook refusal rejects it (the
//       integration fails closed) and a PASS resolves with the sha. That single call is therefore
//       the one place the verdict exists — there is no gate-run RECORD to subscribe to (grep
//       `programBatch` outside lib/program/ + lib/storage/ + lib/migrations/ finds nothing, and no
//       caller of integrate() lives outside lib/program/). `deps.onGateVerdict` (OPTIONAL) is
//       issued from (f), after the batch row is written, and hands the decision to
//       lib/program/batch-verdict.js#onGateVerdict: PASS -> the one urgent landing submit, FAIL ->
//       attribute/eject/re-gate/bisect. Absent the dep, this file behaves exactly as it did before.
//       A subset re-integration (a bisect: `options.members`) is the same path with fewer
//       members, so a split's commit hook is a split's single gate — no second gate is invented.
//   (h) THE REF THE LANDING QUEUE CAN SEE. An earlier round left one production gap open:
//       `land submit` resolves the tip from a REF (`bin/land.js:1056 revParse(cwd,
//       branchRef(branch))`, and the CLI has no `--tip`), while (e) commits on a DETACHED integration
//       worktree — so nothing published a name for the batch tip. Once (e)'s commits succeed, and
//       before (f) writes the row, this module force-updates the local branch `program-batch/<batchId>`
//       to the TIP — the follow-up sha when
//       there is one, else the batch commit's — through the injected
//       `deps.publishBatchRef({repoRoot, ref, sha})`, IN THE MAIN REPO (never the worktree), and records
//       `batch_ref` in the evidence. `git update-ref` is the whole operation: it creates the ref, moves
//       it on a re-integration (a bisect round, or a retry of a `failed` batch), and never touches
//       the working tree or HEAD. A batch that ends `failed` deletes the ref again
//       (`deps.deleteBatchRef`, best-effort, from every failed exit) so refs never accumulate; the
//       `landed` half of that rule has no writer yet — nothing in lib/program moves a batch to
//       `landed` (lib/landing/queue.js's `landed` is the JOB's state) — so deletion is wired to the
//       ONE terminal transition that exists (see lib/program/batch-verdict.js#failBatch).
//   (i) FOLLOW-UP — THE RE-INTEGRATION DOOR. A batch the verdict handler is re-gating
//       (`ejectAndRegate`) or bisecting (`bisect`) sits in `gating`, and the state guard below refuses
//       a batch that already went through the integrator — so those rounds were unreachable.
//       `options.reintegrate: true` is the ONE caller-visible exception: it accepts a `gating` batch
//       (`gating` only — `integrating`/`landing`/`landed` stay refused, flag or not) and runs the
//       SAME steps (a)..(i) from a fresh worktree on CURRENT main, so a round is a normal integration
//       of a member SUBSET that MOVES the one `program-batch/<batchId>` ref. It is passed by exactly
//       one caller, lib/program/batch-verdict.js#productionVerdictDeps (`reintegrate`), which owns
//       `attempt`/`gate_budget.rounds` for the round. A round does NOT own the batch's FATE — the
//       caller keeps deciding after a refusal — so it also never deletes the ref: the ref stays where
//       the last successful round put it until the handler's own terminal `failed` removes it.
//
// THE DEPENDENCY CONTRACT (every one async; a missing one is a TypeError before anything runs):
//   deps.db, deps.mutate            the program store surface (the batch ops already landed)
//   deps.createIntegrationWorktree({repoRoot, batchId, base}) -> {dir, baseSha|null}
//   deps.mergeMember({dir, member, baseSha}) -> {ok:true} | {ok:false, conflictPreview:{base,paths}}
//       MUST NOT THROW — a conflict is the well-typed answer, not an exception
//   deps.abortMerge({dir}) -> void                        (best-effort; a no-op merge is fine)
//   deps.resetWorktreeToBase({dir, baseSha}) -> void
//   deps.changedFiles({dir, baseSha}) -> string[]         (repo-relative, NEW files included)
//   deps.classifyIsolated({repoRoot, files}) -> {batchFiles, followupFiles}
//       the split, decided by the tree being integrated; MUST NOT be an in-process load of a
//       repo-root bin/ script (see (e)). A failure fails the batch closed as `classify_failed`.
//   deps.runGenerator({dir, command, timeoutMs}) -> {ok, code, stdout, stderr}
//       MUST NOT THROW — a non-zero exit is the well-typed answer
//   deps.commit({dir, files, message}) -> {sha}           (normal hook; throws on a hook refusal)
//   deps.removeWorktree({dir, repoRoot}) -> void          (optional; cleanup is best-effort)
//   deps.publishBatchRef({repoRoot, ref, sha}) -> void    (optional; see (h))
//   deps.deleteBatchRef({repoRoot, ref}) -> void          (optional; best-effort)
//   deps.onGateVerdict({batchId, commitSha, followupSha}) -> void  (optional; see (g))
//   deps.generators | deps.readGenerators({dir})          (optional; else `.ctm.json` is read)
//   deps.router.enqueue({programId, target, kind, payload}) (optional; else programEventEnqueue)
//   deps.now, deps.baseBranch, deps.generatorTimeoutMs, deps.repoRoot   (optional)
//
// THE OPTIONS CONTRACT: `worktreeRoot`, `members` (a subset) and — (i) —
// `reintegrate: true`, the flag that lets ONE already-`gating` batch be integrated again.

const path = require('node:path');
const fsp = require('node:fs').promises;

const { ProgramError } = require('./staffing');
const { getBatch, listBatchMembers, getLane } = require('./store-read');
// The trust list for repo-local configuration — the SAME module the landing lane's
// `loadTargetLandingConfig` refuses through, so both lanes answer with one sentence and one command.
const trustedRepos = require('../trusted-repos');

// Async, time-bounded process execution. main-thread-lint forbids a SYNC spawn in lib/** and a bare
// `execFile(` call site; keeping the promisified reference in a variable, exactly as
// lib/program/batch.js#gitRead does, is the shape that passes it.
const execFileAsync = require('node:util').promisify(require('node:child_process').execFile);

/**
 * One process, always answering `{stdout, stderr}`.
 *
 * WHY NOT `const { stdout } = await execFileAsync(...)`. `packages/ctm/lib/
 * hermetic-agent-child-process-preload.js` re-wraps `child_process.execFile` for the test suite, and
 * the wrapper keeps the callback but DROPS `util.promisify.custom` — so there `promisify(execFile)`
 * resolves with the bare stdout STRING, `{ stdout }` destructuring is undefined, and every git read
 * silently comes back empty (the hazard lib/harness-model-profile.js:15-24 and
 * lib/background-stop.js:242-248 document). Normalizing here is correct in both environments.
 */
async function runProcess(file, args, options) {
  const result = await execFileAsync(file, args, options);
  if (result && typeof result === 'object') {
    return {
      stdout: String(result.stdout === undefined || result.stdout === null ? '' : result.stdout),
      stderr: String(result.stderr === undefined || result.stderr === null ? '' : result.stderr),
    };
  }
  return { stdout: String(result === undefined || result === null ? '' : result), stderr: '' };
}

const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const DEFAULT_GENERATOR_TIMEOUT_MS = 900_000;
// The classification is one short node process reading a file list — no repository walk, no test.
const DEFAULT_CLASSIFY_TIMEOUT_MS = 60_000;
// The batch commit's pre-commit hook IS the one full gate, so this bound must clear the queue's
// own gate budget (.ctm.json#landing.gates[0].timeoutSeconds = 10800 — three hours).
const DEFAULT_COMMIT_TIMEOUT_MS = 10_800_000;
const OUTPUT_TAIL_CHARS = 2000;
const ADD_PATH_CHUNK = 64;
// `integrating` and everything after it means the batch already went through the integrator; a second
// call is refused rather than re-running generators on a tree somebody is already gating. `failed` is
// deliberately NOT here: a failed batch is the one a caller may retry. Per (i): a `gating` batch is
// re-integrable through the ONE flag `options.reintegrate` — the eject-and-regate/bisect rounds — and
// nothing else opens this guard.
const INTEGRATED_STATES = Object.freeze(['integrating', 'gating', 'landing', 'landed']);
// The one state the flag above unlocks (the batch is between rounds, nobody is gating it).
const REINTEGRATABLE_STATE = 'gating';
// The local branch namespace a batch's proven tip is published under. One batch, one ref, for
// the batch's whole life — a re-integration MOVES it rather than adding a second name.
const BATCH_REF_NAMESPACE = 'program-batch';
const REF_HEADS_PREFIX = 'refs/heads/';

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function nowMsOf(deps) {
  if (typeof deps.now !== 'function') return Date.now();
  const value = deps.now();
  if (value instanceof Date) return value.getTime();
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
}

function toIso(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function finiteMs(value, fallback) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : fallback;
}

/** The last `max` characters of a generator's output — the "output tail" a failure reports. */
function outputTail(text, max = OUTPUT_TAIL_CHARS) {
  const value = String(text === undefined || text === null ? '' : text);
  return value.length <= max ? value : value.slice(value.length - max);
}

// --- the pure pieces (the evidence arithmetic, the split, the dep contract) ------------------------

/**
 * `handin_spread_ms` = last hand-in - first hand-in, in the batch's own hand-in order.
 * Members whose clock never landed (a row written before the column existed, or an injected store
 * that omits it) answer null rather than a fabricated zero.
 */
function handinSpreadMs(members) {
  const list = Array.isArray(members) ? members : [];
  if (!list.length) return null;
  const first = Date.parse(String(list[0].handedInAt === undefined ? '' : list[0].handedInAt));
  const last = Date.parse(String(list[list.length - 1].handedInAt === undefined ? '' : list[list.length - 1].handedInAt));
  if (!Number.isFinite(first) || !Number.isFinite(last)) return null;
  return Math.max(0, last - first);
}

/**
 * A BISECT round re-integrates a SUBSET of the batch's members, so `members`
 * names the ticket ids to include. Absent — every caller before this round — is the whole batch, in
 * hand-in order, exactly as before. An unknown id is simply not in this tree; it is the caller's
 * attribution that named it, and inventing a member here would make the elimination unsound.
 */
function filterMembers(members, subset) {
  if (!Array.isArray(subset) || !subset.length) return members;
  const wanted = new Set(subset.map((ticket) => String(ticket)));
  return members.filter((member) => wanted.has(String(member.ticketId)));
}

/**
 * The queue's `conflictPreview` shape ({base, paths}, lib/landing/train.js#buildBatchTrain →
 * lib/landing/batch-evidence.js#copyConflictPreview), normalized: an absent preview is an empty path
 * list with the integration base as the head it was measured against.
 */
function normalizeConflictPreview(raw, baseSha) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const paths = Array.isArray(source.paths) ? source.paths.map((entry) => String(entry)).filter(Boolean) : [];
  const base = nonEmptyString(source.base) ? String(source.base).trim() : (baseSha === undefined ? null : baseSha);
  return { base: base === null ? null : String(base), paths };
}

/**
 * The isolation rule, INJECTED — this module never re-implements which file is a golden, a lint ratchet or
 * a quarantine ledger, and never loads the rule itself (see (e) in the header: lib/program/ ships in
 * the npm payload, the repo-root bin/ tree does not). Production asks the integrated repo's own
 * `tools/check-isolated-commit.js --classify-json` through `deps.classifyIsolated`; the unit tier hands
 * the real `{isSensitive, isCompanionGolden}` over. A missing or malformed rule is a TypeError, not a
 * silent "nothing is sensitive" (which would put a ratchet edit in the batch commit).
 * @param {{isSensitive:Function, isCompanionGolden:Function}} rule
 */
function requireG6Rule(rule) {
  if (!rule || typeof rule.isSensitive !== 'function' || typeof rule.isCompanionGolden !== 'function') {
    throw new TypeError('program/batch-integrate: splitIsolatedChanges needs an injected {isSensitive, isCompanionGolden} rule');
  }
  return rule;
}

/**
 * (e)'s split, decided by the rule's own predicates. A golden whose source scope is also in the changed
 * set is a COMPANION golden and rides in the batch commit (tools/check-isolated-commit.js:38-63);
 * quarantine.json and lint ratchets — and a golden whose source scope did NOT change — go to the
 * follow-up commit, which is therefore a valid isolated commit on its own. PURE: the whole rule
 * arrives as an argument, so this is the same answer the integrated repo's own script computes.
 * @param {string[]} files repo-relative changed paths
 * @param {{isSensitive:Function, isCompanionGolden:Function}} rule
 * @returns {{batchFiles:string[], followupFiles:string[]}}
 */
function splitIsolatedChanges(files, rule) {
  const { isSensitive, isCompanionGolden } = requireG6Rule(rule);
  const list = Array.isArray(files) ? files.map((file) => String(file)).filter(Boolean) : [];
  const followup = new Set(list.filter((file) => isSensitive(file) && !isCompanionGolden(file, list)));
  return {
    batchFiles: list.filter((file) => !followup.has(file)),
    followupFiles: list.filter((file) => followup.has(file)),
  };
}

/**
 * The answer `deps.classifyIsolated` must produce, validated: two arrays of repo-relative paths that
 * PARTITION the changed set. A dep that answers something else (a crashed script's empty stdout, a
 * renamed field) is `classify_failed` — never a batch commit that silently drops files the caller
 * asked it to integrate.
 * @param {object} raw the dep's answer
 * @param {string[]} changed the file list the split was asked about
 * @param {string} source what to name in the refusal
 * @returns {{batchFiles:string[], followupFiles:string[]}}
 */
function normalizeSplitIsolated(raw, changed, source) {
  const name = String(source || 'classifyIsolated');
  const lists = raw && typeof raw === 'object' && Array.isArray(raw.batchFiles) && Array.isArray(raw.followupFiles)
    ? {
      batch: raw.batchFiles.map((file) => String(file)).filter(Boolean),
      followup: raw.followupFiles.map((file) => String(file)).filter(Boolean),
    }
    : null;
  if (!lists) {
    throw refuse('classify_failed', `${name} did not answer {batchFiles, followupFiles}.`, { source: name });
  }
  const asked = new Set((Array.isArray(changed) ? changed : []).map((file) => String(file)).filter(Boolean));
  const answered = new Set([...lists.batch, ...lists.followup]);
  const missing = [...asked].filter((file) => !answered.has(file));
  if (missing.length || answered.size !== asked.size) {
    throw refuse('classify_failed', `${name} did not classify every changed file.`, {
      source: name, missing, unexpected: [...answered].filter((file) => !asked.has(file)),
    });
  }
  return { batchFiles: lists.batch, followupFiles: lists.followup };
}

/**
 * The local branch name this batch's proven tip is published under — what
 * `land submit --branch <name>` is given (`bin/land.js:1055 branchRef(name)` -> `refs/heads/<name>`),
 * and what the batch evidence records as `batch_ref`. The SHORT form: it is the name a reader and the
 * CLI both use, and `refs/heads/` is added in exactly one place (`batchRefSpec`).
 * @param {string} batchId
 * @returns {string}
 */
function batchRefName(batchId) {
  return `${BATCH_REF_NAMESPACE}/${String(batchId === undefined || batchId === null ? '' : batchId).trim()}`;
}

/** The same name as a full ref, which is what `git update-ref` wants. */
function batchRefSpec(batchId) {
  return `${REF_HEADS_PREFIX}${batchRefName(batchId)}`;
}

function batchCommitMessage(batchId, members, mergedCount) {
  const lines = [
    `program(${batchId}): integrate ${mergedCount} lane change(s)`,
    '',
    ...members.map((member) => `- ${member.ticketId} (${member.branch} @ ${member.tip})`),
  ];
  return `${lines.join('\n')}\n`;
}

function followupCommitMessage(batchId) {
  return [
    `program(${batchId}): G-6 follow-up (lint baselines / quarantine)`,
    '',
    'Split out of the batch commit above so a reviewer can trust that a diff touching test',
    'infrastructure is test infrastructure (tools/check-isolated-commit.js).',
    '',
  ].join('\n');
}

/** The `program.regenerate` list: an array of command strings (a {run} object is accepted too). */
function normalizeGeneratorList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((entry) => (typeof entry === 'string' ? entry : entry && typeof entry.run === 'string' ? entry.run : ''))
    .map((command) => command.trim())
    .filter(Boolean);
}

/**
 * `.ctm.json#program.regenerate` is a list of SHELL COMMANDS, so a repository that is
 * not on this machine's trust list may not supply one. The predicate is `lib/trusted-repos.js`'s own
 * (`isTrustedConfigDir`) — no second trust rule — and it is read AT USE TIME, never cached, so a
 * revocation applies to the next integration. The refusal is the SAME sentence and the SAME loopback
 * command the landing lane refuses with (`trustedRepos.untrustedRepoMessage` / `trustCommand`), carried
 * on a `repo_not_trusted` error like `lib/landing/config.js#repoNotTrustedError`'s.
 *
 * ENFORCEMENT. The predicate itself decides whether there is a trust question at all: with
 * `repo_trust_enforce` off — the ordinary state of a CTM that has never written the flag, and every
 * state where the read failed — it answers `true` for every directory, so nothing is refused and this
 * function is a no-op. Only with enforcement on does it compare the directory's REPO ROOT against
 * `trusted_repo_roots`.
 *
 * WHICH DIRECTORY IS CHECKED. The trust identity is the REPO ROOT (contract rule 4), so the combined
 * tree — a `git worktree` the integrator cut from `deps.repoRoot` — resolves to the same root as
 * `deps.repoRoot` itself and a worktree of a trusted root is trusted either way. `deps.repoRoot` is
 * preferred when the dep set carries it (the repository whose own committed config this is); with no
 * `repoRoot` the config file's own directory is checked, which resolves to the same root.
 *
 * @param {{repoRoot?:string}} deps the integration dep set
 * @param {string} configDir the directory the `.ctm.json` was read from
 * @throws {ProgramError} code `repo_not_trusted`, nothing spawned
 */
function requireTrustedRepoForGenerators(deps, configDir) {
  const dir = nonEmptyString(deps && deps.repoRoot) ? String(deps.repoRoot) : String(configDir);
  if (trustedRepos.isTrustedConfigDir(dir)) return;
  const readError = trustedRepos.lastReadError();
  throw refuse('repo_not_trusted', trustedRepos.untrustedRepoMessage(dir, { readError }), {
    repoRoot: dir,
    configDir: dir,
    setting: trustedRepos.SETTING_KEY,
    readError,
    next_step: `Trust ${dir} on the machine itself: ${trustedRepos.trustCommand(dir)} — then re-run the integration.`,
  });
}

/**
 * Where the generator list comes from: the injected array, then the injected reader, then the
 * combined tree's OWN `.ctm.json#program.regenerate` (wired once, in the repo root config).
 * A missing `.ctm.json` is "no generators" (a fixture, or an older repo); an UNPARSABLE one is
 * a typed refusal — silently regenerating nothing is exactly the staleness this rule exists to prevent.
 *
 * A NON-EMPTY list is repo-local config that runs code, so it is gated
 * (`requireTrustedRepoForGenerators`) before anything can spawn; a list that resolves to nothing runs
 * nothing, so a repo whose `.ctm.json` declares no generator behaves exactly as today.
 */
async function resolveGenerators(deps, dir) {
  if (Array.isArray(deps.generators)) return normalizeGeneratorList(deps.generators);
  if (typeof deps.readGenerators === 'function') return normalizeGeneratorList(await deps.readGenerators({ dir }));
  const configPath = path.join(String(dir), '.ctm.json');
  let raw = null;
  try {
    raw = await fsp.readFile(configPath, 'utf8');
  } catch (error) {
    /* expected: a tree with no .ctm.json (a fixture repo, or an older checkout) declares no generators */
    return [];
  }
  let parsed = null;
  try {
    parsed = JSON.parse(String(raw));
  } catch (error) {
    throw refuse('regenerate_config_invalid', `.ctm.json is not valid JSON: ${configPath}`, { path: configPath });
  }
  const generators = normalizeGeneratorList(parsed && parsed.program ? parsed.program.regenerate : null);
  if (generators.length) requireTrustedRepoForGenerators(deps, dir);
  return generators;
}

function requireIntegrationDeps(deps) {
  if (!deps || !deps.db) throw new TypeError('program/batch-integrate: deps.db is required');
  if (typeof deps.mutate !== 'function') throw new TypeError('program/batch-integrate: deps.mutate is required');
  for (const name of [
    'createIntegrationWorktree', 'mergeMember', 'abortMerge', 'resetWorktreeToBase', 'changedFiles',
    'classifyIsolated', 'runGenerator', 'commit',
  ]) {
    if (typeof deps[name] !== 'function') throw new TypeError(`program/batch-integrate: deps.${name} is required`);
  }
}

// --- the integrator ------------------------------------------------------------------------------

/** One `lane.stage`-style event to the EJECTED LANE (the router when wired, the store otherwise). */
async function enqueueEjectionEvent({ batchId, programId, member, lane, preview }, deps) {
  const payload = {
    reason: 'batch_ejected',
    batch_id: batchId,
    // (empty-lane-notice, A): the identity the renderer resolves (`slug`/`ticket_id`), so the row
    // never renders `lane : unknown`. `lane` is kept for back-compat.
    slug: lane && lane.slug ? String(lane.slug) : String(member.ticketId),
    ticket_id: lane && lane.ticketId ? String(lane.ticketId) : String(member.ticketId),
    lane: lane && lane.slug ? String(lane.slug) : member.ticketId,
    branch: member.branch,
    conflict_preview: preview,
  };
  const target = lane && nonEmptyString(lane.ctmSessionId) ? String(lane.ctmSessionId) : '';
  try {
    if (deps.router && typeof deps.router.enqueue === 'function') {
      await deps.router.enqueue({ programId, target, kind: 'lane.stage', payload });
      return;
    }
    const at = nowMsOf(deps);
    await deps.mutate('programEventEnqueue', {
      programId,
      targetCtmSessionId: target,
      kind: 'lane.stage',
      payloadJson: JSON.stringify(payload),
      nextRetryAtMs: at,
      createdAtMs: at,
    });
  } catch (error) {
    // REPORT: the ejection itself already happened in the batch rows; a refused enqueue must not
    // undo it (the same disposition lib/program/escalation.js#enqueueStageEvent uses).
    console.error('[program-integrate] ejection event enqueue failed:', (error && error.message) || error);
  }
}

/** Best-effort integration-worktree removal; a cleanup failure never turns a result into a throw. */
async function cleanupWorktree(deps, dir, repoRoot) {
  if (!dir || typeof deps.removeWorktree !== 'function') return;
  try {
    await deps.removeWorktree({ dir, repoRoot });
  } catch (error) {
    // REPORT: the worktree is left for the next `git worktree prune`; the integration result stands.
    console.error('[program-integrate] could not remove the integration worktree:', (error && error.message) || error);
  }
}

/**
 * A batch that ends `failed` must not leave its published ref behind. Best-effort and quiet —
 * a ref nobody could delete never changes the batch's own state (the disposition the worktree cleanup
 * and the ejection-event tails use). `git update-ref -d` on a ref that was never published is a no-op,
 * so this is safe to call from every failed exit, ref published or not.
 */
async function deleteBatchRefQuietly(deps, batchId) {
  if (typeof deps.deleteBatchRef !== 'function') return;
  try {
    await deps.deleteBatchRef({ repoRoot: String(deps.repoRoot || process.cwd()), ref: batchRefSpec(batchId) });
  } catch (error) {
    // REPORT: the batch is already `failed`; the stale ref is `git update-ref -d`'s to remove later.
    console.error('[program-integrate] could not delete the batch ref:', (error && error.message) || error);
  }
}

/** The one fail-closed exit: the batch records `failed` with its evidence and makes NO commit. */
async function failClosed(deps, id, evidence, reason, extra = {}, options = {}) {
  const at = nowMsOf(deps);
  const record = { ...evidence, reason, ...extra, failed_at: toIso(at) };
  await deps.mutate('programBatchSetState', {
    id, state: 'failed', closedReason: reason, evidence: record, updatedAt: toIso(at),
  });
  // (h): `failed` is a terminal transition, so a ref THIS run published dies with it. The early exits
  // that reach here before any commit (`no_members`, `all_members_ejected`, `generator_failed`,
  // `nothing_to_integrate`) never published one and cannot inherit a stale one — every path that leaves
  // a ref behind clears it (`markFailedQuietly`, and the publish failure in (h) itself) — so they spawn
  // no git at all. (i): inside a re-integration round this `failed` is NOT terminal — the caller keeps
  // the batch alive — so the round RETAINS the ref (`options.retainRef`).
  if (evidence.batch_ref && options.retainRef !== true) await deleteBatchRefQuietly(deps, id);
  return { batch_id: id, state: 'failed', reason, ...extra, base_sha: evidence.base_sha || null, commit_sha: null, followup_sha: null, ejected: evidence.ejected || [] };
}

async function integrateInner(batchId, options, deps) {
  const db = deps.db;
  const row = getBatch(db, batchId);
  if (!row) throw refuse('batch_unknown', `Unknown program batch ${batchId}.`, { batch_id: batchId });
  // (i) The re-integration rounds (`ejectAndRegate`, `bisect`) enter here on a `gating`
  // batch. The flag is the ONLY way past the guard, and it unlocks `gating` ALONE: `integrating` is a
  // run already in flight and `landing`/`landed` are past the point of no return.
  const reintegrate = options.reintegrate === true;
  const reintegratable = reintegrate && row.state === REINTEGRATABLE_STATE;
  if (INTEGRATED_STATES.includes(row.state) && !reintegratable) {
    throw refuse('batch_already_integrated', `Batch ${batchId} is already ${row.state}.`, { batch_id: batchId, state: row.state });
  }
  // A re-integration round does not own the batch's fate (`batch-verdict.js` writes the row after the
  // round answers), so every fail-closed exit of a round keeps the ref the last good round published.
  const retainRef = reintegrate;
  const failClosedHere = (reason, extra) => failClosed(deps, batchId, evidence, reason, extra, { retainRef });

  const members = filterMembers(listBatchMembers(db, batchId), options.members);
  const evidence = {
    handin_spread_ms: handinSpreadMs(members),
    size: members.length,
    members: members.map((member) => member.ticketId),
    generators: [],
    ejected: [],
  };
  // (i): the round's own footprint in the evidence — the handler's later write re-derives its own.
  if (reintegrate) evidence.reintegrate = true;
  if (Array.isArray(options.members) && options.members.length) evidence.members_subset = true;
  await deps.mutate('programBatchSetState', { id: batchId, state: 'integrating', updatedAt: toIso(nowMsOf(deps)) });
  if (!members.length) return failClosedHere('no_members');

  // (a) a fresh worktree from current main.
  const worktreeRoot = String(options.worktreeRoot || deps.repoRoot || process.cwd());
  const worktree = await deps.createIntegrationWorktree({
    repoRoot: worktreeRoot, batchId, base: String(deps.baseBranch || 'main'),
  });
  const dir = String(worktree.dir);
  const baseSha = worktree.baseSha === undefined || worktree.baseSha === null ? null : String(worktree.baseSha);
  evidence.base_sha = baseSha;

  // (b) merge in hand-in order; a conflicting member is ejected and the batch carries on.
  for (const member of members) {
    const outcome = await deps.mergeMember({ dir, member, baseSha });
    if (outcome && outcome.ok) {
      await deps.mutate('programBatchMemberSetState', { batchId, ticketId: member.ticketId, state: 'merged' });
      continue;
    }
    const preview = normalizeConflictPreview(outcome && outcome.conflictPreview, baseSha);
    await deps.abortMerge({ dir });
    await deps.mutate('programBatchMemberSetState', {
      batchId, ticketId: member.ticketId, state: 'ejected', ejectReason: JSON.stringify(preview),
    });
    const record = { ticket_id: member.ticketId, conflict_preview: preview };
    evidence.ejected.push(record);
    await enqueueEjectionEvent(
      { batchId, programId: row.programId, member, lane: getLane(db, member.ticketId), preview }, deps,
    );
  }
  const merged = members.length - evidence.ejected.length;
  if (!merged) {
    await cleanupWorktree(deps, dir, worktreeRoot);
    return failClosedHere('all_members_ejected');
  }

  // (c) collapse the transient merge commits so the combined tree is ONE diff vs base.
  await deps.resetWorktreeToBase({ dir, baseSha });

  // (d) every generator, once, on the combined tree.
  const generators = await resolveGenerators(deps, dir);
  for (const command of generators) {
    const result = await deps.runGenerator({ dir, command, timeoutMs: deps.generatorTimeoutMs });
    const receipt = {
      command,
      ok: Boolean(result && result.ok),
      code: result && result.code !== undefined && result.code !== null ? Number(result.code) : null,
      tail: outputTail(result && (result.stderr || result.stdout)),
    };
    evidence.generators.push(receipt);
    if (!receipt.ok) {
      await cleanupWorktree(deps, dir, worktreeRoot);
      return failClosedHere('generator_failed', { generator: receipt });
    }
  }

  // (e) the split, then the two commits through the NORMAL hook. The rule comes from the
  // integration WORKTREE — a checkout of the repo being integrated, whose own pre-commit hook is what
  // checks the batch commit — and a split nobody could compute fails closed rather than committing a
  // guessed file list (the same disposition a failed generator gets).
  const changed = await deps.changedFiles({ dir, baseSha });
  let split = null;
  try {
    split = normalizeSplitIsolated(await deps.classifyIsolated({ repoRoot: dir, files: changed }), changed, 'deps.classifyIsolated');
  } catch (error) {
    await cleanupWorktree(deps, dir, worktreeRoot);
    return failClosedHere('classify_failed', {
      classify: { files: changed.length, message: outputTail((error && error.message) || error, 500) },
    });
  }
  const { batchFiles, followupFiles } = split;
  evidence.changed_files = [...batchFiles, ...followupFiles];
  evidence.followup_files = followupFiles;
  if (!batchFiles.length) {
    // Every change was a ratchet ledger edit and no member touched code: there is nothing to gate.
    await cleanupWorktree(deps, dir, worktreeRoot);
    return failClosedHere('nothing_to_integrate');
  }
  const batchCommit = await deps.commit({ dir, files: batchFiles, message: batchCommitMessage(batchId, members, merged) });
  let followupSha = null;
  if (followupFiles.length) {
    const followup = await deps.commit({ dir, files: followupFiles, message: followupCommitMessage(batchId) });
    followupSha = followup && followup.sha ? String(followup.sha) : null;
  }

  // (f) the batch row: three shas, state `gating`, and the two evidence numbers.
  const commitSha = batchCommit && batchCommit.sha ? String(batchCommit.sha) : null;
  evidence.commit_sha = commitSha;
  evidence.followup_sha = followupSha;

  // (h) publish the TIP under a ref the landing queue can resolve, IN THE MAIN REPO — the
  // commits above are on a detached worktree, and `land submit` has no `--tip` (see the header). Done
  // BEFORE (g), because the PASS handler's one submit names this branch.
  const tipSha = followupSha || commitSha;
  const ref = batchRefSpec(batchId);
  if (typeof deps.publishBatchRef === 'function') {
    try {
      await deps.publishBatchRef({ repoRoot: String(deps.repoRoot || worktreeRoot), ref, sha: tipSha });
    } catch (error) {
      // A proven tip whose ref cannot be published cannot be landed, so this fails closed like a failed
      // generator: NO queue write, batch `failed` (which is re-integrable). The ref is cleared
      // explicitly, because a refusal here can leave an EARLIER round's ref pointing at a tip this
      // batch no longer stands behind — except inside a re-integration round (i), where the caller
      // still owns the batch and a later round may move that ref onto a good tip.
      await cleanupWorktree(deps, dir, worktreeRoot);
      if (!retainRef) await deleteBatchRefQuietly(deps, batchId);
      return failClosedHere('publish_ref_failed', {
        ref, message: outputTail((error && error.message) || error, 500),
      });
    }
    evidence.batch_ref = batchRefName(batchId);
  }

  await deps.mutate('programBatchSetState', {
    id: batchId,
    state: 'gating',
    baseSha,
    commitSha,
    followupSha,
    evidence,
    updatedAt: toIso(nowMsOf(deps)),
  });
  await cleanupWorktree(deps, dir, worktreeRoot);

  // (g) THE HOOK POINT (see the header): the one gate has just PASSED — the batch commit's
  // pre-commit hook accepted the tree — so hand the verdict over. Issued AFTER the `gating` write
  // above so the handler's own transition (`landing`, or an ejection and a re-gate) is the last
  // word on the row. A handler that throws must not lose the integration that already succeeded:
  // REPORT and keep it (the same disposition as the ejection-event and cleanup tails).
  if (typeof deps.onGateVerdict === 'function') {
    try {
      await deps.onGateVerdict({ batchId, commitSha, followupSha, programId: row.programId });
    } catch (error) {
      console.error('[program-integrate] gate-verdict handling failed:', (error && error.message) || error);
    }
  }
  // Re-read so the answer names the row's REAL state when a handler moved it (`landing`, or back to
  // `integrating` behind an ejection). With no handler this is still `gating`, exactly as before.
  const settled = getBatch(db, batchId);

  return {
    batch_id: batchId,
    state: settled && settled.state ? String(settled.state) : 'gating',
    base_sha: baseSha,
    commit_sha: commitSha,
    followup_sha: followupSha,
    batch_ref: evidence.batch_ref || null,
    ejected: evidence.ejected,
    size: evidence.size,
    handin_spread_ms: evidence.handin_spread_ms,
    generators: evidence.generators.map((receipt) => receipt.command),
  };
}

/**
 * `integrate(batchId, { worktreeRoot })`, in full.
 * @param {string} batchId the CLOSED batch to integrate
 * @param {{worktreeRoot?:string, members?:string[], reintegrate?:boolean}} options `members`
 *   restricts the integration to those ticket ids — a bisect round integrates one half of the
 *   batch; `reintegrate: true` (see (i)) is the flag that lets a batch already in `gating` be
 *   integrated again, and is passed by exactly one caller,
 *   lib/program/batch-verdict.js#productionVerdictDeps.
 * @param {object} deps see the dependency contract at the top of this file
 * @returns {Promise<{batch_id:string, state:string, base_sha:string|null, commit_sha:string|null,
 *   followup_sha:string|null, batch_ref:string|null, ejected:Array, size?:number,
 *   handin_spread_ms?:number|null}>}
 */
async function integrate(batchId, options = {}, deps = {}) {
  const id = String(batchId || '').trim();
  if (!id) throw refuse('invalid_request', 'integrate needs a batch id.', { field: 'batch_id' });
  requireIntegrationDeps(deps);
  // (i): a re-integration round does not own the batch's fate (its caller writes the row afterwards),
  // so it never deletes the ref — see `retainRef` in integrateInner.
  const retainRef = (options || {}).reintegrate === true;
  try {
    return await integrateInner(id, options || {}, deps);
  } catch (error) {
    // RETHROW — after marking the batch failed, so an unexpected git/infra failure never leaves the
    // batch stuck in `integrating` (which a retry refuses). The caller still gets the real error.
    //
    // `repo_not_trusted` is the ONE typed refusal that is not the caller's answer. The
    // batch did nothing wrong and nothing was spawned — the owner only has to trust the repo — so the
    // batch ends `failed` (a state a retry accepts: `INTEGRATED_STATES` is integrating/gating/landing/
    // landed) instead of staying `integrating`, where the same retry would be refused as
    // `batch_already_integrated`. Same disposition every other integration failure gets; the typed
    // refusal is still rethrown, so the caller keeps the trust message and `batch-verdict.js`'s own
    // reading of a ProgramError.
    const force = !!(error && error.code === 'repo_not_trusted');
    await markFailedQuietly(deps, id, error, { retainRef, force });
    throw error;
  }
}

async function markFailedQuietly(deps, id, error, options = {}) {
  // A typed refusal is the caller's answer (unknown batch, already integrated), never a state change —
  // unless the caller passed `force`, which `integrate()` does for `repo_not_trusted` alone (see there:
  // that refusal leaves a RETRIABLE batch, not a caller-owned one).
  const forced = options.force === true;
  if (error instanceof ProgramError && !forced) return;
  // A forced refusal records its own CODE as the row's reason, so the row says WHY it failed
  // (`repo_not_trusted`) and not the generic `integrate_failed` a thrown infra failure gets.
  const reason = forced && error && typeof error.code === 'string' && error.code ? error.code : 'integrate_failed';
  try {
    await deps.mutate('programBatchSetState', {
      id,
      state: 'failed',
      closedReason: reason,
      evidence: { reason, message: outputTail((error && error.message) || error, 500) },
      updatedAt: toIso(nowMsOf(deps)),
    });
  } catch (inner) {
    // REPORT: the caller still receives the original error; the row is a convenience, not the proof.
    console.error('[program-integrate] could not mark the batch failed:', (inner && inner.message) || inner);
  }
  // (h): this is a `failed` transition too (a hook refusal is the common one), so the ref goes with it —
  // unless this was a re-integration round (i), where the handler still owns the batch.
  if (options.retainRef !== true) await deleteBatchRefQuietly(deps, id);
}

// --- the production wiring ------------------------------------------------------------------------
//
// Every git or process step an async execFile with an explicit timeout: a batch integration runs on
// CTM's single event loop, so no sync spawn may appear here (main-thread-lint), and no step may hang
// a session forever. The worktree location mirrors lib/landing/train.js#trainsRoot: `<repo>/
// .worktrees/` when that directory is git-ignored (so it never shows up as untracked dirt), else the
// queue's own `<common-dir>/landing/trains/` fallback.

/**
 * @param {{repoRoot?:string, baseBranch?:string, env?:object, gitTimeoutMs?:number,
 *   generatorTimeoutMs?:number, commitTimeoutMs?:number, classifyTimeoutMs?:number}} options
 * @returns {object} the dependency set `integrate` expects
 */
function productionIntegrationDeps(options = {}) {
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const gitTimeoutMs = finiteMs(options.gitTimeoutMs, DEFAULT_GIT_TIMEOUT_MS);
  const generatorTimeoutMs = finiteMs(options.generatorTimeoutMs, DEFAULT_GENERATOR_TIMEOUT_MS);
  const commitTimeoutMs = finiteMs(options.commitTimeoutMs, DEFAULT_COMMIT_TIMEOUT_MS);
  const classifyTimeoutMs = finiteMs(options.classifyTimeoutMs, DEFAULT_CLASSIFY_TIMEOUT_MS);
  const baseBranch = String(options.baseBranch || 'main');
  const repoRoot = String(options.repoRoot || process.cwd());

  async function git(dir, args, timeoutMs) {
    const { stdout } = await runProcess('git', ['--no-optional-locks', ...args], {
      cwd: dir, timeout: timeoutMs || gitTimeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env,
    });
    return String(stdout || '');
  }

  /** A git probe whose non-zero exit is an ANSWER (`check-ignore` on a path that is not ignored). */
  async function gitOk(dir, args, timeoutMs) {
    try {
      await git(dir, args, timeoutMs);
      return true;
    } catch (error) {
      // HANDLE: a non-zero probe is a boolean answer here, never a batch failure.
      return false;
    }
  }

  return {
    repoRoot,
    baseBranch,
    generatorTimeoutMs,

    async createIntegrationWorktree({ repoRoot: root, batchId, base }) {
      const commonRaw = (await git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
      const commonDir = commonRaw || path.join(root, '.git');
      let trainsDir = path.join(commonDir, 'landing', 'trains');
      if (path.basename(commonDir) === '.git') {
        const repoDir = path.dirname(commonDir);
        if (await gitOk(repoDir, ['check-ignore', '-q', '--', '.worktrees/land-probe'])) {
          trainsDir = path.join(repoDir, '.worktrees');
        }
      }
      const dir = path.join(trainsDir, `land-batch-${batchId}`);
      const ref = `${String(base || baseBranch).trim()}^{commit}`;
      const baseSha = (await git(root, ['rev-parse', '--verify', '--quiet', ref])).trim();
      await gitOk(root, ['worktree', 'prune']);
      await gitOk(root, ['worktree', 'remove', '--force', '--force', dir]);
      try {
        await fsp.rm(dir, { recursive: true, force: true });
      } catch (error) {
        // HANDLE: a leftover directory this process cannot delete is reported; `worktree add` below
        // is what actually refuses, with git's own message.
        console.error('[program-integrate] could not clear a leftover worktree directory:', (error && error.message) || error);
      }
      await git(root, ['worktree', 'add', '--detach', '--lock', '--reason', `program batch ${batchId}`, dir, baseSha]);
      return { dir, baseSha };
    },

    async mergeMember({ dir, member }) {
      try {
        await git(dir, ['merge', '--no-ff', '--no-edit', '-m', `program batch: ${member.ticketId}`, member.tip]);
        return { ok: true };
      } catch (error) {
        // HANDLE: a non-zero merge IS the conflict signal — collect the unmerged paths and the chain
        // head before the caller aborts, exactly the `{base, paths}` preview the queue uses.
        const unmerged = await git(dir, ['diff', '--name-only', '--diff-filter=U']);
        const paths = String(unmerged).split('\n').map((line) => line.trim()).filter(Boolean);
        const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
        return { ok: false, conflictPreview: { base: head || null, paths } };
      }
    },

    async abortMerge({ dir }) {
      try {
        await git(dir, ['merge', '--abort']);
      } catch (error) {
        // HANDLE: no merge in progress is the normal case for a member that never conflicted.
        return;
      }
    },

    async resetWorktreeToBase({ dir, baseSha }) {
      await git(dir, ['reset', '--mixed', '--quiet', String(baseSha || `${baseBranch}^{commit}`)]);
    },

    async changedFiles({ dir, baseSha }) {
      const changed = new Set();
      for (const line of String(await git(dir, ['diff', '--name-only', '--no-renames', String(baseSha)])).split('\n')) {
        if (line.trim()) changed.add(line.trim());
      }
      // A generator may write a file git does not track yet (a new INDEX.html); `diff` cannot see it.
      for (const line of String(await git(dir, ['ls-files', '--others', '--exclude-standard'])).split('\n')) {
        if (line.trim()) changed.add(line.trim());
      }
      return [...changed].sort();
    },

    /**
     * (e) the split, asked of the TREE BEING INTEGRATED: `<root>/<bin dir>/check-isolated-commit.js`, run
     * in its read-only `--classify-json` mode with `cwd` = the integration worktree. `root` is that
     * worktree (a checkout of the repo being integrated, whose own hook checks the batch commit), so
     * the split follows exactly the rule that will admit the two commits. A SUBPROCESS, never an
     * in-process load: lib/program/ ships in the npm payload and the repo-root bin/ tree does not.
     * Every failure — a non-zero exit, a timeout, unreadable JSON — throws, and `integrate` turns it
     * into the batch's `classify_failed`.
     */
    async classifyIsolated({ repoRoot: root, files } = {}) {
      const dir = String(root || repoRoot);
      const list = (Array.isArray(files) ? files : []).map((file) => String(file)).filter(Boolean);
      // The tree's OWN bin directory, probed under `dir`
      // by packages/shared/repo-root.js, never spelled: a spelled literal can name a file the tree does
      // not have and classify_failed. A tree with neither throws BIN_DIR_NOT_FOUND inside the try,
      // so it stays a loud classify_failed.
      let script = path.join(dir, '<bin dir>', 'check-isolated-commit.js');
      let stdout = '';
      try {
        script = require('@memda/shared/repo-root').binScript('check-isolated-commit.js', dir, { root: dir });
        ({ stdout } = await runProcess(process.execPath, [script, '--classify-json', '--files', list.join(',')], {
          cwd: dir, timeout: classifyTimeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8', env,
        }));
      } catch (error) {
        // RETHROW: `integrate` records `classify_failed` and commits NOTHING (the generator_failed
        // disposition) — a batch that cannot classify its own file list must never guess one.
        throw refuse('classify_failed', `classification refused: ${(error && error.message) || error}`, {
          script,
          // NOT `code`: ProgramError#constructor Object.assigns `extra` over itself, so a `code` key
          // would overwrite the typed `classify_failed` with the process exit status.
          exit_code: typeof error.code === 'number' ? error.code : null,
          tail: outputTail((error && (error.stderr || error.stdout)) || '', 500),
        });
      }
      let parsed = null;
      try {
        parsed = JSON.parse(String(stdout).trim());
      } catch (error) {
        throw refuse('classify_failed', `classification printed no JSON: ${script}`, { script, tail: outputTail(stdout, 500) });
      }
      return parsed;
    },

    async runGenerator({ dir, command, timeoutMs }) {
      try {
        const { stdout, stderr } = await runProcess('bash', ['-c', String(command)], {
          cwd: dir, timeout: timeoutMs || generatorTimeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', env,
        });
        return { ok: true, code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
      } catch (error) {
        // HANDLE: a generator that exits non-zero (or times out) is a well-typed batch failure, never
        // an exception — the caller records the command and its output tail and fails closed.
        return {
          ok: false,
          code: typeof error.code === 'number' ? error.code : null,
          stdout: String(error.stdout || ''),
          stderr: String(error.stderr || '') || String(error.stdout || '') || String((error && error.message) || ''),
        };
      }
    },

    async commit({ dir, files, message }) {
      const list = (Array.isArray(files) ? files : []).map((file) => String(file)).filter(Boolean);
      for (let index = 0; index < list.length; index += ADD_PATH_CHUNK) {
        await git(dir, ['add', '-A', '--', ...list.slice(index, index + ADD_PATH_CHUNK)]);
      }
      // The NORMAL commit: its pre-commit hook is the batch's one full gate. `--no-verify`
      // appears nowhere in this module, and a hook refusal throws — which is what makes the gate the
      // proof rather than an answer to be trusted.
      await git(dir, ['commit', '-m', String(message)], commitTimeoutMs);
      return { sha: (await git(dir, ['rev-parse', 'HEAD'])).trim() };
    },

    async removeWorktree({ dir, repoRoot: root }) {
      if (!dir) return;
      if (await gitOk(root || repoRoot, ['worktree', 'remove', '--force', '--force', dir])) return;
      await fsp.rm(dir, { recursive: true, force: true });
    },

    /**
     * Publish the batch tip under a LOCAL BRANCH of the MAIN repo (`repoRoot` — the repo the
     * integration worktree was cut from, never the worktree itself), so the landing queue resolves the
     * tip from a name (`bin/land.js:1055`). `git update-ref` is the whole operation: it creates the ref,
     * MOVES it on a re-integration, and never touches the working tree, the index or HEAD.
     */
    async publishBatchRef({ repoRoot: root, ref, sha }) {
      const target = String(ref === undefined || ref === null ? '' : ref).trim();
      const tip = String(sha === undefined || sha === null ? '' : sha).trim();
      if (!target) throw refuse('invalid_request', 'publishBatchRef needs a ref.', { field: 'ref' });
      if (!tip) throw refuse('invalid_request', 'publishBatchRef needs the sha to point at.', { field: 'sha' });
      await git(root || repoRoot, ['update-ref', target, tip], gitTimeoutMs);
      return { ref: target, sha: tip };
    },

    /** Drop the ref when the batch ends `failed`. A ref that was never published is not an error. */
    async deleteBatchRef({ repoRoot: root, ref }) {
      const target = String(ref === undefined || ref === null ? '' : ref).trim();
      if (!target) return;
      await gitOk(root || repoRoot, ['update-ref', '-d', target]);
    },
  };
}

module.exports = {
  integrate,
  splitIsolatedChanges,
  handinSpreadMs,
  filterMembers,
  normalizeConflictPreview,
  normalizeGeneratorList,
  resolveGenerators,
  batchCommitMessage,
  followupCommitMessage,
  outputTail,
  batchRefName,
  batchRefSpec,
  productionIntegrationDeps,
  INTEGRATED_STATES,
  REINTEGRATABLE_STATE,
  BATCH_REF_NAMESPACE,
  DEFAULT_GIT_TIMEOUT_MS,
  DEFAULT_GENERATOR_TIMEOUT_MS,
  DEFAULT_COMMIT_TIMEOUT_MS,
};
