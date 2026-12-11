#!/usr/bin/env node
'use strict';

// BASE-RED TOLERANCE for the COMMIT GATE.
//
// A base commit that is lint-red on both projects makes every
// session's commit gate on that base fail lint for findings its own change did not touch. The
// queue already subtracts main's debt for a LANDING batch (`lib/landing/base-red.js`); this is
// the same idea one lane earlier, for the developer's own commit gate.
//
// The subtraction is deliberately narrow:
//   * a failing identity the verifier already recorded red at (or before) the commit's plan base
//     comes out — `baseRedFor(ctx, planBase)`, the base-red evidence reader, is the ONLY test evidence;
//   * a LINT identity comes out only when the same lint run on the plan base tree prints the same
//     violation lines (`failureIdentity.violationLines`, the same comparison `triage.lintClassification`
//     makes);
//   * everything else — an identity nobody proved red, an unreadable log, a FAIL phase that names no
//     identity at all — keeps FAIL. INCONCLUSIVE is never converted to PASS.
//
// Privacy, secrets, gitleaks, the isolation check and every `commit-msg` check run BEFORE or
// outside this gate (tools/pre-commit-hook.sh runs them before the gate; the gate's own privacy phase
// is a phase like any other) and are never consulted here: this file reads the gate log, the landing
// metrics store and the plan base tree, and nothing else.
//
// CLI: node tools/gate-base-red.js --log <gate log> --plan-base <oid> --repo <root> [--json]
//                                 [--json-out <path>]
//   exit 0  every failing identity is base-red — stdout carries one `[test-gate] TOLERATED ...` line
//           per identity (the gate echoes them, then its unchanged VERDICT: PASS);
//   exit 1  at least one identity is not tolerated, or a FAIL phase named no identity, or the run was
//           not a real FAIL — stdout is EMPTY (the gate's output stays byte-identical) and the reason
//           is one line on stderr.
// Flag: CTM_GATE_BASE_RED_TOLERANCE !== '0' (on in source; `0` restores today's verdict).
//
// `--json-out <path>` additionally PERSISTS the decision as
// `{ tolerated: string[], untolerated: string[], reason: string|null }`, the same outcome codes this
// tool already decides with (see outcomeRecord) -- null when everything was tolerated. It is the
// ONLY effect of the flag: stdout, stderr and the exit code are exactly what they are without it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
// Every require here is a LITERAL relative specifier, never a joined repo-root path: the export
// rewrites module specifiers, and it renames this tree's bin directory (tools/ -> tools/), so a literal
// join segment would name a directory the destination does not have (tools/repo-root-join-lint.js). The
// sibling layout table is required the same way.
const { projectDirs } = require('./lib-repo-layout.js');
const { binDirName } = require('../packages/shared/repo-root.js');
// the platform temp root from the ONE seam, never a hardcoded POSIX temp path.
const { tmpRoot } = require('../packages/shared/platform/fs-path.js');
const { getDataDir } = require('../packages/ctm/lib/data-dir.js');
const store = require('./lint-result-store.js');
const baseRed = require('../packages/ctm/lib/landing/base-red.js');
const failureIdentity = require('../packages/ctm/lib/landing/failure-identity.js');
const stats = require('../packages/ctm/lib/landing/stats.js');
const state = require('../packages/ctm/lib/landing/state.js');
const mergeFirst = require('../packages/ctm/lib/landing/merge-first.js');
const { boolFlag } = require('../packages/ctm/lib/env-flags.js');

// the identity comparison: `kind\0phase\0key` with the phase dropped is what a test README
// calls "the same file", so two runs of one file under two phase spellings still compare equal
// (`base-red.narrow`'s rule, read here through the module that owns it).
const NUL = '\u0000';
// A NUL byte does not survive `tee`/`grep`/a terminal, and the line must stay greppable, so the
// separator is PRINTED as the two characters `\0`. The evidence file keeps the raw key.
const visibleKey = (key) => String(key).split(NUL).join('\\0');

