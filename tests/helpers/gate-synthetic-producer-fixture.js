'use strict';

// Synthetic producer evidence for copied-gate routing/summary fixtures only.
// Never use this helper as proof that a Node test body executed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  startGateInvocation,
  completeGateInvocation,
  completeEmptyGateInvocation,
} = require('../../tools/test-gate-coverage');
const { createTestResult, writeTestResultAtomic } = require('../../tools/test-result-schema');
const { VERDICTS } = require('../../tools/task-verdict');
const { inventory, projectFor } = require('../../tools/test-plan');

// Files a copied-gate fixture copies beside its gate so the synthetic producer
// and the plan consumer run against the real modules.
const SYNTHETIC_SUPPORT_FILES = Object.freeze([
  'tools/test-gate-coverage.js',
  'tools/test-plan-consumer.js',
  'tools/lib-repo-layout.js',
  'tools/test-result-schema.js',
  'tools/task-verdict.js',
 // tools/test-plan.js requires it first: a fixture gate without it cannot plan.
  'tools/lib-plan-ownership.js',
]);
const DIAGNOSTIC = '[gate-synthetic-producer-fixture] evidence publication failed\n';
// The repo's own bin directory NAME -- 'bin' in the tools checkout, 'tools' in the OSS export -- for
// callers whose fixtures model the repository. This module is COPIED into those fixture trees, which
// carry neither packages/shared/ nor a marker manifest, so the resolver is consulted only where it can answer;
// a copy's fallback is never read (only the copied module's CLI entry runs there).
const REPO_BIN_DIR = (() => {
  try { return require('../../packages/shared/repo-root').binDirName(__dirname); } catch { return 'bin'; /* expected: a fixture copy has no packages/shared/ or repo marker */ }
})();
const ARTIFACT_DIGEST = crypto.createHash('sha256').update('synthetic-routing-fixture').digest('hex');
const NODE_PROJECTS = new Set(['root', 'shared-storage', 'create-memda', 'ctm', 'memda']);
const PHASE_PROJECT = Object.freeze({
  'root-selected': 'root',
  'shared-storage-selected': 'shared-storage',
  'create-memda-selected': 'create-memda',
  'ctm-selected': 'ctm',
  'memda-selected': 'memda',
  'root-full': 'root',
});
const NODE_PHASES = Object.freeze([
  'release-contracts', 'test-substrate', 'create-memda-unit', 'shared',
  'ctm-unit', 'memda-unit', 'ctm-changed', 'memda-changed',
  'ctm-full', 'memda-full', ...Object.keys(PHASE_PROJECT),
]);

function fail() {
  throw new Error('invalid synthetic fixture evidence');
}

function isCanonicalRepoFile(file) {
  if (typeof file !== 'string' || !file || file.includes('\\') || file.includes('\0')
      || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) return false;
  return file.split('/').every((part) => part && part !== '.' && part !== '..');
}

// The private scope directory belongs to the tree's REAL git metadata directory. An ordinary repo has a
// `.git` DIRECTORY; a linked worktree (`git worktree add`, e.g. a landing train or a --root tree) has a
// `.git` FILE naming its own private gitdir, and that is where a gate running in THAT tree resolves its
// synthetic evidence. Hardcoding `<repoRoot>/.git` bound scope identity to the SOURCE fixture instead of
// the tree under test, which failed evidence publication for a linked root.
function gitMetadataDir(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  if (fs.lstatSync(dotGit).isDirectory()) return dotGit;
  const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
  if (!match) fail();
  return path.resolve(repoRoot, match[1].trim());
}

