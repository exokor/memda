'use strict';
// (Privacy at merge-first admission): the ONE question the admission never asked — "does the
// train's own diff carry a path the privacy engine calls a leak?" — asked before the lint pass and
// before any CAS, so an unlisted binary is refused at ADMISSION instead of after it has moved main.
//
// WHY IT IS HERE. merge-first admission lands a merged train with NO gate run for the members it admits
// (that is the whole point of the path: ONE lint pass + ONE combination test pass instead of a full gate
// per member). Its lint chain is the three project lint chains (packages/ctm, packages/agent, the root
// chain); none of them is the privacy scan. So an unlisted binary was ADMITTED, main moved, and only the
// POST-MERGE verifier's `phase:privacy` caught it — which now holds the validated fence as
// `publication_unsafe` (fence-decision.js#PUBLICATION_UNSAFE_PHASES), i.e. the leak is on main and the fix
// is a fix-forward. The admission log ran only `[test-gate] admission lint <sha>`, i.e. the three lint
// chains and no privacy scan.
//
// THE RULE. The train's OWN diff (`base..builtTrain.train`) is scanned by the SAME engine, the SAME
// checks, the SAME policy and the SAME `--generic-only` fallback the post-merge verifier's `privacy`
// phase uses (tools/test-gate.sh, the `MODE_COMMIT` arm), so admission and the verifier can never
// disagree about a verdict. Only the CHANGED paths are judged (`--changed-from`), selected the engine's
// own way (`--no-renames --diff-filter=d`): a DELETED path has no content to scan, so a train that only
// deletes a binary is never refused.
//
// A `leak` verdict REFUSES the train exactly as a failing admission lint does: the members whose OWN
// commits touch a finding path are HELD `gate_failed` through the queue's own `ejectMembers` writer (the
// same writer `culprit.js#wakeText`'s eject uses), carrying the failing paths and a wake paragraph whose
// `fix:` line tells the author to remove or regenerate the binary — never to add an exemption; every
// other member of the train is requeued UNHARMED (this scan judged nothing about it), exactly as the
// dry-run's refusal leaves the innocent. Nothing here writes a waiver, an allowlist entry or a routing
// change: those are isolated commits, never something a landing train does to itself.
//
// A tree that carries no `tools/privacy/cli.js` has no opinion this module can run (it is the same
// "privacy: not run" case tools/test-gate.sh prints), and a train that changes nothing is not a train
// this module measures any more than the lint pass does: both return `null`, and the admission continues
// byte for byte as it did before.
//
// `LAND_ADMISSION_PRIVACY=0` switches the whole thing off (no diff read, no spawn), read per call
// through lib/env-flags. It is ON in source (`!== '0'`).
//
// (The publish belt): the SAME scan records a TREE-keyed verdict, `<root>/privacy/<tree>.json`,
// and `publishRefusal` reads it back at the PUSH (`sync-cli.js#afterTrainLanded`). The scan is keyed by
// the tree that WOULD land (`git rev-parse <train>^{tree}`), never the checkout, so the verdict travels
// with the exact content a publish would push. The belt refuses a tip whose receipt says `leak` or
// `unmeasured`, or whose receipt is unreadable (fail closed). It does NOT refuse a gate-first landing —
// the whole class of landings the belt wrongly refused: with no receipt AND no proof the train
// came through this admission (the job-record `admission: 'merge_first'` stamp the merge-first landing
// writes), or with privacy off, or with no engine on the tip tree, the publish proceeds exactly as
// before. So a merge-first landing that DID run this gate and left NO receipt is the one refusal: the
// gate should have written one, and its absence is the fail-closed case.

// Async forms only: lib/landing runs on the CTM main thread, so the two probes below are `fs/promises`
// and the ONE child this module starts goes through the repo's own launch seam (lib/process-launch.js) —
// never node's `child_process` directly, so main-thread-lint has no new bindable launcher to hold here.
const fsp = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const { boolFlag } = require('../env-flags');
const { renameReplace } = require('@memda/shared/platform/fs-replace.js'); // The one atomic-replace rule (win32 retries a sharing violation)
const queue = require('./queue');
const { runGitRaw } = require('./git');
// The `lint_inconclusive` retry bound, reused name for name: this module's unmeasured bound is that same
// rule (the dry-run's own bound reads it the same way).
const { INCONCLUSIVE_LIMIT } = require('./merge-first-tests');

