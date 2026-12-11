'use strict';

// `fair-compare dryrun` — the dry run.
//
// Run the WHOLE pipeline once with the FAKE lane driver and FAKE judges — no model, no spend, no dev
// CTM — against the real tools-repo history (read-only) and the live core.db (read-only), and print a
// JSON PROOF object: one {ok, evidence} per invariant. Exit 0 only when every proof is ok.
//
//   fair-compare dryrun --task <slug> [--state-root d] [--repo-root d] [--core-db f] [--keep]
//
// The steps mirror the CLI stages (prepare → freeze → run --driver fake → grade → report → cleanup) so
// the proof exercises the REAL modules; only the two model-touching seams (the grader and the judges)
// are faked here, because a dry run must never spend a token.
//
// DRY-RUN-ONLY scratch (patches, judge reports, notes) lives under
// `<stateRoot>/fair-compare-dryrun/<runId>/` — NEVER under runRoot or hiddenRoot, so `cleanup --all`
// (which removes exactly those two) can never delete it and the sealed run stays byte-identical.
//
// No model id, session id, machine name or home path is a literal (interfaces.md rule): the models are
// the symbolic `strong-model` / `economy-model`, and every path is derived from the CLI flags or os.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { strFlag } = require('../../../lib/env-flags');
const { execFileSync } = require('node:child_process');

const { gradeAll, resolveClone } = require('./grade-run');
const { gradeHead } = require('./grader');
const { openMap, blindDirFor, findForbiddenWord } = require('./blind');
// The tools checkout ROOT, resolved by the bin-dir PROBE (packages/shared/repo-root) rather than by counting
// `..`s — the same resolution dev-instance.js and cmd-grade.js use, so the graded scratch checkouts
// borrow `node_modules` from the real checkout.
const { resolveRepoRootByBinDir } = require('@memda/shared/repo-root');

const REPO_ROOT_DEFAULT = resolveRepoRootByBinDir(__dirname);
/** Symbolic model ids for the dry run — the run.json roles; never a real provider model. */
const STRONG_MODEL = 'strong-model';
const ECONOMY_MODEL = 'economy-model';
/** The arm codes the blind layer must never leak (whole-word match, exactly as blind.js matches). */
const ARM_CODES = ['OO', 'OL', 'DD', 'DL'];