function writeSyntheticScopes(repoRoot) {
  const canonicalRepo = fs.realpathSync(repoRoot);
  if (canonicalRepo !== repoRoot) fail();
  const scopeRoot = path.join(gitMetadataDir(canonicalRepo), 'gate-synthetic-scopes');
  fs.mkdirSync(scopeRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(scopeRoot, 0o700);
  const inventoryFiles = inventory(canonicalRepo)
    .filter((file) => NODE_PROJECTS.has(projectFor(file)))
    .sort();
  const scopePaths = {};
  for (const phase of NODE_PHASES) {
    const owner = PHASE_PROJECT[phase];
    const files = owner ? inventoryFiles.filter((file) => projectFor(file) === owner) : [];
    const scopePath = path.join(scopeRoot, `${phase}.json`);
    try {
      const prior = fs.lstatSync(scopePath);
      if (prior.isSymbolicLink() || !prior.isFile()) fail();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    fs.writeFileSync(scopePath, `${JSON.stringify({ kind: 'synthetic-routing-only', files })}\n`, { mode: 0o600 });
    fs.chmodSync(scopePath, 0o600);
    scopePaths[phase] = scopePath;
  }
  const mapPath = path.join(scopeRoot, 'phase-map.json');
  try {
    const prior = fs.lstatSync(mapPath);
    if (prior.isSymbolicLink() || !prior.isFile()) fail();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  fs.writeFileSync(mapPath, `${JSON.stringify(scopePaths)}\n`, { mode: 0o600 });
  fs.chmodSync(mapPath, 0o600);
  return { scopePaths, mapPath };
}

function isNodePhase(phase) {
  return NODE_PHASES.includes(phase);
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function syntheticOverridePrefix({ repoRoot, phase, scopeFilePath } = {}) {
  if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)
      || !isNodePhase(phase) || typeof scopeFilePath !== 'string' || !path.isAbsolute(scopeFilePath)) fail();
  const helperPath = path.join(repoRoot, 'tests', 'helpers', 'gate-synthetic-producer-fixture.js');
  return [
    'SYNTH_GATE_INVOCATION_DIR="$1"',
    'SYNTH_GATE_PLAN_PATH="${2:-}"',
    '_synthetic_gate_publish() {',
    '  local _synthetic_native_rc=$?',
    '  trap - EXIT',
    '  local _synthetic_publish_rc=0',
    `  node ${shQuote(helperPath)} "$SYNTH_GATE_INVOCATION_DIR" ${shQuote(repoRoot)} ${shQuote(scopeFilePath)} "$_synthetic_native_rc" "$SYNTH_GATE_PLAN_PATH" >/dev/null || _synthetic_publish_rc=$?`,
    '  if [ "$_synthetic_native_rc" -ne 0 ]; then exit "$_synthetic_native_rc"; fi',
    '  if [ "$_synthetic_publish_rc" -ne 0 ]; then exit 3; fi',
    '  exit 0',
    '}',
    "trap '_synthetic_gate_publish' EXIT",
  ].join('\n') + '\n';
}

function readScope(repoRoot, scopeFilePath) {
  if (typeof scopeFilePath !== 'string' || !path.isAbsolute(scopeFilePath)) fail();
 // Same resolver as writeSyntheticScopes: a linked worktree keeps its scopes in its own private
 // gitdir (a `.git` FILE), so reader and writer must agree on where that directory is.
  const scopeRoot = path.join(gitMetadataDir(repoRoot), 'gate-synthetic-scopes');
  const realScopeRoot = fs.realpathSync(scopeRoot);
  if ((fs.statSync(realScopeRoot).mode & 0o777) !== 0o700) fail();
  const resolved = path.resolve(scopeFilePath);
  if (path.dirname(resolved) !== realScopeRoot) fail();
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o777) !== 0o600) fail();
  const scope = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)
      || scope.kind !== 'synthetic-routing-only' || !Array.isArray(scope.files)) fail();
  const seen = new Set();
  for (const file of scope.files) {
    if (!isCanonicalRepoFile(file) || !file.endsWith('.test.js') || seen.has(file)) fail();
    const owner = projectFor(file);
    if (!NODE_PROJECTS.has(owner)) fail();
    const absolute = path.join(repoRoot, ...file.split('/'));
    const fileStat = fs.lstatSync(absolute);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) fail();
    const canonical = fs.realpathSync(absolute);
    const relative = path.relative(repoRoot, canonical);
    if (canonical !== absolute || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail();
    seen.add(file);
  }
  if ([...scope.files].sort().some((file, index) => file !== scope.files[index])) fail();
  return scope;
}