// The two reasons this module writes. `privacy_leak` is a verdict about a member; `privacy_unmeasured`
// never is (a scan that could not run judged nobody, so its members are requeued, never blamed).
const PRIVACY_FAILED_REASON = 'privacy_leak';
const PRIVACY_UNMEASURED_REASON = 'privacy_unmeasured';
// The verifier's exact check set (tools/test-gate.sh, the `privacy` phase's `--checks`), so the two
// calls can never judge different things. `gitleaks` is in the set so a missing/mis-versioned engine is
// UNMEASURED (exit 2) rather than a silent pass — the rule, read the same way here.
const PRIVACY_CHECKS = 'paths,names,terms,pii,secrets,binaries,gitleaks,hashed-terms,corpus-fp';
// The engine, and the routing policy that decides whether a scan is a tools or a destination run
// (`--generic-only` is REFUSED when routing.json is present, so the two flags travel together).
const ENGINE_REL = 'tools/privacy/cli.js';
const ROUTING_REL = 'tools/export/routing.json';
// A scan of one diff is seconds, not minutes; this is the "something is wrong" bound, wide enough that
// a saturated host is not read as a verdict about a member.
const SCAN_TIMEOUT_MS = 180000;
// How many paths the wake paragraph and the progress line spell out before eliding the rest.
const MAX_NAMED_PATHS = 12;
// The author's half of the refusal. It says what to DO (remove or regenerate), and it says the one thing
// that is NOT a fix (an exemption written by the train itself).
const FIX_LINE = 'fix: remove the file from the branch, or regenerate it as a text file; never add a privacy exemption or a binary allowlist entry from a landing train.';

// The receipt store: one verdict per TREE under `<root>/privacy/<tree>.json`, the same key
// `sync-cli.js#afterTrainLanded` resolves for the published tip. The directory name is a single
// component next to the queue's own state so a reader can list the store by tree.
const RECEIPT_DIRNAME = 'privacy';
const TREE_RE = /^[0-9a-f]{40,64}$/;
// The landed-job stamp that proves a member came through the merge-first admission (the ONE route
// that runs this module's scan): `merge-first.js#landTrainMembers` and `sync-cli.js#settleCleanSyncMember`
// both write `admission: 'merge_first'` on the finished record. A gate-first landing carries no such
// stamp, so the publish belt never touches it.
const MERGE_FIRST_ADMISSION = 'merge_first';

// The switch, read per call (`LAND_ADMISSION_PRIVACY=0` is today's admission byte for byte).
function privacyEnabled() {
  return boolFlag('LAND_ADMISSION_PRIVACY', true);
}

// The paths one git diff spec names, or `null` when git cannot answer ("cannot tell" is never a member's
// verdict — the caller routes an unreadable diff down the unmeasured path). `runGitRaw` is the file-local
// sync git the landing CLI already uses (never the CTM request path).
//
// The SELECTION is the engine's own, name for name (`tools/privacy/scan/parts/02-run-gitleaks/parts/
// 02-staged-public.js#changedEntries`: `git diff --name-only -z --no-renames --diff-filter=d <base> <rev>`),
// so the two calls can never disagree about which paths are even in play: `-d` is "everything but
// DELETIONS" — a deleted path has no blob at REV, which is exactly why the engine drops it and why a
// train that only deletes a binary is never refused here.
const DIFF_SELECT = ['--name-only', '-z', '--no-renames', '--diff-filter=d'];

function diffPaths(workdir, spec) {
  try {
    const res = runGitRaw(workdir, ['diff', ...DIFF_SELECT, spec]);
    if (!res || res.status !== 0) return null;
    return String(res.stdout || '').split('\0').filter(Boolean);
  } catch (error) {
    /* expected: no git on PATH, or the repository is gone — the caller keeps "cannot tell" */
    void error;
    return null;
  }
}

