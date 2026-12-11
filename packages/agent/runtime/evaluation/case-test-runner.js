'use strict';

/**
 * ONE resolution path for "how do I run this case's tests".
 *
 * Why this exists
 * ---------------
 * There used to be two, with different policies, and they disagreed silently:
 *
 *   - runtime/evaluation/oracle.js runTests() — exec'd the case's testCommand
 *                                      verbatim, NO allowlist. Used at GENERATION
 *                                      time.
 *   - runtime/evaluation/agent-runner.js countTests() — allowlist-gated. Used at
 *                                      SCORING time.
 *
 * The own-history suite generator emitted a composed command
 * (`unset NODE_TEST_CONTEXT; ln -sfn <abs> packages/agent/node_modules; cd memda && node --test <file>`)
 * because the fixture is a whole repo and the tests live in a subdirectory. That
 * command runs fine through oracle.js, so all 30 cases "verified" at generation.
 * It matches NO allowlist pattern, so at scoring time countTests never ran:
 * testsBefore / testsAfter / totalTests came back null on every case and the
 * differential oracle — the entire point of the suite — silently did not exist.
 *
 * The fix is not to loosen the allowlist until the composed string fits. The
 * shell composition carried three separate concerns (env hygiene, node_modules
 * linking, subdirectory) smuggled through a field that is supposed to hold one
 * allowlisted test command. Those concerns are now structured data the RUNNER
 * applies, so `testCommand` stays a plain allowlistable command and both callers
 * resolve it the same way.
 *
 * This module is also the ONE place that resolves a case's `projectFixture`
 * and `testRuntime.dependencySet` into concrete filesystem paths. Committed
 * case JSON never carries a developer
 * machine's absolute paths — it carries logical references
 * ({ kind: 'own-history', id }, dependencySet: 'memda') that this module
 * resolves at RUN time, on whatever machine is running the suite:
 *
 *   - projectFixture root: explicit `fixtureRoot` option > env
 *     MEMDA_BENCH_FIXTURE_ROOT > ~/.memda/bench-fixtures (default).
 *   - dependencySet: resolved from __dirname (the memda package this code
 *     is executing from), never serialized into the case.
 *
 * A case whose fixture or dependency set is unavailable on the running
 * machine gets a TYPED refusal ({ refused: true, reason, detail }) — never a
 * silent "zero tests ran". A v1 case (absolute projectFixture string) always
 * refuses with reason 'legacy_absolute_fixture', so a stale pre-v2 catalog
 * fails loudly instead of reading a path that only ever existed on the
 * generating machine.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { testCommandAllowed } = require('./allowed-test-commands');
const { strFlag } = require('../../lib/env-flags');
const links = require('@memda/shared/platform/links.js');

// This file lives at packages/agent/runtime/evaluation, so the memda package
// root is two levels up (used for dependencySet + repo fixture resolution).
const MEMDA_ROOT = path.join(__dirname, '..', '..');
const REPO_FIXTURES_DIR = path.join(MEMDA_ROOT, 'runtime', 'fixtures');

/**
 * Typed refusal thrown by resolvers in this module when a case cannot be
 * run on the current machine. Callers (agent-runner.js/oracle.js) catch it
 * and surface `.refused`/`.reason`/`.detail` on their result instead of
 * treating it as a generic execution failure.
 */
class CaseRefusalError extends Error {
  constructor(reason, detail) {
    super(detail || reason);
    this.name = 'CaseRefusalError';
    this.refused = true;
    this.reason = reason;
    this.detail = detail || reason;
  }
}

/**
 * Fixture-root resolution order: (1) explicit `fixtureRoot` option,
 * (2) env MEMDA_BENCH_FIXTURE_ROOT, (3) default ~/.memda/bench-fixtures.
 */