const FAIL_LINE = /^\[test-gate\] FAIL {2}(\S+) \(exit (\d+)/;
const INCONCLUSIVE_LINE = /^\[test-gate\] (?:INCONCLUSIVE {2}(\S+)|VERDICT: INCONCLUSIVE)/;
const FAILING_PHASE_LINE = /^\[test-gate\]\s+failing:\s+phase=(\S+)/;
// The section header the gate prints before each phase's own transcript (`>>> <phase>`): the only
// reliable way to attribute an identity to the phase that produced it.
const PHASE_HEADER = /^\[test-gate\] >>> (\S+)/;
const TOLERATED_PREFIX = '[test-gate] TOLERATED base-red ';
const DIAG = '[gate-base-red] ';

function option(args, name) {
  const index = args.indexOf(name);
  if (index < 0) return null;
  const value = args[index + 1];
  return value === undefined || value.startsWith('--') ? null : value;
}

function flagEnabled() {
  // on in source. Read per call, never at load, so a long-lived process and a test each
  // see the environment their own process was started with.
  return boolFlag('CTM_GATE_BASE_RED_TOLERANCE', true);
}

/** The FAIL phases a gate transcript names, as `{ name, rc }`; rc 0/3 are not FAILs. */
function failPhases(logText) {
  const found = [];
  for (const line of String(logText || '').split('\n')) {
    const match = FAIL_LINE.exec(line);
    if (!match) continue;
    const rc = Number(match[2]);
    if (rc === 0 || rc === 3) continue;
    found.push({ name: match[1], rc });
  }
  return found;
}

function isInconclusiveOnly(logText) {
  const text = String(logText || '');
  if (failPhases(text).length > 0) return false;
  return text.split('\n').some((line) => INCONCLUSIVE_LINE.test(line));
}

function firstFailingPhaseName(logText) {
  for (const line of String(logText || '').split('\n')) {
    const match = FAILING_PHASE_LINE.exec(line);
    if (match) return match[1];
  }
  const phases = failPhases(logText);
  return phases.length ? phases[0].name : 'unknown';
}

/**
 * The identities each `[test-gate] >>> <phase>` section of a transcript holds, keyed by phase name
 * A phase whose own section names nothing has no identity, however many other
 * phases named — sectioning is what keeps one base-red phase from covering for a crashed neighbour.
 * @param {string} logText
 * @returns {Map<string, Array<object>>}
 */
function identitiesBySection(logText) {
  const sections = new Map();
  let current = null;
  for (const line of String(logText || '').split('\n')) {
    const header = PHASE_HEADER.exec(line);
    if (header) {
      current = header[1];
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current) sections.get(current).push(line);
  }
  const byPhase = new Map();
  for (const [name, lines] of sections) {
    const parsed = failureIdentity.identitiesFromLog(lines.join('\n'));
    byPhase.set(name, Array.isArray(parsed.identities) ? parsed.identities : []);
  }
  return byPhase;
}

/**
 * The fail-open this closes: EVERY FAIL phase must be covered by at least one
 * parsed identity. A phase A that is genuinely base-red next to a phase B that FAILed with unparseable
 * output (a crashed suite, a timeout, a swallowed transcript) is exactly the fail-open — B would be
 * ignored and the gate would turn green. An identity counts for a phase when the phase's own section
 * produced it, or when the identity's own `phase` field names that phase (the older flat-transcript
 * shape). Returns the phase names no identity covers.
 */
function uncoveredFailPhases(logText, phases, identities) {
  const bySection = identitiesBySection(logText);
  // an identity minted by the gate's own per-phase verdict row (`[test-gate] FAIL  <name>
  // (exit N, …)`, failure-identity.js's `fromVerdictRow`) proves the phase FAILED and nothing more —
  // the row is printed for EVERY failed phase, so it can never say what inside the phase failed.
  // Counting it as coverage is the fail-open this function exists to close: a phase whose transcript
  // yielded no identity (a crashed suite, a timeout, a swallowed log) would be "covered" by its own
  // verdict row. The section's own identities and the flat ones are filtered the same way.
  const attributing = identities.filter((identity) => !identity.fromVerdictRow);
  return phases
    .filter((phase) => {
      const inSection = (bySection.get(phase.name) || []).filter((identity) => !identity.fromVerdictRow);
      const namedByPhase = attributing.some((identity) => identity.phase === phase.name);
      return inSection.length === 0 && !namedByPhase;
    })
    .map((phase) => phase.name);
}

/** The landing metrics/fence store root (`$(git rev-parse --git-common-dir)/landing`). */
function landingRootFor(repo) {
  return state.landingDir(repo);
}

// The durable record wants `(evidence: verify-row <tip>)`: the tip of the metrics row the subtraction stopped on,
// and the fence observation's own tip. Read the same way `baseRedFor` reads them, so the printed tip
// is the row that produced the evidence and never a second opinion about it.
async function readTips(root, cwd, planBase) {
  const tips = { row: null, fence: null };
  try {
    const rows = (await stats.readMetrics(root)).rows;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const row = rows[index];
      if (!row || row.event !== 'verify' || row.verdict !== 'FAIL') continue;
      if (!Array.isArray(row.identities) || !row.identities.length) continue;
      if (!baseRed.atOrBefore(cwd, row.tip, planBase)) continue;
      tips.row = row.tip || null;
      break;
    }
  } catch (error) {
    /* expected: an unreadable metrics stream is "no tip to name" — the subtraction itself already
       reported no evidence, so this only affects the wording of a line that is never printed */
    tips.row = null;
  }
  try {
    const observation = state.readJsonSafe(mergeFirst.fenceStatePath(root));
    if (observation && Array.isArray(observation.identities) && baseRed.atOrBefore(cwd, observation.tip, planBase)) {
      tips.fence = observation.tip || null;
    }
  } catch (error) {
    /* expected: a missing/torn fence observation is "no observation yet", exactly as base-red reads it */
    tips.fence = null;
  }
  return tips;
}