// The paths `base..train` changes — the train's own diff, the one `--changed-from base` asks the engine
// for (`base` is a commit, `train` the built train commit).
function changedPaths(workdir, base, train) {
  return diffPaths(workdir, `${base}..${train}`);
}

// One member's OWN changes (`base...tip`, the diff against the merge base, so the base's own changes are
// never attributed to a member — the same spelling `admission-dry-run.js` attributes with).
function memberPaths(workdir, base, job) {
  return diffPaths(workdir, `${base}...${job.tip}`);
}

// `privacy`'s finding row, verbatim the shape `failure-attribution.js#PRIVACY_FINDING` reads:
// `<repo-rel path>:<line> <check> <rule> [<label>]`. The engine's own summary lines (`[privacy] …`) start
// with `[` and never match.
const PRIVACY_FINDING = /^([^\s:[]+):\d+ \S+ \S+(?: \S+)?$/;

/** The unique paths a scan's printed finding rows name, in log order. Pure. */
function findingPaths(stdout) {
  const paths = [];
  for (const raw of String(stdout === undefined || stdout === null ? '' : stdout).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const found = PRIVACY_FINDING.exec(line);
    if (found && !paths.includes(found[1])) paths.push(found[1]);
  }
  return paths;
}

// The engine argv, spelled exactly as tools/test-gate.sh's `privacy` phase spells it (the tools policy
// with `--source tools` when routing.json is present, the generic policy with `--source dest
// --generic-only` when it is not). Pure.
function scanArgs({ engine, workdir, train, base, genericOnly }) {
  return [
    engine, 'scan', '--repo', workdir, '--source', genericOnly ? 'dest' : 'tools',
    '--rev', train, '--changed-from', base, '--dest', 'oss', '--checks', PRIVACY_CHECKS,
    ...(genericOnly ? ['--generic-only'] : []),
  ];
}

/** The runnable line the wake paragraph and the progress line carry (the engine path is the caller's). */
function scanCommandText({ engine, workdir, train, base, genericOnly }) {
  return ['node', ...scanArgs({ engine, workdir, train, base, genericOnly })].join(' ');
}

// The default engine runner: ONE child, cwd = the landing worktree, awaited by `gate` (the admission is
// async end to end). Exit 0 clean, 1 leak, 2 unmeasured; a spawn failure or a timeout is reported as 2
// (unmeasured), never as a pass — the rule, read the same way here.
async function runPrivacyScan({ engine, workdir, train, base, genericOnly, timeoutMs = SCAN_TIMEOUT_MS }) {
  const args = scanArgs({ engine, workdir, train, base, genericOnly });
  // Reached as an inline MEMBER expression, the way lib/landing/successor-health.js reaches it: brokered
  // in the CTM server process, node's own child_process in the land CLI, and no new main-thread-lint
  // process-launch binding either way (a `promisify(childProcess.execFile)` alias would be one).
  const execFileAsync = promisify(require('../process-launch').execFile);
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd: workdir, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
    });
    return { status: 0, stdout: stdout || '', stderr: stderr || '', error: null };
  } catch (error) {
    // execFile rejects on a non-zero exit (`code` is that exit code) and on a spawn failure or timeout
    // (`code` is a string like ENOENT, or null with `killed` set) — only a number is a verdict the engine
    // gave; everything else is the unmeasured 2.
    return {
      status: typeof (error && error.code) === 'number' ? error.code : 2,
      stdout: (error && error.stdout) || '',
      stderr: (error && error.stderr) || '',
      error,
    };
  }
}

function progressOf(deps) {
  return deps && typeof deps.progress === 'function' ? deps.progress : () => {};
}

/** Whether a path exists — async, so the two existence probes below cost the main thread nothing. */
async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch (error) {
    /* expected: a path this module probes for is usually absent (a tree with no engine, no routing.json) — absence IS the answer */
    void error;
    return false;
  }
}