function resolveFixtureRoot(opts = {}) {
  if (opts.fixtureRoot) return opts.fixtureRoot;
  const configured = strFlag('MEMDA_BENCH_FIXTURE_ROOT', '');
  if (configured) return configured;
  return path.join(os.homedir(), '.memda', 'bench-fixtures');
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`));
}

/**
 * Resolve a `testRuntime.dependencySet` name into a node_modules path on the
 * RUNNING repository — never serialized, always derived from __dirname.
 * Returns { refused: false, nodeModulesPath } or a typed refusal.
 */
function resolveDependencySet(name) {
  if (!name) return { refused: false, nodeModulesPath: null };
  if (name === 'memda') {
    const p = path.join(MEMDA_ROOT, 'node_modules');
    if (!fs.existsSync(p)) {
      return {
        refused: true,
        reason: 'dependency_set_unavailable',
        detail: `dependency set "memda" node_modules not found at ${p} (run npm install in packages/agent/ on this machine)`,
      };
    }
    return { refused: false, nodeModulesPath: p };
  }
  return { refused: true, reason: 'dependency_set_unavailable', detail: `unknown dependencySet "${name}"` };
}

/**
 * Resolve a case's `projectFixture` reference into a concrete directory.
 * Accepts three shapes:
 *   - v2 object { kind, id } — resolved under
 *     resolveFixtureRoot(opts)/<kind>/<id>.
 *   - v1 legacy: an ABSOLUTE string — refused (legacy_absolute_fixture),
 *     never resolved, so a stale pre-v2 catalog fails loudly.
 *   - a plain RELATIVE string — an existing repo-committed fixture under
 *     runtime/fixtures/<name> (the public fixture root moved with this
 *     module; unrelated to own-history, unchanged behavior for
 *     coding-agent.json and friends). It must resolve STRICTLY inside its
 *     declared root (opts.fixturesDir > runtime/fixtures): a `../` traversal,
 *     a name that resolves to the root itself and a symlink that leaves the
 *     root are refused (`fixture_escape`); a name that is a symlink ALIAS of
 *     the root itself (canonical equality) is refused as `fixture_root_alias`,
 *     as is an empty root
 *     (`fixture_root_invalid`). Legitimate v2 user fixtures are untouched -
 *     this rule is about the string form only, never about the 17 public ids.
 *
 * Never throws — returns { refused: true, reason, detail } instead.
 */
function resolveProjectFixture(projectFixture, opts = {}) {
  if (typeof projectFixture === 'string') {
    if (path.isAbsolute(projectFixture)) {
      return {
        refused: true,
        reason: 'legacy_absolute_fixture',
        detail: `projectFixture is an absolute path string (v1 schema, machine-specific): ${projectFixture}`,
      };
    }
    // A relative string is a NAME inside a declared fixture root. The name is
    // committed benchmark data, so it is untrusted input: it may not climb out
    // of its root (`../`), it may not BE the root (an empty name resolves to
    // the root directory itself, which is not a fixture), and the directory it
    // names may not be a symlink that resolves outside the root. An empty or
    // absent root is refused for the same reason - there is nothing to contain
    // the name in. All refusals stay typed returns; this function never throws.
    // An omitted root keeps the default; an EXPLICITLY empty one is a caller bug, never a silent
    // fallback to the whole default tree.
    const hasDeclaredRoot = opts.fixturesDir !== undefined && opts.fixturesDir !== null;
    const declaredRoot = hasDeclaredRoot ? opts.fixturesDir : REPO_FIXTURES_DIR;
    if (typeof declaredRoot !== 'string' || declaredRoot.trim() === '') {
      return {
        refused: true,
        reason: 'fixture_root_invalid',
        detail: `fixture root is empty or not a path: ${JSON.stringify(opts.fixturesDir)}`,
      };
    }
    const root = path.resolve(declaredRoot);
    const dir = path.resolve(root, projectFixture);
    if (dir === root || !isContained(root, dir)) {
      return {
        refused: true,
        reason: 'fixture_escape',
        detail: `projectFixture "${projectFixture}" resolves outside its fixture root ${root}`,
      };
    }
    if (!fs.existsSync(dir)) {
      return { refused: true, reason: 'fixture_unavailable', detail: `fixture directory not found: ${dir}` };
    }
    // realpath containment. The declared root may itself be reached through
    // symlinks (a temp root on macOS is /var -> /private/var), so the
    // comparison is canonical-to-canonical and a resolution is refused when it
    // does not name a DISTINCT directory inside the root:
    //   - a child symlink that aliases the root itself (realDir === realRoot
    //     while the lexical name is not the root) would silently score the
    //     root's own contents as "the fixture", so canonical equality refuses;
    //   - a child symlink that leaves the root is an escape.
    // An omitted/foreign root is unaffected, and v2 object fixtures keep their
    // own `fixtureRoot` precedence below.
    let realRoot;
    let realDir;
    try {
      realRoot = fs.realpathSync(root);
      realDir = fs.realpathSync(dir);
    } catch {
      return { refused: true, reason: 'fixture_unavailable', detail: `fixture directory not readable: ${dir}` };
    }
    if (realDir === realRoot) {
      return {
        refused: true,
        reason: 'fixture_root_alias',
        detail: `projectFixture "${projectFixture}" is a symlink alias of its own fixture root ${root}, not a distinct fixture directory`,
      };
    }
    if (!isContained(realRoot, realDir)) {
      return {
        refused: true,
        reason: 'fixture_escape',
        detail: `projectFixture "${projectFixture}" resolves through a symlink outside its fixture root ${root}`,
      };
    }
    return { refused: false, dir };
  }
  if (projectFixture && typeof projectFixture === 'object') {
    const { kind, id } = projectFixture;
    if (!kind || !id) {
      return {
        refused: true,
        reason: 'fixture_unavailable',
        detail: `projectFixture object missing kind/id: ${JSON.stringify(projectFixture)}`,
      };
    }
    const root = resolveFixtureRoot(opts);
    const dir = path.join(root, kind, id);
    if (!fs.existsSync(dir)) {
      return {
        refused: true,
        reason: 'fixture_unavailable',
        detail: `fixture directory not found: ${dir} (set MEMDA_BENCH_FIXTURE_ROOT or pass fixtureRoot to point at your fixture store)`,
      };
    }
    return { refused: false, dir };
  }
  return { refused: true, reason: 'fixture_unavailable', detail: 'case is missing projectFixture' };
}

/**
 * Validate a case-supplied relative subdirectory. Benchmark JSON is generated
 * from git history, so treat its paths as untrusted: a `testCwd` that escapes
 * the sandbox would let a case run its tests against the real checkout.
 */
function resolveTestCwd(sandboxDir, testCwd) {
  if (!testCwd) return { ok: true, cwd: sandboxDir };
  const raw = String(testCwd);
  if (path.isAbsolute(raw)) return { ok: false, reason: `testCwd must be relative, got "${raw}"` };
  const resolved = path.resolve(sandboxDir, raw);
  const root = path.resolve(sandboxDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return { ok: false, reason: `testCwd "${raw}" escapes the sandbox` };
  }
  if (!fs.existsSync(resolved)) return { ok: false, reason: `testCwd "${raw}" does not exist in the sandbox` };
  return { ok: true, cwd: resolved };
}

/**
 * Link a real node_modules into the test cwd. The fixture never stores one (a
 * directory symlink would break oracle.js's plain fs copy), so a case whose
 * tests need dependencies asks for it here instead of smuggling an `ln -sfn`
 * into its test command.
 */
function linkNodeModules(cwd, nodeModulesPath, sandboxDir, { platform = process.platform, fs: fsOps = fs } = {}) {
  if (!nodeModulesPath) return { ok: false, reason: 'linkNodeModules requested with no nodeModulesPath' };
  if (!fsOps.existsSync(nodeModulesPath)) {
    return { ok: false, reason: `nodeModulesPath "${nodeModulesPath}" does not exist` };
  }
  const target = path.join(cwd, 'node_modules');
  try {
    // Removal goes through the seam -- rmdir on win32 (a junction is dropped without walking
    // into it), unlink on POSIX. A real directory is still removed recursively, as before.
    const existing = fsOps.lstatSync(target, { throwIfNoEntry: false });
    if (existing && existing.isSymbolicLink()) links.unlinkDir(target, { platform, fs: fsOps });
    else if (fsOps.existsSync(target)) fsOps.rmSync(target, { recursive: true, force: true });
  } catch {
    /* expected: nothing to remove */
  }
  try {
    links.linkDir(nodeModulesPath, target, { platform, fs: fsOps });
  } catch (err) {
    return { ok: false, reason: `could not link node_modules: ${err.message}` };
  }
  excludeFromGit(sandboxDir || cwd, path.relative(sandboxDir || cwd, target));
  return { ok: true };
}

/**
 * Hide a runner-created path from the sandbox's git status.
 *
 * The fixture repo's .gitignore has `node_modules/` — with a trailing slash,
 * which matches a DIRECTORY. Our node_modules is a symlink, which git sees as a
 * file, so the rule misses it and `git ls-files --others --exclude-standard`
 * reported `packages/agent/node_modules` as agent-changed. That put a runner artifact
 * into actualFileChanges, the exported diff, and the verdict inputs — the
 * harness attributing its own scaffolding to the agent.
 */
function excludeFromGit(repoDir, relPath) {
  if (!relPath) return;
  const excludeFile = path.join(repoDir, '.git', 'info', 'exclude');
  try {
    if (!fs.existsSync(path.dirname(excludeFile))) return;
    const entry = `/${relPath.split(path.sep).join('/')}`;
    const current = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    if (current.split(/\r?\n/).includes(entry)) return;
    fs.appendFileSync(excludeFile, `${current.endsWith('\n') || !current ? '' : '\n'}${entry}\n`);
  } catch {
    /* expected: a sandbox without .git — nothing to exclude from */
  }
}

/**
 * Resolve a case's test execution into { cwd, command } ready for `sh -c`,
 * or an explicit refusal. NEVER returns a silent no-op: a caller that skips
 * testing must be able to say why, so a run can't report "no tests" when it
 * means "I refused to run them".
 *
 * `testRuntime` carries the structured, machine-independent fields a case
 * may declare: `cwd` (relative subdirectory), `linkNodeModules`
 * (boolean), `dependencySet` (a name resolveDependencySet() maps to a
 * node_modules path on the RUNNING repo — never a serialized absolute
 * path). Legacy callers passing `expectations` with `testCwd` /
 * `linkNodeModules` / `nodeModulesPath` directly are no longer supported —
 * every producer in this codebase (own-history-suite.js, oracle.js,
 * agent-runner.js) emits `testRuntime` now.
 *
 * @returns {{runnable: boolean, cwd?: string, command?: string, reason?: string, refusalReason?: string}}
 */
function resolveTestRun({ sandboxDir, testCommand, testRuntime = {} }) {
  if (!testCommand) return { runnable: false, reason: 'no testCommand' };
  if (!testCommandAllowed(testCommand)) {
    return { runnable: false, reason: `testCommand not in allowlist: ${testCommand}` };
  }
  const cwdResult = resolveTestCwd(sandboxDir, testRuntime.cwd);
  if (!cwdResult.ok) return { runnable: false, reason: cwdResult.reason };

  if (testRuntime.linkNodeModules) {
    const dep = resolveDependencySet(testRuntime.dependencySet);
    if (dep.refused) return { runnable: false, reason: dep.detail, refusalReason: dep.reason };
    const linked = linkNodeModules(cwdResult.cwd, dep.nodeModulesPath, sandboxDir);
    if (!linked.ok) return { runnable: false, reason: linked.reason };
  }

  // NODE_TEST_CONTEXT is inherited by every child of a node:test worker. An
  // inherited copy makes a nested `node --test` report over a nonexistent
  // parent IPC channel instead of printing spec text, so the parser sees empty
  // output and reports 0 tests ran. Applied by the runner, never by the case.
  return { runnable: true, cwd: cwdResult.cwd, command: `unset NODE_TEST_CONTEXT; ${testCommand}` };
}

module.exports = {
  resolveTestRun,
  resolveTestCwd,
  linkNodeModules,
  excludeFromGit,
  CaseRefusalError,
  resolveFixtureRoot,
  resolveDependencySet,
  resolveProjectFixture,
  MEMDA_ROOT,
  REPO_FIXTURES_DIR,
};