function shortTip(tip) {
  return typeof tip === 'string' && tip ? tip.slice(0, 12) : '?';
}

// --- the lint half ----------------------------------------------------------------------

const LINT_TIMEOUT_MS = 120000;

// A scratch parent that exists: `os.tmpdir()` is a caller-supplied path (`TMPDIR`), and a harness
// that names a directory it never created must not turn into "the base lint could not run".
function scratchParent() {
  for (const candidate of [os.tmpdir(), tmpRoot({ dataDir: getDataDir() })]) {
    try {
      fs.mkdirSync(candidate, { recursive: true });
      return fs.realpathSync(candidate);
    } catch (error) {
      /* expected: an unusable TMPDIR falls through to the next candidate, never to a throw */
    }
  }
  return os.tmpdir();
}

// The plan base tree, materialized once per process, with each project's install linked in from the
// live checkout — the same "the base tree must be runnable" discipline `triage.rerunLintsInWorktree`
// applies (a lint that cannot RUN on base proves nothing about base, so it is never base-red).
function makeTreeMaterializer(repo) {
  let dir = null;
  let failure = null;
  // the base tree's OWN snapshot, taken once per materialized worktree and shared by
  // every identity of this run. The worktree `git worktree add --detach <tmp> <planBase>` just
  // created IS the base revision's tree, so `treeSnapshot(tmp)` is the matching source -- the base
  // revision's blobs, its own (clean) status, and the store the base lint results are keyed in.
  let snapshotTaken = false;
  let baseSnapshot = null;
  let storeDirTaken = false;
  let baseStoreDir = null;
  return {
    path: () => dir,
    failure: () => failure,
    snapshot() {
      if (!dir || snapshotTaken) return baseSnapshot;
      snapshotTaken = true;
      baseSnapshot = store.cacheEnabled() ? store.treeSnapshot(dir) : null;
      return baseSnapshot;
    },
    storeDir() {
      if (!dir || storeDirTaken) return baseStoreDir;
      storeDirTaken = true;
      baseStoreDir = store.storeDir(dir);
      return baseStoreDir;
    },
    async ensure(planBase) {
      if (dir || failure) return dir;
      const tmp = fs.mkdtempSync(path.join(scratchParent(), 'gate-base-red-'));
      const res = spawnSync('git', ['-C', repo, 'worktree', 'add', '--detach', '--quiet', tmp, planBase], { encoding: 'utf8' });
      if (res.status !== 0) {
        failure = String(res.stderr || res.stdout || `git worktree add exited ${res.status}`).trim().split('\n')[0];
        fs.rmSync(tmp, { recursive: true, force: true });
        return null;
      }
      const dirs = Object.values(projectDirs(repo));
      for (const sub of ['', ...dirs]) {
        const live = path.join(repo, sub, 'node_modules');
        const staged = path.join(tmp, sub, 'node_modules');
        try {
          if (fs.existsSync(live) && !fs.existsSync(staged)) fs.symlinkSync(live, staged, 'dir');
        } catch (error) {
          /* expected: a tree whose install cannot be linked still runs every lint that needs no
             dependencies — a link failure must not turn into "base is green" */
        }
      }
      dir = tmp;
      return dir;
    },
    cleanup() {
      if (!dir) return;
      try {
        spawnSync('git', ['-C', repo, 'worktree', 'remove', '--force', dir], { encoding: 'utf8' });
      } catch (error) {
        /* expected: best-effort teardown; a leftover worktree is registration noise, never a verdict */
      }
      fs.rmSync(dir, { recursive: true, force: true });
      dir = null;
    },
  };
}