function listPaths(paths) {
  const named = paths.slice(0, MAX_NAMED_PATHS).join(', ');
  return paths.length > MAX_NAMED_PATHS ? `${named}, +${paths.length - MAX_NAMED_PATHS} more` : named;
}

// The paragraph the submitter is woken with: which member, WHICH paths, and how to fix them. Pure.
function refusalWake({ job = {}, paths = [], command = '' } = {}) {
  const id = job.id || '';
  const branch = job.branch || '';
  const tip = String(job.tip || '').slice(0, 12);
  return `Landing job ${id} (${branch}@${tip}) was refused at admission: the privacy scan reports ${paths.length} leaking path(s): ${listPaths(paths)}.`
    + ` ${FIX_LINE}`
    + (command ? ` Re-run the scan: ${command}.` : '');
}

// The members a finding names, by their OWN diff; `null` when a member's diff cannot be read (the whole
// draw is then unattributable). Never blames a member whose own commit does not touch a finding path.
function culpritsOf({ workdir, base, findings, members, deps }) {
  const blame = new Set(findings);
  const culprits = [];
  for (const job of members) {
    const own = typeof deps.memberPaths === 'function' ? deps.memberPaths(workdir, base, job) : memberPaths(workdir, base, job);
    if (own === null) return null;
    if (own.some((file) => blame.has(file))) culprits.push(job);
  }
  return culprits;
}

// A scan that could not run is NOT a member's verdict: requeue every member unharmed (bounded — at the
// bound, admit, and let the post-merge verifier cover the tip, exactly as the dry-run's bound does).
function unmeasured({ ctx, jobId, members, rest, deps, reason }) {
  const exhausted = members.some((job) => {
    const fresh = queue.readJob(ctx.root, job.id);
    const count = fresh && Number.isInteger(fresh.privacyUnmeasured) ? fresh.privacyUnmeasured : 0;
    return count >= INCONCLUSIVE_LIMIT;
  });
  if (exhausted) {
    progressOf(deps)(`train ${jobId}: the privacy scan could not measure this train ${reason}, ${INCONCLUSIVE_LIMIT}x — admitting; the verifier covers the tip`);
    return null;
  }
  const requeued = queue.requeueHalf(ctx.root, members, { batchId: jobId, reason: PRIVACY_UNMEASURED_REASON, refund: true }).map((job) => job.id);
  for (const id of requeued) {
    const fresh = queue.readJob(ctx.root, id);
    if (fresh) queue.updateJob(ctx.root, id, { privacyUnmeasured: (Number.isInteger(fresh.privacyUnmeasured) ? fresh.privacyUnmeasured : 0) + 1 });
  }
  progressOf(deps)(`train ${jobId}: the privacy scan could not measure this train ${reason} — ${requeued.length} member(s) requeued ${PRIVACY_UNMEASURED_REASON}, none refused`);
  return { settled: [], rest, requeued };
}

/**
 * The ONE scan both callers run — the reusable core `gate` (merge-first) and the clean-sync route both
 * go through, so the two can never judge different things. It is a pure decision: no queue writes, no
 * members. The caller owns what a verdict MEANS (`gate` ejects the culprits; the sync route hands the
 * job to its own gate-first path).
 *
 * @param {{workdir: string, base: string, train: string, signal?: object, deps?: object}} args
 *          `train` is the commit that WOULD land, `base` its base.
 * @returns {Promise<{verdict: 'clean'|'leak'|'unmeasured'|'skip', paths: string[], stdout?: string,
 *          command?: string, reason?: string}>} `skip` is "no opinion this module can run" — the switch
 *          is off, the tree carries no engine, nothing changed, the operator aborted, or an input is
 *          missing — and a caller continues byte for byte as before.
 */