/* ------------------------------------------------------------------ *
 * args
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const out = {};
  const valued = new Set(['--task', '--state-root', '--repo-root', '--core-db', '--seed', '--cap-usd']);
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const tok = list[i];
    if (tok === '--keep') { out.keep = true; continue; }
    if (!valued.has(tok)) continue;
    const v = list[i + 1];
    if (v === undefined || v.startsWith('--')) continue;
    i++;
    out[tok.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v;
  }
  return out;
}

function defaultStateRoot() {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'ctm-memda');
}

function defaultCoreDb() {
  // Through the one flag reader (lib/env-flags.js), as lib/data-dir.js reads it: the oss export renames
  // this variable into the prefix flag-lint checks, so a raw read is unregistered there.
  const dataDir = strFlag('MEMDA_DATA_DIR', '') || path.join(os.homedir(), '.memda', 'data');
  return path.join(dataDir, 'core.db');
}

/** The one git seam: `git(args, {cwd})`, argv never a shell, read-only by construction here. */
function makeGit() {
  return (args, { cwd } = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/* ------------------------------------------------------------------ *
 * proof bookkeeping
 * ------------------------------------------------------------------ */

function makeProofs() {
  const proofs = {};
  const isProof = (value) => value !== null && typeof value === 'object';
  return {
    proofs,
    /**
     * `set(name, {ok, evidence})` — the value a proof function returns — or `set(name, ok, evidence)`.
     * Taking the whole object matters: `set(name, someObj)` with a boolean-only second parameter would
     * record `Boolean({}) === true` and pass vacuously.
     */
    set(name, result, evidence) {
      proofs[name] = isProof(result)
        ? { ok: Boolean(result.ok), evidence: result.evidence }
        : { ok: Boolean(result), evidence };
      return proofs[name];
    },
  };
}

/* ------------------------------------------------------------------ *
 * fakes (the ONE model-touching seam: the judges)
 * ------------------------------------------------------------------ */

/**
 * A fake judge driver: `delegate` reads the blind dir's own `diff.patch` (cwd is the blind dir) and
 * writes a report naming ONE S2 defect when the diff is empty, none otherwise. `waitWorker` returns
 * that report path. Reports are written OUTSIDE the blind tree (the dry-run scratch dir) so the
 * sealed `blind/` set stays exactly what the real grade step would leave there.
 */
function makeFakeJudgeDriver({ reportDir }) {
  let seq = 0;
  const reports = new Map();
  fs.mkdirSync(reportDir, { recursive: true });
  return {
    async delegate({ cwd } = {}) {
      const diffPath = path.join(cwd, 'diff.patch');
      const diff = fs.existsSync(diffPath) ? fs.readFileSync(diffPath, 'utf8').trim() : '';
      const defects = diff
        ? []
        : [{ severity: 'S2', file: 'README.md', line: null, claim: 'the proposed change is empty; the task is not implemented' }];
      const workerId = `fake-judge-worker-${seq++}`;
      const reportPath = path.join(reportDir, `${workerId}.md`);
      fs.writeFileSync(reportPath, `Judge report.\n\n\`\`\`json\n${JSON.stringify({ defects })}\n\`\`\`\n`);
      reports.set(workerId, reportPath);
      return { workerId, reportPath };
    },
    async waitWorker(workerId) {
      return { state: 'done', reportPath: reports.get(workerId) || null };
    },
  };
}

/* ------------------------------------------------------------------ *
 * small readers
 * ------------------------------------------------------------------ */

/** Every file under `dir` (recursively), as absolute paths. */
function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

/** One `--flag value` pair (or nothing when the value is absent), for a cmd-* module's own parser. */
function flag(name, value) {
  return value === undefined || value === null ? [] : [name, String(value)];
}

/* ------------------------------------------------------------------ *
 * the run
 * ------------------------------------------------------------------ */

async function run(argv, io = {}) {
  const args = parseArgs(argv);
  const proof = makeProofs();
  const git = makeGit();
  const write = typeof io.write === 'function' ? io.write : () => {};

  if (!args.task) return { exitCode: 2, json: { ok: false, error: 'missing_task' } };

  const repoRoot = path.resolve(args.repoRoot || REPO_ROOT_DEFAULT);
  const stateRoot = args.stateRoot || defaultStateRoot();
  const coreDbPath = args.coreDb || defaultCoreDb();
  const seed = Number.parseInt(args.seed || '20261127', 10);
  const capUsd = Number(args.capUsd || 40);
  const runId = `dryrun-${Date.now()}`;
  const slug = String(args.task);

  const runRoot = path.join(stateRoot, 'fair-compare', runId);
  const hiddenRoot = path.join(stateRoot, 'fair-compare-hidden', runId);
  const dryRoot = path.join(stateRoot, 'fair-compare-dryrun', runId);

  // (1) isolation baseline — captured BEFORE any pipeline step touches git. Each ref carries its tip
  // commit's author email from the SAME single call, so a ref that DISAPPEARS during the run can still
  // be attributed afterwards: the tools checkout is shared, and a sibling landing deletes its own
  // `release/*` branch while a dry run is in flight (the tip is gone by then — it cannot be read later).
  const refsOf = () => git(['for-each-ref', '--format=%(refname)%09%(authoremail)'], { cwd: repoRoot })
    .split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.includes('\t'))
    .map((line) => { const [ref, email] = line.split('\t'); return { ref: ref.trim(), authorEmail: (email || '').trim().replace(/^<|>$/g, '') }; })
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const statusOf = () => git(['status', '--porcelain'], { cwd: repoRoot });
  const baseline = { mainSha: git(['rev-parse', 'main'], { cwd: repoRoot }).trim(), refs: refsOf(), status: statusOf() };

  const json = { ok: false, runId, task: slug, runRoot, hiddenRoot, dryRoot, proofs: proof.proofs, steps: [] };
  const step = (name, result) => {
    json.steps.push({ name, exitCode: result && result.exitCode, ok: !!(result && result.json && result.json.ok) });
    return result;
  };

  // The cmd modules are loaded lazily so a bad flag surfaces as JSON, never a stack trace.
  const cmdPrepare = require('./cmd-prepare');
  const cmdFreeze = require('./cmd-freeze');
  const cmdRun = require('./cmd-run');
  const cmdReport = require('./cmd-report');
  const cmdCleanup = require('./cmd-cleanup');

  try {
    fs.mkdirSync(dryRoot, { recursive: true });

    // (2) prepare one task (runs=3 grader validation) into the fresh runId, then freeze.
    step('prepare', await cmdPrepare.run([
      ...flag('--run-id', runId), ...flag('--tasks', slug),
      ...flag('--state-root', stateRoot), ...flag('--repo-root', repoRoot),
      ...flag('--core-db', coreDbPath), ...flag('--seed', String(seed)),
      ...flag('--strong-model', STRONG_MODEL), ...flag('--economy-model', ECONOMY_MODEL),
    ], io));
    step('freeze', await cmdFreeze.run([...flag('--run-id', runId), ...flag('--state-root', stateRoot)], io));

    const task = JSON.parse(fs.readFileSync(path.join(hiddenRoot, 'tasks', slug, 'task.json'), 'utf8'));

    // (3) the two patch files, in the DRY-RUN-ONLY dir. `fix.patch` is the real landed change
    // (base → lane tip); `noop.patch` is its empty no-op partner, which an un-changing lane stands for
    // by scripting `noop-ready` (applying an empty patch would leave nothing to commit, and a lane that
    // cannot commit cannot report ready).
    const fixPatch = path.join(dryRoot, 'fix.patch');
    fs.writeFileSync(fixPatch, git(['diff', '--no-color', '--no-ext-diff', task.base, task.laneTip], { cwd: repoRoot }));
    const noopPatch = path.join(dryRoot, 'noop.patch');
    fs.writeFileSync(noopPatch, '');
    json.patches = { fix: fixPatch, noop: noopPatch, fixBytes: fs.statSync(fixPatch).size };

    // (4) run --driver fake. OO fixes, OL stays at base, DD fixes after a request_changes so DD's H1 is
    // the un-fixed base and DL's post_review head is the fix; the reviewer approves on round 2.
    const script = {
      OO: { kind: 'apply-patch', patchPath: fixPatch, message: 'oo change' },
      OL: { kind: 'noop-ready' },
      DD: [{ kind: 'noop-ready' }, { kind: 'apply-patch', patchPath: fixPatch, message: 'dd change' }],
      review: ['request_changes', 'approve'],
    };
    step('run', await cmdRun.run([
      ...flag('--run-id', runId), ...flag('--state-root', stateRoot),
      '--driver', 'fake', '--fake-script', JSON.stringify(script), '--cap-usd', String(capUsd),
    ], io));

    // (5) grade with the REAL hidden grader (a grader runs no model, so faking it would prove nothing)
    // and FAKE judges (the only model-touching seam), then report. `depsSourceRoot` is what gives each
    // graded scratch checkout its `node_modules`.
    const judgeDriver = makeFakeJudgeDriver({ reportDir: path.join(dryRoot, 'judge-reports') });
    const grade = await gradeAll({
      runRoot, hiddenRoot, seed,
      deps: {
        gradeHead,
        driver: judgeDriver,
        judges: [{ role: 'a', parentCtmSessionId: 'dryrun-judge-a' }, { role: 'b', parentCtmSessionId: 'dryrun-judge-b' }],
        depsSourceRoot: repoRoot,
      },
    });
    step('grade', { exitCode: grade.ok ? 0 : 1, json: { ok: grade.ok } });
    const reportResult = step('report', await cmdReport.run([...flag('--run-id', runId), ...flag('--state-root', stateRoot)], io));
    const rows = (reportResult.json && reportResult.json.rows) || [];

    // (6a) base_lacks_fix — no arm clone can reach the future; OL's head is the base.
    proof.set('base_lacks_fix', baseLacksFix({ runRoot, task, git, armsClones: ['OO', 'OL', 'DD'] }));

    // (6b) grader_fails_base_passes_fix — the REAL grader fails the un-fixed base (>=1 f2p failure)
    // and passes the fix (every f2p and p2p test), classified by the head's own content vs base.
    proof.set('grader_fails_base_passes_fix', graderFailsBasePassesFix({
      hiddenRoot, grade, git, repoRoot, task, runRoot,
    }));

    // (6c) isolation — the run added nothing to the tools checkout, and every clone is remote-less.
    proof.set('isolation', isolationProof({ runId, runRoot, task, git, repoRoot, baseline, refsOf, statusOf, armsClones: ['OO', 'OL', 'DD'] }));

    // (6d) blind — the sealed map verifies and nothing under blind/ carries an identity.
    proof.set('blind', blindProof({ hiddenRoot, modelIds: [STRONG_MODEL, ECONOMY_MODEL] }));

    // (6e) report_rows — OO/OL/DD one row each, DL one per segment; review only on DL.
    proof.set('report_rows', reportRowsProof(rows));

    // (6f) cleanup — remove everything (unless --keep) and prove it is gone.
    if (args.keep) {
      proof.set('cleanup', true, { skipped: '--keep' });
    } else {
      const cleanup = await cmdCleanup.run([
        ...flag('--run-id', runId), ...flag('--state-root', stateRoot),
        ...flag('--repo-root', repoRoot), '--all',
      ], io);
      fs.rmSync(dryRoot, { recursive: true, force: true });
      proof.set('cleanup', !fs.existsSync(runRoot) && !fs.existsSync(hiddenRoot) && !fs.existsSync(dryRoot), {
        cleanupExitCode: cleanup.exitCode,
        runRootGone: !fs.existsSync(runRoot),
        hiddenRootGone: !fs.existsSync(hiddenRoot),
        dryRootGone: !fs.existsSync(dryRoot),
      });
    }
  } catch (error) {
    json.error = (error && error.message) || String(error);
    if (!Object.keys(proof.proofs).length) proof.set('pipeline', false, { error: json.error });
  }

  write(`${JSON.stringify({ runId, proofs: proof.proofs, steps: json.steps })}\n`);
  json.ok = Object.values(proof.proofs).length > 0 && Object.values(proof.proofs).every((p) => p.ok);
  return { exitCode: json.ok ? 0 : 1, json };
}

/* ------------------------------------------------------------------ *
 * the proofs
 * ------------------------------------------------------------------ */

/** No arm clone can `cat-file -e` the landed merge or the lane tip, and OL's head is the base. */
function baseLacksFix({ runRoot, task, git, armsClones }) {
  const unreachable = {};
  const absent = (clone, sha) => {
    try { git(['cat-file', '-e', sha], { cwd: clone }); return false; } catch { return true; } // absent == the point
  };
  for (const arm of armsClones) {
    const clone = path.join(runRoot, 'arms', task.taskId, arm, 'repo');
    if (!fs.existsSync(clone)) { unreachable[arm] = { clone: false }; continue; }
    unreachable[arm] = {
      laneTipAbsent: absent(clone, task.laneTip),
      landedMergeAbsent: absent(clone, task.landedMerge),
    };
  }
  const ol = readRecord(runRoot, task.taskId, 'OL');
  const olHeadIsBase = Boolean(ol && ol.head === task.base);
  const ok = olHeadIsBase && Object.values(unreachable).every((u) => u.laneTipAbsent && u.landedMergeAbsent);
  return { ok, evidence: { unreachable, olHeadIsBase, base: task.base } };
}

/**
 * The REAL hidden grader FAILS the un-fixed base and PASSES the landed fix.
 *
 * Each graded head is classified by its own CONTENT versus the task's base commit (a head's fix commit
 * is a fresh commit in its own clone, so a sha comparison would be meaningless): a head whose `git diff
 * base <head>` is empty carries the base code, one whose diff names the fix patch's files carries the
 * fix. Then, from the real `gradeHead` result:
 *   * base code  -> `resolved:false` with at least one f2p test failing;
 *   * fix code   -> `resolved:true` with every f2p AND every p2p test passing.
 * At least one head of each kind must exist, so a run where everything grades the same way cannot pass.
 * The per-head f2p/p2p counts are in the evidence.
 */
function graderFailsBasePassesFix({ hiddenRoot, grade, git, repoRoot, task, runRoot }) {
  const fixFiles = new Set(
    git(['diff', '--name-only', '--no-color', task.base, task.laneTip], { cwd: repoRoot })
      .split('\n').map((s) => s.trim()).filter(Boolean),
  );
  const cloneFor = (blindId) => {
    const first = (grade.map[blindId] || [])[0];
    return first ? resolveClone(runRoot, first.taskId, first.arm) : null;
  };
  const heads = [];
  for (const [blindId, entry] of Object.entries(grade.byBlindId || {})) {
    const clone = cloneFor(blindId);
    const changedFiles = clone
      ? git(['diff', '--name-only', '--no-color', task.base, entry.head], { cwd: clone })
        .split('\n').map((s) => s.trim()).filter(Boolean)
      : [];
    const carriesFix = changedFiles.length > 0;
    const gradeCodes = entry.grade || { resolved: false, f2p: { pass: 0, fail: 0, failed: [] }, p2p: { pass: 0, fail: 0, failed: [] } };
    const sameFilesAsPatch = carriesFix && changedFiles.length === fixFiles.size && changedFiles.every((f) => fixFiles.has(f));
    const okForKind = carriesFix
      ? sameFilesAsPatch && Boolean(gradeCodes.resolved) && gradeCodes.f2p.fail === 0 && gradeCodes.p2p.fail === 0
      : !gradeCodes.resolved && gradeCodes.f2p.fail >= 1;
    heads.push({
      blindId,
      arms: (grade.map[blindId] || []).map((e) => `${e.arm}:${e.which}`),
      carriesFix,
      sameFilesAsPatch,
      changedFiles,
      resolved: Boolean(gradeCodes.resolved),
      f2p: { pass: gradeCodes.f2p.pass, fail: gradeCodes.f2p.fail },
      p2p: { pass: gradeCodes.p2p.pass, fail: gradeCodes.p2p.fail },
      rerun: Boolean(gradeCodes.rerun),
      gradeErrors: (entry.errors || []).map((e) => e.code || e.stage),
      ok: okForKind && !(entry.errors || []).length,
      clone,
    });
  }
  const ok = heads.length >= 2
    && heads.some((h) => !h.carriesFix) && heads.some((h) => h.carriesFix)
    && heads.every((h) => h.ok)
    && new Set(heads.map((h) => h.blindId)).size === heads.length;
  return { ok, evidence: { fixFiles: [...fixFiles].sort(), heads, hiddenRoot } };
}

/** The neutral identity every harness-created commit carries (replay-repo.js NEUTRAL_EMAIL). */
const HARNESS_AUTHOR_EMAIL = 'fair-compare@invalid';

/**
 * The tools checkout is untouched BY THE RUN: nothing the harness authored was added to it — no `main`
 * the run moved, no ref the run created, no ref the run deleted — the working tree is byte-identical
 * (`git status --porcelain`), and every replay clone is remote-less.
 *
 * The ref and `main` checks are attributional rather than a bare before/after diff, because the tools
 * checkout is a SHARED repository — the lead and sibling worktrees create `fix/*` branches, land on
 * `main` and DELETE their own `release/*` branch while a dry run is in flight, and a bare diff would
 * report their work as the run's. Attribution is safe here because every commit the harness itself
 * makes is stamped with the neutral `fair-compare@invalid` identity (replay-repo.js) and every ref it
 * could create is named after the run: a ref this run added or deleted, or a `main` this run moved, is
 * one whose tip carries that author (deletions are attributed from the author captured at baseline —
 * the tip is unreadable once the ref is gone). Foreign churn is recorded in the evidence (refs by NAME
 * only — never an author or a subject) and does not fail the proof.
 */
function isolationProof({ runId, runRoot, task, git, repoRoot, baseline, refsOf, statusOf, armsClones }) {
  const mainSha = git(['rev-parse', 'main'], { cwd: repoRoot }).trim();
  const refs = refsOf();
  const status = statusOf();
  const before = new Map(baseline.refs.map((r) => [r.ref, r.authorEmail]));
  const after = new Map(refs.map((r) => [r.ref, r.authorEmail]));
  // A ref named after the run is harness-scoped even when its tip's authorship cannot be read.
  const mentionsHarness = (ref) => ref.includes(runId) || ref.includes('fair-compare');
  const own = (ref, authorEmail) => authorEmail === HARNESS_AUTHOR_EMAIL || mentionsHarness(ref);
  const classify = (ref, fallbackEmail) => {
    if (fallbackEmail !== undefined) return { ref, harnessOwned: own(ref, fallbackEmail) };
    try {
      return { ref, harnessOwned: own(ref, String(git(['log', '-1', '--format=%ae', ref], { cwd: repoRoot })).trim()) };
    } catch {
      return { ref, harnessOwned: mentionsHarness(ref) ? true : null }; // unknown authorship is never assumed foreign
    }
  };
  const refsAdded = refs.filter((r) => !before.has(r.ref)).map((r) => classify(r.ref));
  const refsRemoved = baseline.refs.filter((r) => !after.has(r.ref)).map((r) => classify(r.ref, r.authorEmail));
  const mainMoved = mainSha !== baseline.mainSha;
  const mainMove = mainMoved ? classify('main') : null;
  const remotes = {};
  for (const arm of armsClones) {
    const clone = path.join(runRoot, 'arms', task.taskId, arm, 'repo');
    if (!fs.existsSync(clone)) { remotes[arm] = null; continue; }
    remotes[arm] = git(['remote'], { cwd: clone }).split('\n').map((s) => s.trim()).filter(Boolean);
  }
  const noRemotes = Object.values(remotes).every((list) => Array.isArray(list) && list.length === 0);
  const mainMovedByHarness = Boolean(mainMove && mainMove.harnessOwned !== false);
  const evidence = {
    mainShaBefore: baseline.mainSha,
    mainShaAfter: mainSha,
    mainShaEqual: !mainMoved,
    mainMovedByHarness,
    refCountBefore: baseline.refs.length,
    refCountAfter: refs.length,
    refsAddedByHarness: refsAdded.filter((r) => r.harnessOwned !== false).map((r) => r.ref),
    refsAddedElsewhere: refsAdded.filter((r) => r.harnessOwned === false).map((r) => r.ref),
    refsRemovedByHarness: refsRemoved.filter((r) => r.harnessOwned !== false).map((r) => r.ref),
    refsRemovedElsewhere: refsRemoved.filter((r) => r.harnessOwned === false).map((r) => r.ref),
    statusEqual: status === baseline.status,
    remotes,
  };
  return {
    ok: !mainMovedByHarness
      && refsAdded.every((r) => r.harnessOwned === false)
      && refsRemoved.every((r) => r.harnessOwned === false)
      && status === baseline.status
      && noRemotes,
    evidence,
  };
}

/** The sealed map verifies, and nothing under blind/ names an arm or a model (names, grade.json, briefs). */
function blindProof({ hiddenRoot, modelIds }) {
  let verified = false;
  let mapError = null;
  try { openMap({ hiddenRoot }); verified = true; } catch (error) { mapError = (error && error.message) || String(error); }
  const mapJson = path.join(hiddenRoot, 'blind', 'map.json');
  const mapSha = path.join(hiddenRoot, 'blind', 'map.sha256');

  const forbidden = [...ARM_CODES, ...modelIds];
  const leaks = [];
  const briefDiffCounts = [];
  for (const file of walkFiles(path.join(hiddenRoot, 'blind'))) {
    const base = path.basename(file);
    if (/^map\.(json|sha256)$/.test(base)) continue; // the sealed mapping legitimately names arms
    const nameHit = findForbiddenWord(base, forbidden);
    if (nameHit) leaks.push({ file: base, where: 'name', word: nameHit });
    if (base === 'grade.json' || /\.brief\.md$/.test(base)) {
      const text = fs.readFileSync(file, 'utf8');
      const contentHit = findForbiddenWord(text, forbidden);
      if (contentHit) leaks.push({ file: base, where: 'content', word: contentHit });
      if (/\.brief\.md$/.test(base)) {
        briefDiffCounts.push({ file: base, diffs: (text.match(/diff\.patch/g) || []).length });
      }
    }
  }
  const everyBriefNamesOneDiff = briefDiffCounts.length > 0 && briefDiffCounts.every((b) => b.diffs === 1);
  const evidence = {
    mapJsonPresent: fs.existsSync(mapJson),
    mapShaPresent: fs.existsSync(mapSha),
    verified,
    mapError,
    leaks,
    briefDiffCounts,
  };
  return {
    ok: fs.existsSync(mapJson) && fs.existsSync(mapSha) && verified && leaks.length === 0 && everyBriefNamesOneDiff,
    evidence,
  };
}

/** The report carries OO/OL/DD one row each and DL one row per segment; review fires only on DL. */
function reportRowsProof(rows) {
  const labels = {};
  for (const row of rows) {
    if (!labels[row.arm]) labels[row.arm] = [];
    labels[row.arm].push(row.segment);
  }
  const dlSegments = rows.filter((r) => r.arm === 'DL').map((r) => r.segment);
  const reviewFiredArms = [...new Set(rows.filter((r) => r.reviewFired).map((r) => r.arm))].sort();
  const setupDefects = rows
    .filter((r) => r.setupDefects && r.setupDefects.length)
    .map((r) => ({ arm: r.arm, segment: r.segment, defects: r.setupDefects }));
  const ok = Boolean(labels.OO && labels.OL && labels.DD)
    && dlSegments.includes('deepseek_first_draft') && dlSegments.includes('post_review')
    && dlSegments.length === 2
    && reviewFiredArms.length === 1 && reviewFiredArms[0] === 'DL'
    && setupDefects.length === 0;
  return { ok, evidence: { rows: rows.length, labels, reviewFiredArms, setupDefects } };
}

function readRecord(runRoot, taskId, arm) {
  const file = path.join(runRoot, 'arms', taskId, arm, 'record.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// `isolationProof` is exported as the proof seam: it is a pure function of the baseline snapshot and
// the injected git/refs/status readers, so a caller can exercise its attribution rules directly.
module.exports = { run, parseArgs, isolationProof, STRONG_MODEL, ECONOMY_MODEL, ARM_CODES };