function readPreparedTree(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail();
 // The request is consulted only for its tree identity; start/complete below
 // revalidate the prepared directory, request UUID, owner, and all bindings.
  const request = JSON.parse(fs.readFileSync(path.join(directory, 'request.json'), 'utf8'));
  if (typeof request?.tree !== 'string' || !/^[a-f0-9]{40}$/.test(request.tree)) fail();
  return request.tree;
}

function verdictForNativeExit(nativeExit) {
  const verdict = nativeExit === 0 ? 'PASS' : nativeExit === 3 ? 'INCONCLUSIVE' : 'FAIL';
  if (!VERDICTS.includes(verdict)) fail();
  return verdict;
}

function publishSyntheticInvocation({ directory, repoRoot, scopeFilePath, nativeExit, planPath } = {}) {
  if (!Number.isInteger(nativeExit) || nativeExit < 0 || nativeExit > 255
      || typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)
      || !(planPath === null || (typeof planPath === 'string' && planPath.length > 0))) fail();
  const canonicalRepo = fs.realpathSync(repoRoot);
  if (canonicalRepo !== repoRoot) fail();
  const scope = readScope(canonicalRepo, scopeFilePath);
  const tree = readPreparedTree(directory);

  if (scope.files.length === 0) {
    completeEmptyGateInvocation(directory, {
      repoRoot: canonicalRepo,
      projectRoot: canonicalRepo,
      tree,
      planPath,
      files: [],
    });
    return 0;
  }

  const handle = startGateInvocation(directory, {
    repoRoot: canonicalRepo,
    projectRoot: canonicalRepo,
    tree,
    planPath,
    files: scope.files,
  });
  const verdict = verdictForNativeExit(nativeExit);
  const timestamp = new Date().toISOString();
  const result = createTestResult({
    tree,
    artifactDigest: ARTIFACT_DIGEST,
    lane: 'SYNTHETIC-routing-fixture',
    phases: [],
    tests: scope.files.map((file) => ({
      file,
      verdict,
      attempts: [{ attempt: 1, verdict, exitCode: nativeExit }],
    })),
    skips: [],
    flaky: [],
    quarantined: [],
    resources: { leases: [] },
    startedAt: timestamp,
    finishedAt: timestamp,
    verdict,
    planPath,
    cachedCount: 0,
  });
  const receiptPath = path.join(directory, 'synthetic-result.json');
  for (const target of [receiptPath, `${receiptPath}.${process.pid}.tmp`]) {
    try {
      fs.lstatSync(target);
      fail();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  writeTestResultAtomic(result, receiptPath);
  completeGateInvocation(handle, { receiptPath });
  return 0;
}

function main(argv) {
  if (!Array.isArray(argv) || argv.length !== 5) {
    process.stderr.write(DIAGNOSTIC);
    return 3;
  }
  const [directory, repoRoot, scopeFilePath, nativeExitText, planText] = argv;
  if (!/^\d+$/.test(nativeExitText)) {
    process.stderr.write(DIAGNOSTIC);
    return 3;
  }
  const nativeExit = Number(nativeExitText);
  try {
    publishSyntheticInvocation({
      directory,
      repoRoot,
      scopeFilePath,
      nativeExit,
      planPath: planText === '' ? null : planText,
    });
    return 0;
  } catch {
    process.stderr.write(DIAGNOSTIC);
    return 3;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  SYNTHETIC_SUPPORT_FILES,
  REPO_BIN_DIR,
  publishSyntheticInvocation,
  writeSyntheticScopes,
  isNodePhase,
  syntheticOverridePrefix,
  main,
};