async function scanTrain({ workdir, base, train, signal, deps = {} } = {}) {
  if (!privacyEnabled()) return { verdict: 'skip', paths: [], reason: 'disabled' };
  if (!workdir || !base || !train) return { verdict: 'skip', paths: [], reason: 'no_inputs' };
  const engine = path.join(workdir, ENGINE_REL);
  // A tree that carries no engine has no opinion to run against (tools/test-gate.sh prints "not run"
  // for the same tree): nothing to measure.
  if (!(await exists(engine))) return { verdict: 'skip', paths: [], reason: 'no_engine' };
  const paths = typeof deps.changedPaths === 'function' ? deps.changedPaths(workdir, base, train) : changedPaths(workdir, base, train);
  if (paths === null) return { verdict: 'unmeasured', paths: [], reason: 'the train diff could not be read' };
  // Nothing changed (or only deletions): nothing for the scan to read.
  if (!paths.length) return { verdict: 'skip', paths: [], reason: 'no_paths' };
  // A stop is the OPERATOR's, not this module's verdict.
  if (signal && signal.aborted) return { verdict: 'skip', paths: [], reason: 'aborted' };
  const genericOnly = !(await exists(path.join(workdir, ROUTING_REL)));
  const command = scanCommandText({ engine, workdir, train, base, genericOnly });
  let result;
  try {
    const run = typeof deps.runPrivacyScan === 'function' ? deps.runPrivacyScan : runPrivacyScan;
    result = await run({ engine, workdir, train, base, genericOnly, signal, changedPaths: paths });
  } catch (error) {
    return { verdict: 'unmeasured', paths: [], command, reason: `scan_error (${(error && (error.code || error.message)) || 'unknown'})` };
  }
  const stdout = (result && result.stdout) || '';
  const status = result && Number.isInteger(result.status) ? result.status : 2;
  if (status === 0) return { verdict: 'clean', paths, stdout, command };
  if (status === 2) return { verdict: 'unmeasured', paths: [], stdout, command, reason: `scan_unmeasured (${String((result && result.stderr) || '').trim().split('\n').pop() || 'exit 2'})` };
  // ── a leak (status 1, or anything the engine did not answer 0/2 with) ───────────────────────────
  // Fall back to the train's own changed paths when the engine printed no parseable finding row: a
  // non-clean verdict is never read as "no path", so the scan cannot be defeated by a report we could
  // not parse.
  const parsed = findingPaths(stdout);
  return { verdict: 'leak', paths: parsed.length ? parsed : paths.slice(), stdout, command };
}

// --- the tree-keyed receipt store ----------------------------------------------------
//
// One verdict per TREE, written by the ONE scan the admission and the clean-sync route already run and
// read back by `publishRefusal` at the push. `state.js`'s own `writeJsonAtomic`/`readJsonSafe` are SYNC
// (the queue's main-thread budget), so this module keeps its own async forms — the same choice its two
// existence probes above make — to leave `bin/main-thread-lint.js` nothing new to hold.

/** The receipt path a tree's verdict is keyed by — the tree sha, never the checkout. */
function receiptPath(root, tree) {
  return path.join(root, RECEIPT_DIRNAME, `${tree}.json`);
}

/** The tree sha of `rev` in `workdir`, or `null` — the identity the receipt store is keyed by. */
function treeOf(workdir, rev) {
  if (!workdir || !rev) return null;
  try {
    const res = runGitRaw(workdir, ['rev-parse', `${rev}^{tree}`]);
    if (!res || res.status !== 0) return null;
    const tree = String(res.stdout || '').trim();
    return TREE_RE.test(tree) ? tree : null;
  } catch (error) {
    /* expected: no git on PATH, or the repository is gone — "cannot tell" is never a verdict */
    void error;
    return null;
  }
}

/** Whether `rev` in `workdir` carries this module's engine — the belt's "is there anything to judge". */
function treeHasEngine(workdir, rev) {
  if (!workdir || !rev) return false;
  try {
    const res = runGitRaw(workdir, ['cat-file', '-e', `${rev}:${ENGINE_REL}`]);
    return Boolean(res && res.status === 0);
  } catch (error) {
    /* expected: no git, or no such object — absence of the engine IS the answer ("no opinion") */
    void error;
    return false;
  }
}