// The command string is read out of a gate transcript and re-run INSIDE the base worktree, so it is the
// one place this tool executes text it did not itself compose. Only the lint chain's own shapes are lint
// commands (fix rounds 1, 2 and 3):
//
//   node <binDir>/<script>.js [args...]                 a chain entry, run from the project directory
//   node ../<binDir>/<script>.js [args...]              the sibling project's chain entry
//   node '<ROOT>/<binDir>/<script>.js' … --repo '<ROOT>'  the gate's own probes (tools/test-gate.sh:2733)
//
// `<binDir>` is this tool's OWN bin directory, read off the file's location: `bin` in the tools
// checkout, `tools` in the OSS export (which renames `tools/` -> `tools/` and nests the projects one
// level deeper, `packages/ctm/` -> `packages/ctm/`). A SPELLED `tools/` is a layout fact about
// the tools checkout only: in the export it refuses every chain entry (`node tools/lint-check.js`), so
// the tool would re-run nothing and a FAIL main already had would stay FAIL there. The number of `..`s
// a chain entry may carry is the judged tree's own project depth, read from the layout table rather
// than assumed (`../` in tools, `../../` in the export).
//
// The command is TOKENIZED, not split: one level of single quoting is understood (`--repo '<abs root>'`),
// and no OTHER shell metacharacter may appear anywhere (`;`, `&`, `|`, `>`, `<`, backtick, `$`, `(`,
// `)`, `{`, `}`, `\`, `"`, newline), so nothing can concatenate, redirect or expand. The program must be
// exactly `node`, and the script — once a leading absolute tree root is resolved to relative — must be
// `<binDir>/<...>.js` or `../<binDir>/<...>.js`: every segment must START with a word character, `@` or
// `-`, so `tools/../etc/passwd` — a path that climbs out of the tree — is refused rather than
// normalized into one. An ABSOLUTE PATH ARGUMENT must point into the commit's own tree; it is rewritten
// onto the base worktree before the run, and an absolute path outside the tree is refused outright.
// Anything else is REFUSED — refused is not tolerated, so the FAIL stays.
const SEGMENT = '[\\w@-][\\w.@-]*';

