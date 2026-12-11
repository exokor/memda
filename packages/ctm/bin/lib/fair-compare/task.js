'use strict';

// Resolve a landed lane into an arm-neutral Task, and render the brief an arm
// lead reads.
//
// The clone holds base's
// ancestry, so the brief must never carry a future sha. `renderArmBrief` is deterministic and
// carries no slug landing sha, no laneTip, no model name, no EM/owner text.

const fs = require('node:fs');
// The repository layout table (project id <-> workspace directory). Required rather than spelled:
// the OSS export moves every project directory, so a literal name is stale in one of the two trees.
// Loaded lazily: the release payload excludes the repository-root bin/, and a module-scope load of
// an excluded file throws while the module is evaluated (public-runtime-closure refuses it).
function projectDirs() {
  return require('../../../../../tools/lib-repo-layout').projectDirs();
}
const { defaultGit } = require('./replay-repo');

// A path is a "test" when it lives under a tests/ (or test/, optional -integration/-e2e) directory
// or carries a .test.js / .spec.js suffix.
const TEST_PATH_RE = /(^|\/)tests?(-integration|-e2e)?\/|\.(test|spec)\.js$/;

function openReadOnlyDb(coreDbPath, dbFactory) {
  if (dbFactory) return dbFactory(coreDbPath);
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(coreDbPath, { readOnly: true });
}

/** Read the lane row (scope_md, done_criteria_json, lane_class) from core.db, read-only. */
function readLane({ coreDbPath, slug, dbFactory }) {
  const empty = { scopeMd: null, doneCriteria: [], laneClass: null };
  if (!coreDbPath || !fs.existsSync(coreDbPath)) return empty;
  let db = null;
  try {
    db = openReadOnlyDb(coreDbPath, dbFactory);
    const row = db
      .prepare('SELECT slug, lane_class, scope_md, done_criteria_json FROM program_lanes WHERE slug = ?')
      .get(slug);
    if (!row) return empty;
    let doneCriteria = [];
    if (row.done_criteria_json) {
      const parsed = JSON.parse(row.done_criteria_json);
      doneCriteria = (Array.isArray(parsed) ? parsed : []).map((c) => {
        if (c && typeof c === 'object' && typeof c.text === 'string') return c.text;
        return String(c);
      });
    }
    return { scopeMd: row.scope_md == null ? null : String(row.scope_md), doneCriteria, laneClass: row.lane_class == null ? null : String(row.lane_class) };
  } catch (e) {
    // A missing/unreadable lane row is NOT fatal: scopeMd stays null and the CLI reports it.
    return empty;
  } finally {
    if (db && typeof db.close === 'function') {
      try {
        db.close();
      } catch (e) {
        /* expected: the read-only handle was already closed */
      }
    }
  }
}

/**
 * True when `file` exists at `commit` — `git cat-file -e <commit>:<path>` through the same injected
 * `git` seam `resolveTask` already uses (argv array, never a shell string). A non-zero exit means the
 * path is absent there; it is reported absent, never guessed at.
 */
function existsAtCommit(git, repoRoot, commit, file) {
  try {
    git(['cat-file', '-e', `${commit}:${file}`], { cwd: repoRoot });
    return true;
  } catch (e) {
    // Non-zero = the path does not exist at that commit (or the commit is unreadable). Either way it
    // must NOT be named in the arm brief: an unverifiable path is treated as absent.
    return false;
  }
}

/**
 * Find the landing merge on `main` whose subject starts `land(<slug>-` (searching ALL of main's
 * history, not just the first parent), then derive base / laneTip / hunks / files.
 */