/**
 * The receipt already on disk for this exact tree, as one of three states, because the belt must not
 * confuse "no verdict was ever recorded" with "the verdict on disk cannot be read":
 *   * `missing` — no file for this tree (the usual gate-first landing; publish Proceeds);
 *   * `ok` — a parsed receipt whose `verdict` is a string;
 *   * `corrupt` — unreadable bytes or no usable verdict (the belt refuses; fail closed).
 * Async so a read never parks the landing thread.
 */
async function readTreeReceipt(root, tree) {
  if (!root || !tree) return { state: 'missing', receipt: null };
  let text;
  try {
    text = await fsp.readFile(receiptPath(root, tree), 'utf8');
  } catch (error) {
    /* expected: the usual case is "no receipt for this tree" — absence IS the answer; any other read
       failure (a directory in the way, a permission bit) is a receipt we cannot trust */
    return error && error.code === 'ENOENT' ? { state: 'missing', receipt: null } : { state: 'corrupt', receipt: null };
  }
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch (error) {
    /* expected: torn/partial JSON is a corrupt verdict, never a silent pass — the caller refuses */
    void error;
    return { state: 'corrupt', receipt: null };
  }
  if (!receipt || typeof receipt.verdict !== 'string') return { state: 'corrupt', receipt: null };
  return { state: 'ok', receipt };
}

/**
 * Record the tree-keyed verdict the ONE scan just reached. Never throws and never refuses: the scan's
 * verdict already decided what admission does, so a receipt that cannot be written is REPORTED on the
 * module's progress line and the admission continues byte for byte. Atomic (tmp + rename). The switch
 * OFF is not a verdict about a tree, so nothing is written (a later publish must not read a "skip" the
 * gate never reached).
 */
async function recordTreeVerdict({ root, workdir, train, base, jobId, scan, deps = {} }) {
  const say = progressOf(deps);
  if (!root || !train || !scan) return null;
  if (scan.verdict === 'skip' && scan.reason === 'disabled') return null;
  const tree = treeOf(workdir, train);
  if (!tree) {
    say(`privacy: the verdict for the train ${String(train).slice(0, 12)} was not recorded — its tree id did not resolve`);
    return null;
  }
  const receipt = {
    verdict: scan.verdict,
    train,
    base: base || null,
    jobId: jobId || null,
    // Path NAMES only, never a matched value, and only for the verdict that names them.
    ...(scan.verdict === 'leak' ? { paths: (Array.isArray(scan.paths) ? scan.paths : []).slice() } : {}),
    at: new Date().toISOString(),
  };
  const file = receiptPath(root, tree);
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(tmp, `${JSON.stringify(receipt)}\n`);
    await renameReplace(tmp, file);
  } catch (error) {
    say(`privacy: the verdict for tree ${tree.slice(0, 12)} could not be written (${(error && (error.code || error.message)) || 'unknown'}) — the admission stands`);
    try {
      await fsp.unlink(tmp);
    } catch (cleanupError) {
      /* expected: the tmp is usually absent (the mkdir/write is what failed) — a stale tmp is harmless */
      void cleanupError;
    }
    return null;
  }
  return receipt;
}

/** Whether EVERY landed job in the draw provably came through the merge-first admission. */
function allMergeFirst(jobs) {
  const list = Array.isArray(jobs) ? jobs.filter(Boolean) : [];
  return list.length > 0 && list.every((job) => job.admission === MERGE_FIRST_ADMISSION);
}

// The `syncOnce`-shaped refusal the belt hands back: a typed `error.code`/`reason` and the tree sha,
// never a matched value. Its `message` names the tree, the verdict and the ONE fix.
function publishRefused({ config, tip, tree, verdict }) {
  const message = `refusing to publish ${String(tip).slice(0, 12)}: the tip tree ${tree.slice(0, 12)} has no clean privacy verdict (${verdict}). ${FIX_LINE}`;
  return {
    contract: 1,
    verdict: 'publish_failed',
    remote: (config && config.publish && config.publish.remote) || null,
    branch: (config && config.publish && config.publish.branch) || null,
    tip: null,
    attempts: 1,
    error: { code: `privacy_${verdict}`, message, reason: verdict, tree, refused: tip },
  };
}