// This tool's own bin directory, by the file's location and by the shared resolver (the authority every
// other caller asks). Both agree in every layout the repo has; the resolver is the cross-check, not a
// second source of truth, and a tree whose bin directory carries no probe still knows its own name.
function ownBinDirNames() {
  const names = new Set([path.basename(__dirname)]);
  try {
    names.add(binDirName(__dirname));
  } catch (error) {
    /* expected: no probe in this tree's bin dir — __dirname still names the directory this file is in */
  }
  return [...names].filter((name) => new RegExp(`^${SEGMENT}$`).test(name)).map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}
const BIN_DIR_NAMES = ownBinDirNames().join('|');
const LINT_SCRIPT_PATTERNS = new Map();

// The accepted script spellings for the tree being judged. The `..` bound is that tree's own project
// depth (`tools/lint-parallel.js` runs an entry with the project directory as cwd, so one `..` per
// segment of `<project dir>` reaches the bin directory), and the run-time containment check in
// `lintToleratedOnBase` is what actually keeps a run inside the base worktree.
function lintScriptPattern(treeRoot) {
  const key = String(treeRoot);
  const cached = LINT_SCRIPT_PATTERNS.get(key);
  if (cached) return cached;
  let depth = 1;
  try {
    depth = Math.max(1, ...Object.values(projectDirs(key)).map((dir) => String(dir).split('/').length));
  } catch (error) {
    /* expected: an unreadable layout table keeps the one-level bound — still a REFUSAL for deeper climbs */
  }
  const pattern = new RegExp(`^(?:\\.\\.\\/){0,${depth}}(?:${BIN_DIR_NAMES})\\/${SEGMENT}(?:\\/${SEGMENT})*\\.js$`);
  LINT_SCRIPT_PATTERNS.set(key, pattern);
  return pattern;
}
// `'` is deliberately absent: the tokenizer consumes quoting itself, and an unbalanced one is refused.
const SHELL_METACHARACTERS = /[;&|<>`$(){}\n\r\\"]/;

// The argv of a one-level-single-quoted command line, or null when it is not one this tool can read
// (an empty command, a shell metacharacter, an unbalanced quote).
function tokenizeCommand(command) {
  if (typeof command !== 'string') return null;
  const text = command.trim();
  if (!text || SHELL_METACHARACTERS.test(text)) return null;
  const tokens = [];
  let current = '';
  let started = false;
  let quoted = false;
  for (const char of text) {
    if (char === "'") { quoted = !quoted; started = true; continue; }
    if (!quoted && /\s/.test(char)) {
      if (started) { tokens.push(current); current = ''; started = false; }
      continue;
    }
    current += char;
    started = true;
  }
  if (quoted) return null;
  if (started) tokens.push(current);
  return tokens.length ? tokens : null;
}

// The tree-relative (`/`-separated) spelling of an absolute path inside `treeRoot`, or null. The tree
// root itself is `''` — inside, and rewritten to the base worktree root. An absolute path outside the
// tree — `..`-climbing included — is refused, never run.
function relativeToTree(target, treeRoot) {
  if (!path.isAbsolute(target) || typeof treeRoot !== 'string' || treeRoot === '') return null;
  const rel = path.relative(treeRoot, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

// `{program, script, args}` for a lint command this tool may run, or null for anything else.
function lintCommandPlan(cmd, treeRoot = REPO_ROOT) {
  const tokens = tokenizeCommand(cmd);
  if (!tokens || tokens.length < 2) return null;
  const [program, script, ...args] = tokens;
  if (program !== 'node') return null;
  const relScript = path.isAbsolute(script) ? relativeToTree(script, treeRoot) : script;
  if (!relScript || !lintScriptPattern(treeRoot).test(relScript)) return null;
  for (const arg of args) {
    if (path.isAbsolute(arg) && relativeToTree(arg, treeRoot) === null) return null;
  }
  return { program, script, args };
}

function isRerunnableLintCommand(cmd, treeRoot = REPO_ROOT) {
  return lintCommandPlan(cmd, treeRoot) !== null;
}

// The command as it must run in the BASE worktree: every absolute path the commit's tree answered for
// now names the same file there. Relative tokens are left alone — the cwd already moved.
function rewriteLintCommand(plan, treeRoot, baseRoot) {
  const rewrite = (token) => (path.isAbsolute(token) ? path.join(baseRoot, relativeToTree(token, treeRoot) || '') : token);
  return [rewrite(plan.script), ...plan.args.map(rewrite)];
}

// Is `target` inside `tree` (the tree itself counts)? A relative script token is resolved against the
// run's cwd — the identity's project directory — so this is what turns the `..` bound above into a
// guarantee: no spelling reaches a script outside the worktree the base lint is supposed to judge.
function insideTree(target, tree) {
  const rel = path.relative(tree, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The default base-lint runner: the argv is already tokenized, so nothing is left to expand. Kept
// exactly as it was (program `node`, the 120 s bound, the 16 MiB output cap) so a store MISS runs
// precisely the command this tool always ran; `lintToleratedOnBase` takes a runner so a unit test can
// prove a stored base result is served without spawning at all.
function runLintInTree({ program, argv, cwd }) {
  const res = spawnSync(program, argv, { cwd, encoding: 'utf8', timeout: LINT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
    signal: res.signal || null,
  };
}

// Does the same lint command print the same violation lines on the plan base tree? The refusals mirror
// `triage.lintClassification`: a run that could not start or timed out proves nothing, and a train
// finding with an EMPTY violation set is never "a subset of base's" (that would wave a genuinely
// unreadable failure through as main's debt). `repo` is the commit's own tree root, which every
// absolute path in the command must resolve inside before it is re-pointed at `tree`.
//
// this run goes through the SAME content-keyed store lint-parallel uses -- the key is the
// (command, node major, script closure, declared inputs) of the BASE tree, so a base lint another
// session already ran (or this one ran for an earlier identity) is served without spawning. The tree
// is the materialized base worktree, so its snapshot is the base revision's own blobs.
async function lintToleratedOnBase(materializer, planBase, identity, cache, repo, { runLint = runLintInTree } = {}) {
  const cmd = identity.key;
  if (!cmd) return false;
  if (cache.has(cmd)) return cache.get(cmd);
  const plan = lintCommandPlan(cmd, repo);
  if (!plan) {
    cache.set(cmd, false);
    return false;
  }
  const trainLines = Array.isArray(identity.detail) ? identity.detail : [];
  if (!trainLines.length) {
    cache.set(cmd, false);
    return false;
  }
  const tree = await materializer.ensure(planBase);
  if (!tree) {
    cache.set(cmd, false);
    return false;
  }
  const project = identity.project || '.';
  const cwd = project === '.' ? tree : path.join(tree, project);
  const argv = rewriteLintCommand(plan, repo, tree);
  if (!insideTree(path.resolve(cwd, argv[0]), tree)) {
    cache.set(cmd, false);
    return false;
  }
  const snapshot = typeof materializer.snapshot === 'function' ? materializer.snapshot() : store.treeSnapshot(tree);
  const dir = typeof materializer.storeDir === 'function' ? materializer.storeDir() : store.storeDir(tree);
  // The key is the command AS RUN (including the program), so two identities naming the same lint
  // command and the same base tree share one record.
  const res = await store.lintResult({
    argv: [plan.program, ...argv],
    cwd,
    snapshot,
    dir,
    run: () => runLint({ program: plan.program, argv, cwd }),
  });
  // A run that could not start or was killed proves nothing about base -- and is never stored, so it
  // stays a miss (the same refusal this tool always made). Only a MISS can carry those markers.
  if (!res.cached && (res.error || res.signal)) {
    cache.set(cmd, false);
    return false;
  }
  const baseLines = new Set(failureIdentity.violationLines(`${res.stdout || ''}${res.stderr || ''}`));
  const tolerated = trainLines.every((line) => baseLines.has(line));
  cache.set(cmd, tolerated);
  return tolerated;
}

// --- the verdict -----------------------------------------------------------------------------------

async function decide({ logText, planBase, repo, landingRoot }) {
  const verdict = { tolerated: [], untolerated: [], unattributed: [], reason: null };
  if (isInconclusiveOnly(logText)) {
    verdict.reason = 'inconclusive';
    return verdict;
  }
  const phases = failPhases(logText);
  const parsed = failureIdentity.identitiesFromLog(logText || '');
  const identities = Array.isArray(parsed.identities) ? parsed.identities : [];
  const uncovered = uncoveredFailPhases(logText, phases, identities);
  // the same exclusion as `uncoveredFailPhases` — identities the verdict row minted are not
  // attribution. A run whose ONLY identities are those has nothing runnable to subtract, so it is
  // UNATTRIBUTED, never a green verdict on a phase that named nothing.
  const attributed = identities.filter((identity) => !identity.fromVerdictRow);
  if (!attributed.length || uncovered.length) {
    // a FAIL phase that yields no identity — the whole run, or any single phase beside a
    // tolerated one — is UNATTRIBUTED and the verdict stays FAIL.
    verdict.reason = 'unattributed';
    verdict.unattributed.push(...(uncovered.length ? uncovered : [phases.length ? phases[0].name : firstFailingPhaseName(logText)]));
    return verdict;
  }
  const evidence = await baseRed.baseRedFor({ root: landingRoot, cwd: repo }, planBase, { workdir: repo });
  const comparable = new Set([...evidence].map((key) => {
    const parts = baseRed.identityParts(key);
    return parts ? `${parts.kind}${NUL}${parts.key}` : null;
  }).filter(Boolean));
  const tips = await readTips(landingRoot, repo, planBase);
  const materializer = makeTreeMaterializer(repo);
  const lintCache = new Map();
  try {
    for (const identity of identities) {
      const key = failureIdentity.identityKey(identity);
      const parts = baseRed.identityParts(key);
      const narrow = parts ? `${parts.kind}${NUL}${parts.key}` : null;
      if (narrow && comparable.has(narrow)) {
        verdict.tolerated.push({ identityKey: key, evidence: `verify-row ${shortTip(tips.row || tips.fence)}` });
        continue;
      }
      if (identity.kind === 'lint' && await lintToleratedOnBase(materializer, planBase, identity, lintCache, repo)) {
        verdict.tolerated.push({ identityKey: key, evidence: 'base-lint' });
        continue;
      }
      verdict.untolerated.push(key);
    }
  } finally {
    materializer.cleanup();
  }
  if (verdict.untolerated.length) verdict.reason = 'not_tolerated';
  return verdict;
}

// the verdict as the durable record wants it -- `{ tolerated, untolerated, reason }`, with
// `reason` already EXACTLY this tool's own outcome code:
//   * `null`             every failing identity was tolerated (`tolerated` names them all);
//   * `inconclusive`     `isInconclusiveOnly`: no FAIL phase, an INCONCLUSIVE run, refused above;
//   * `unattributed`     a FAIL phase that named no identity (nothing to tolerate);
//   * `not_tolerated`    at least one identity has no base-red evidence.
// No new vocabulary: `decide()` already decided in these three codes, and this only re-spells the
// tolerated entries (which carry evidence) as the identity keys the record stores.
function outcomeRecord(verdict) {
  const tolerated = Array.isArray(verdict && verdict.tolerated) ? verdict.tolerated : [];
  return {
    tolerated: tolerated.map((entry) => (entry && entry.identityKey ? String(entry.identityKey) : String(entry))),
    untolerated: Array.isArray(verdict && verdict.untolerated) ? verdict.untolerated.map((key) => String(key)) : [],
    reason: (verdict && verdict.reason) || null,
  };
}

// Advisory, like the gate's own record writer: the file is for a later reader, so a path that
// cannot be written is one diagnostic line and never this tool's exit code, stdout or verdict.
function writeJsonOut(file, verdict) {
  try {
    fs.writeFileSync(file, `${JSON.stringify(outcomeRecord(verdict), null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    process.stderr.write(`${DIAG}json-out: ${(error && error.message) || error}\n`);
  }
}

function report(verdict, identityKeys, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      contract: 1,
      verdict: verdict.reason ? 'FAIL' : 'PASS',
      tolerated: verdict.tolerated,
      untolerated: verdict.untolerated,
      unattributed: verdict.unattributed,
    }, null, 2)}\n`);
    return;
  }
  if (!verdict.reason) {
    for (const entry of verdict.tolerated) {
      process.stdout.write(`${TOLERATED_PREFIX}${visibleKey(entry.identityKey)} (evidence: ${entry.evidence})\n`);
    }
    return;
  }
  if (verdict.reason === 'inconclusive') {
    process.stderr.write(`${DIAG}refused: the gate is INCONCLUSIVE, and tolerance never converts INCONCLUSIVE to PASS\n`);
    return;
  }
  if (verdict.reason === 'unattributed') {
    process.stderr.write(`${DIAG}unattributed: ${verdict.unattributed.join(', ')} (a FAIL phase that named no identity keeps its FAIL)\n`);
    return;
  }
  for (const key of verdict.untolerated) process.stderr.write(`${DIAG}not tolerated: ${visibleKey(key)} (no base-red evidence)\n`);
  void identityKeys;
}

async function main(argv) {
  const logPath = option(argv, '--log');
  const planBase = option(argv, '--plan-base');
  const repo = option(argv, '--repo');
  const landingRootArg = option(argv, '--landing-root');
  const jsonOut = option(argv, '--json-out');
  const asJson = argv.includes('--json');
  if (!logPath || !planBase || !repo) {
    process.stderr.write('usage: node tools/gate-base-red.js --log <gate log> --plan-base <oid> --repo <root> [--landing-root <dir>] [--json] [--json-out <path>]\n');
    return 2;
  }
  if (!flagEnabled()) {
    // the off switch restores today's verdict, byte for byte.
    process.stderr.write(`${DIAG}disabled (CTM_GATE_BASE_RED_TOLERANCE=0)\n`);
    return 1;
  }
  let logText;
  try {
    logText = fs.readFileSync(logPath, 'utf8');
  } catch (error) {
    process.stderr.write(`${DIAG}unreadable gate log: ${logPath}\n`);
    return 1;
  }
  const landingRoot = landingRootArg ? path.resolve(landingRootArg) : landingRootFor(repo);
  try {
    const verdict = await decide({ logText, planBase, repo: path.resolve(repo), landingRoot });
    // persist the decision for the run record BEFORE the verdict is reported, so a refusal
    // (exit 1) records WHY as well as what was tolerated. Advisory: never changes the lines above.
    if (jsonOut) writeJsonOut(jsonOut, verdict);
    report(verdict, [], asJson);
    return verdict.reason ? 1 : 0;
  } catch (error) {
    // A tool that cannot answer must never turn a red gate green: one line, and FAIL stays.
    process.stderr.write(`${DIAG}error: ${(error && error.message) || error}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

module.exports = { decide, outcomeRecord, failPhases, isInconclusiveOnly, isRerunnableLintCommand, lintToleratedOnBase, lintCommandPlan, makeTreeMaterializer, uncoveredFailPhases, visibleKey, TOLERATED_PREFIX, LINT_TIMEOUT_MS };