function resolveTask({ repoRoot, slug, coreDbPath = null, git = defaultGit, dbFactory = null }) {
  if (!repoRoot || !slug) throw new Error('resolveTask: repoRoot and slug are required');
  const log = git(['log', 'main', '--format=%H%x09%s'], { cwd: repoRoot });
  const prefix = `land(${slug}-`;

  let landedMerge = null;
  for (const line of log.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    if (line.slice(tab + 1).startsWith(prefix)) {
      landedMerge = line.slice(0, tab);
      break;
    }
  }
  if (!landedMerge) throw new Error(`resolveTask: no landing merge for slug ${slug} on main`);

  const firstParent = git(['rev-parse', `${landedMerge}^1`], { cwd: repoRoot }).trim();
  const laneTip = git(['rev-parse', `${landedMerge}^2`], { cwd: repoRoot }).trim();
  const base = git(['merge-base', firstParent, laneTip], { cwd: repoRoot }).trim();

  const files = git(['diff', '--name-only', base, laneTip], { cwd: repoRoot })
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
  const testFiles = files.filter((f) => TEST_PATH_RE.test(f));
  const srcFiles = files.filter((f) => !TEST_PATH_RE.test(f));

  const diffU0 = git(['diff', '-U0', base, laneTip], { cwd: repoRoot });
  const hunks = (diffU0.match(/^@@/gm) || []).length;

  const lane = readLane({ coreDbPath, slug, dbFactory });

  // `testFiles` are the GOLD commit's test files — exactly the list `buildGrader` turns into
  // the hidden F2P/P2P grader — so naming them in the arm brief would tell the arm which tests grade it.
  // A test file the gold commit ADDS does not even exist in the arm's base clone, so a command naming it
  // would fail outright. Only the test files that already exist at `base` are safe to name; the rest are
  // deliberately dropped here, and `renderArmBrief` (pure) never sees them.
  const visibleTestFiles = testFiles.filter((f) => existsAtCommit(git, repoRoot, base, f));

  return {
    taskId: slug,
    slug,
    base,
    landedMerge,
    laneTip,
    hunks,
    files,
    testFiles,
    visibleTestFiles,
    srcFiles,
    scopeMd: lane.scopeMd,
    doneCriteria: lane.doneCriteria,
    laneClass: lane.laneClass,
  };
}

const READY_PROTOCOL = [
  '## READY protocol',
  '',
  'The runner trusts `git rev-parse HEAD` on your branch, not a hand-typed sha.',
  '',
  '1. Commit your work on your branch in this repository.',
  '2. Report ready with `memda_program_report` (`state: "ready"`).',
  '',
  'This task has no landing: never call `memda_landing_submit`, never push.',
  '',
].join('\n');

/**
 * A lane scope can carry a section that tells a lead how the lane is reviewed and landed. A replay lane's
 * scope IS this brief, so keeping that section would hand the reviewer a landing instruction that contradicts
 * the harness's own no-landing rule. The replay lane must carry the TASK only; this heading marks the section
 * to drop.
 */
const LEAD_PROTOCOL_HEADING_RE = /^##\s+how this lane is reviewed and landed\b/i;

/**
 * Drop the lead-protocol section (from its heading to the next `##` heading, or the end) from a lane scope,
 * so the rendered brief carries the task and its done criteria but no landing instruction. Every other
 * section is preserved verbatim; the harness's own no-landing READY rule is added by `renderArmBrief`.
 *
 * @param {string|null|undefined} scope the raw lane `scope_md`
 * @returns {string} the scope with the lead-protocol section removed
 */