/**
 * The PUBLISH-side belt (`sync-cli.js#afterTrainLanded`, before `syncOnce`). Given the tip the landing
 * is about to push, returns a `syncOnce`-shaped refusal (an object with `error.message`) when the
 * publish must be held, or `null` when it may proceed:
 *
 *   * a tip whose TREE already has a receipt — refuse on `leak`/`unmeasured`, publish on `clean`/`skip`;
 *   * a tip whose receipt is unreadable or carries no verdict — refuse (fail closed);
 *   * no receipt, and the train provably came through the merge-first admission (`admission:
 *     'merge_first'` on every landed job) with privacy ON and the engine on the tip tree — refuse: the
 *     gate ran and should have left a receipt;
 *   * everything else — a gate-first landing (`LAND_MERGE_FIRST=0`, a member handed to `rest`, a
 *     clean-sync refusal), `LAND_ADMISSION_PRIVACY=0`, or a tip tree with no engine — publish as today.
 *
 * It reads the TIP's TREE (never the checkout). A git failure resolving the tree is REPORTED and
 * publishes: a broken scratch checkout must not starve every box of a landed `main`.
 */
async function publishRefusal({ root, cwd, config, tip, jobs, deps = {} } = {}) {
  if (!root || !tip) return null;
  const tree = treeOf(cwd, tip);
  if (!tree) {
    progressOf(deps)(`sync: privacy publish check skipped for ${String(tip).slice(0, 12)} — its tree id could not be resolved`);
    return null;
  }
  const read = await readTreeReceipt(root, tree);
  if (read.state === 'corrupt') return publishRefused({ config, tip, tree, verdict: 'corrupt' });
  if (read.state === 'ok') {
    const verdict = read.receipt.verdict;
    if (verdict === 'leak') return publishRefused({ config, tip, tree, verdict });
    // An `unmeasured` admission hands the train to the gate-first path, whose own privacy phase judges
    // it and may land this very tree: that gate-first landing publishes. Only a draw that provably came
    // through THIS admission (every job merge-first) is held on an unmeasured verdict.
    if (verdict === 'unmeasured' && allMergeFirst(jobs)) return publishRefused({ config, tip, tree, verdict });
    return null;
  }
  // No receipt: only a train that provably passed this admission, with the gate ON and an engine to
  // run, is the fail-closed case. Everything else is a landing this belt does not judge.
  if (!privacyEnabled() || !allMergeFirst(jobs) || !treeHasEngine(cwd, tip)) return null;
  return publishRefused({ config, tip, tree, verdict: 'missing' });
}

/**
 * The admission privacy gate for one built train (the merge-first route's half).
 *
 * @param {{ctx: {root: string}, deps: object, config: object, workdir: string, base: string,
 *          builtTrain: {train: string}, inTrain: object[], rest: object[], jobId: string, signal: object}} args
 *          `builtTrain.train` is the commit that WOULD land (the caller has already run its refresh
 *          pass), `base` its base.
 * @returns {Promise<null|{settled: object[], rest: object[], requeued: string[]}>} `null` means "proceed
 *          exactly as before"; an admitTrain-shaped early return means the draw was settled (the
 *          culprits held, the innocent requeued).
 */
async function gate({ ctx, deps = {}, config, workdir, base, builtTrain, inTrain, rest = [], jobId, signal }) {
  const members = (Array.isArray(inTrain) ? inTrain : []).map((entry) => entry && entry.job).filter(Boolean);
  const trainCommit = builtTrain && builtTrain.train;
  if (!ctx || !ctx.root || !members.length || !base || !trainCommit || !workdir) return null;
  const scan = await scanTrain({ workdir, base, train: trainCommit, signal, deps });
  await recordTreeVerdict({ root: ctx.root, workdir, train: trainCommit, base, jobId, scan, deps });
  if (scan.verdict === 'skip' || scan.verdict === 'clean') return null;
  const progress = progressOf(deps);
  if (scan.verdict === 'unmeasured') return unmeasured({ ctx, jobId, members, rest, deps, reason: scan.reason });

  // ── the refusal (a leak verdict) ────────────────────────────────────────────────────────────────
  const findings = scan.paths;
  const culprits = culpritsOf({ workdir, base, findings, members, deps });
  // No member can be named (a member's diff could not be read, or no member's own commit touches the
  // finding — which the train diff says cannot happen): the whole draw is refused rather than admit a
  // leak on an attribution we could not make. The innocent-requeue path is only for a draw we COULD
  // attribute.
  const blamed = culprits === null || !culprits.length ? members : culprits;
  const blamedIds = blamed.map((job) => job.id);
  const innocent = members.filter((job) => !blamedIds.includes(job.id));
  const wake = refusalWake({ job: blamed[0], paths: findings, command: scan.command });
  const settled = queue.ejectMembers(ctx.root, blamedIds, {
    batchId: jobId,
    failingFiles: findings,
    attribution: blamedIds,
    members: members.map((job) => job.id),
    wake,
    gateSeconds: null,
  });
  const requeued = innocent.length
    ? queue.requeueHalf(ctx.root, innocent, { batchId: jobId, reason: PRIVACY_FAILED_REASON, refund: true }).map((job) => job.id)
    : [];
  progress(`train ${jobId}: the privacy scan REFUSED the train — ${findings.length} leaking path(s) (${listPaths(findings)}); ${settled.length} member(s) held ${PRIVACY_FAILED_REASON}${requeued.length ? `, ${requeued.length} requeued unharmed` : ''}`);
  return { settled, rest, requeued };
}

/**
 * The clean-sync route's half (`sync-cli.js#settleCleanSyncMember`): the SAME scan, run before that
 * route's CAS, answered the way that route refuses a failing merged-tree lint — `null` means "proceed
 * exactly as before", a truthy refusal means "do NOT land here: the caller's gate-first path owns the
 * job". It emits the ONE progress line the refusal is read by, naming the leaking paths and the same
 * `fix:` line, and is off under `LAND_ADMISSION_PRIVACY=0` (read inside `scanTrain`).
 *
 * An `unmeasured` scan is NOT a pass: this route treats it exactly as it treats an inconclusive lint —
 * the job is not landed here, so the caller's gate-first path (whose own privacy phase is the
 * verifier's) settles it.
 */
async function syncRefusal({ ctx, job, workdir, built, signal, progress, deps = {} } = {}) {
  const base = built && built.base;
  const train = built && built.train;
  if (!ctx || !ctx.root || !job || !base || !train || !workdir) return null;
  const scan = await scanTrain({ workdir, base, train, signal, deps });
  await recordTreeVerdict({ root: ctx.root, workdir, train, base, jobId: job.id, scan, deps: { progress: typeof progress === 'function' ? progress : deps.progress } });
  if (scan.verdict === 'skip' || scan.verdict === 'clean') return null;
  const say = typeof progress === 'function' ? progress : progressOf(deps);
  if (scan.verdict === 'unmeasured') {
    say(`job ${job.id}: clean sync merge, but the privacy scan could not measure this train (${PRIVACY_UNMEASURED_REASON}: ${scan.reason}) — gate-first`);
    return { verdict: scan.verdict, paths: scan.paths, reason: scan.reason };
  }
  say(`job ${job.id}: clean sync merge REFUSED (${PRIVACY_FAILED_REASON}) — the privacy scan reports ${scan.paths.length} leaking path(s): ${listPaths(scan.paths)}. ${FIX_LINE}`);
  return { verdict: scan.verdict, paths: scan.paths };
}

module.exports = {
  PRIVACY_FAILED_REASON,
  PRIVACY_UNMEASURED_REASON,
  PRIVACY_CHECKS,
  ENGINE_REL,
  FIX_LINE,
  privacyEnabled,
  changedPaths,
  findingPaths,
  scanArgs,
  scanCommandText,
  refusalWake,
  scanTrain,
  receiptPath,
  treeOf,
  treeHasEngine,
  readTreeReceipt,
  recordTreeVerdict,
  allMergeFirst,
  publishRefusal,
  gate,
  syncRefusal,
};