function stripLeadProtocol(scope) {
  const text = scope == null ? '' : String(scope);
  const kept = [];
  let skipping = false;
  for (const line of text.split('\n')) {
    if (!skipping && LEAD_PROTOCOL_HEADING_RE.test(line)) { skipping = true; continue; }
    // A later `##` heading ends the lead protocol; keep it (and everything after) as its own section.
    if (skipping && /^##\s/.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  // Collapse the blank run the removed section leaves behind, so the same scope always renders the same.
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The launcher each project documents for ONE test file, keyed by PROJECT ID — never by a
 * directory name. The OSS export moves every project directory through the export routing registry's
 * pathMap, so a spelled directory name is stale in one
 * tree and would name a command that cannot run there; the directory each id maps to comes from the
 * layout table (tools/lib-repo-layout.js), which both trees resolve for themselves.
 *
 * The forms are the projects' own (`packages/ctm/CLAUDE.md` "Fast loop": the brokered launcher;
 * `packages/agent/CLAUDE.md` "Fast loop" — one test file: `node tests/run-hermetic.js tests/<file>.test.js`).
 */
const TEST_LAUNCHER_BY_PROJECT_ID = Object.freeze({
  ctm: ['node', 'bin/run-test-suite.js'],
  'memda': ['node', 'tests/run-hermetic.js'],
});

/** This tree's layout: `{ <project dir>: <launcher argv> }` for the projects above that it carries. */
function launcherByDirectory() {
  const dirs = projectDirs();
  const map = new Map();
  for (const [id, argv] of Object.entries(TEST_LAUNCHER_BY_PROJECT_ID)) {
    if (dirs[id]) map.set(dirs[id], argv);
  }
  return map;
}

/**
 * The exact runnable test command for a task — the task's own declared `testCommand` when it
 * has one, else one `(cd <project dir> && <launcher> <files…>)` command per project the task's tests
 * live in, else null (and `renderArmBrief` keeps its generic line).
 *
 * It reads `visibleTestFiles` (the test files that exist at the task's BASE commit, computed by
 * `resolveTask`), never `testFiles`: the latter are the gold commit's files, i.e. the hidden grader's
 * own inputs, and a file gold ADDS does not exist in the arm's clone. A file outside the projects this
 * tree carries a launcher for has none here, so the whole command falls back to the generic line rather
 * than naming a command that cannot run every test the task has.
 */
function taskTestCommand(task) {
  if (!task) return null;
  if (typeof task.testCommand === 'string' && task.testCommand.trim()) return task.testCommand.trim();
  const files = Array.isArray(task.visibleTestFiles) ? task.visibleTestFiles.filter(Boolean) : [];
  if (!files.length) return null;
  const launchers = launcherByDirectory();
  // Longest directory first, so a project nested under another is never shadowed by its parent.
  const dirs = [...launchers.keys()].sort((a, b) => b.length - a.length);
  const byDirectory = new Map();
  for (const file of files) {
    const rel = String(file);
    const dir = dirs.find((d) => rel.startsWith(`${d}/`));
    if (!dir) return null;
    if (!byDirectory.has(dir)) byDirectory.set(dir, []);
    byDirectory.get(dir).push(rel.slice(dir.length + 1));
  }
  return [...byDirectory]
    .map(([dir, rels]) => `(cd ${dir} && ${launchers.get(dir).join(' ')} ${rels.join(' ')})`)
    .join(' && ');
}

/**
 * An arm brief that tells the model the tests CANNOT be run. Four orderings — a negative
 * phrase before the run verb, the run noun before "cannot be run", "not possible to run the tests",
 * and "running the tests is not possible" — so a sentence of that shape and its close variants are
 * caught. An ordinary instruction ("Run the relevant tests before you finish.") must not match.
 */
const BLIND_BRIEF_RE = new RegExp(
  [
    // Ordering A: cannot / unable / not able / is-not / are-not ... run|execute|invoke ... tests|code.
    String.raw`(?:can\s*not|can['’]t|cannot|unable|not\s+able|no\s+way|is\s+not|isn['’]t|are\s+not|aren['’]t)\s+(?:to\s+)?(?:run|running|execute|executing|invoke|invoking)\s+(?:the\s+|any\s+|your\s+)?(?:tests?|test\s+suite|code|specs?)`,
    // Ordering B: tests|code ... cannot / may-not / will-not / is-not ... (be) run|executed|invoked.
    String.raw`(?:tests?|test\s+suite|code|specs?)\s+(?:can\s*not|can['’]t|cannot|may\s+not|might\s+not|will\s+not|won['’]t|is\s+not|isn['’]t|are\s+not|aren['’]t)\s+(?:be\s+)?(?:run|running|executed|executing|invoked|invoking)`,
    // Ordering C: (it is) not possible / impossible to run|execute the tests|code.
    String.raw`(?:not\s+possible|impossible)\s+to\s+(?:run|execute|invoke)\s+(?:the\s+|any\s+|your\s+)?(?:tests?|test\s+suite|code|specs?)`,
    // Ordering D: running|executing the tests ... is not possible|available|an option.
    String.raw`(?:run|running|execute|executing|invoke|invoking)\s+(?:the\s+|any\s+|your\s+)?(?:tests?|test\s+suite|code|specs?)\s+(?:is\s+not|isn['’]t|are\s+not|aren['’]t|will\s+not|won['’]t)\s+(?:possible|available|supported|an\s+option)`,
  ].join('|'),
  'i',
);

/** The first line of `briefText` that says the tests cannot be run, or `{refused: false, line: null}`. */
function detectBlindBrief(briefText) {
  const text = briefText == null ? '' : String(briefText);
  for (const line of text.split('\n')) {
    if (BLIND_BRIEF_RE.test(line)) return { refused: true, line: line.trim() };
  }
  return { refused: false, line: null };
}

/**
 * Decide whether a prepared arm brief is refused. A brief declaring the tests cannot
 * be run is refused unless the task declares `testsRunnable: false`; with that declaration the arm is
 * instead labelled `blind` in its record (`prepare` sets `blind: true` on task.json and its summary
 * row) rather than stopped.
 *
 * @returns {{refused: boolean, blind: boolean, line: string|null}}
 */
function briefRunnability(briefText, testsRunnable = true) {
  const hit = detectBlindBrief(briefText);
  if (!hit.refused) return { refused: false, blind: false, line: null };
  if (testsRunnable === false) return { refused: false, blind: true, line: hit.line };
  return { refused: true, blind: false, line: hit.line };
}

/**
 * Render the arm-neutral brief. Same task -> same bytes. Contains ONLY the Task heading, the lane
 * scope (with the v20 LEAD protocol stripped), the numbered done criteria, the Working rules
 * and the READY protocol (whose ONE landing rule is the harness's own no-landing rule).
 */
function renderArmBrief(task) {
  const lines = [];
  lines.push('# Task');
  lines.push('');
  const scope = stripLeadProtocol(task.scopeMd);
  lines.push(scope ? scope : '_(no scope recorded for this lane)_');
  lines.push('');
  lines.push('## Done criteria');
  lines.push('');
  const criteria = task.doneCriteria && task.doneCriteria.length ? task.doneCriteria : ['(none recorded for this lane)'];
  criteria.forEach((text, i) => lines.push(`${i + 1}. ${text}`));
  lines.push('');
  lines.push('## Working rules');
  lines.push('');
  lines.push('- You are working inside a standalone git repository.');
  lines.push('- Delegate worker-class work (edits, test runs, read sweeps) with `memda_delegate_implementation`, naming no model.');
  lines.push('- Review worker diffs yourself.');
  const testCommand = taskTestCommand(task);
  lines.push(testCommand ? `- Run the relevant tests before you finish: \`${testCommand}\`.` : '- Run the relevant tests before you finish.');
  lines.push('- Do not ask questions — decide and proceed.');
  lines.push('- Never push, never land, and never open a pull request.');
  lines.push('');
  lines.push(READY_PROTOCOL);
  return lines.join('\n');
}

module.exports = { resolveTask, renderArmBrief, stripLeadProtocol, TEST_PATH_RE, taskTestCommand, TEST_LAUNCHER_BY_PROJECT_ID, briefRunnability, detectBlindBrief, BLIND_BRIEF_RE };
