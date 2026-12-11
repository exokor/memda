'use strict';

// The per-file cache descriptor and the cache-authority helpers it needs,
// extracted verbatim out of tools/test-runner-adapter.js (a frozen file that may
// only shrink) into its own module. Behaviour is unchanged -- the adapter
// imports these helpers back.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { tierForFile } = require('./lib-test-env');
const { gitLayout } = require('./test-broker-context');
const digestLib = require('./test-input-digest');
const resultCacheLib = require('./test-result-cache');
const CORE_INPUTS = Object.freeze({ adapterSha: 'tools/test-runner-adapter.js', launcherSha: 'tools/test-process-launcher.js', envLibSha: 'tools/lib-test-env.js' });
// Pure annotation fixtures may supply an identity. The production runner
// always uses this once-captured identity of its actually loaded tooling.
const ACTUAL_TOOLCHAIN_IDENTITY = (() => {
  try {
    const root = fs.realpathSync(path.join(__dirname, '..'));
    const layout = gitLayout(__dirname);
    if (!layout.gitDir || layout.worktree !== root) return { root: null, shas: {} };
    const files = { adapterSha: path.join(__dirname, 'test-runner-adapter.js'), launcherSha: require.resolve('./test-process-launcher'), envLibSha: require.resolve('./lib-test-env') };
    const shas = {};
    for (const [key, file] of Object.entries(files)) {
      if (fs.realpathSync(file) !== fs.realpathSync(path.join(root, CORE_INPUTS[key]))) return { root: null, shas: {} };
      const bytes = fs.readFileSync(file);
      shas[key] = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    }
    return { root, shas };
  } catch { /* expected: unknown tooling ownership refuses caching, not execution */ return { root: null, shas: {} }; }
})();

function unknownCacheInputs(manifest) {
  return manifest.some(([kind, key, sha]) => ((kind === 'file' || kind === 'closure' || kind === 'source-read' || kind === 'contract-input' || kind === 'declaration')
    || (kind === 'toolchain' && Object.hasOwn(CORE_INPUTS, key))) && !sha);
}

function cacheSourceKnown(file, { graph, blobShaOf, repoRoot, toolchainIdentity = ACTUAL_TOOLCHAIN_IDENTITY }) {
  let root;
  try { root = fs.realpathSync(repoRoot); }
  catch { /* expected: a missing fixture/source root has no cache authority */ return false; }
  if (toolchainIdentity?.root !== root || graph.cacheSource?.root !== root || !(graph.cacheSource?.records instanceof Map)) return false;
  if (Object.entries(CORE_INPUTS).some(([key, file]) => !toolchainIdentity.shas?.[key] || blobShaOf.get(file) !== toolchainIdentity.shas[key])) return false;
  return closureSourceKnown(file, graph, blobShaOf);
}

function closureSourceKnown(file, graph, blobShaOf) {
  const selected = graph.cacheSource.records.get(file);
  if (!selected || selected.scanError || !selected.blobSha || selected.blobSha !== blobShaOf.get(file)) return false;
  for (const member of digestLib.closureFor(graph, file)) {
    if (path.extname(member) === '.json') continue; // native require/import JSON is terminal data, still bound by its manifest blob
    const record = graph.cacheSource.records.get(member);
    if (!record || record.scanError || !record.blobSha || record.blobSha !== blobShaOf.get(member)) return false;
  }
  return true;
}

function undeclaredClosureReads(file, graph, repoRoot) {
  const reads = [];
  for (const member of digestLib.closureFor(graph, file)) {
    const sites = graph.undeclaredSourceReads?.get(member) || [];
    if (!sites.length || digestLib.parseDeclaredInputs(path.resolve(repoRoot, member)).length) continue;
    for (const site of sites) reads.push({ file: member, ...site });
  }
  return reads;
}

function slash(value) {
  return String(value).split(path.sep).join('/');
}

function projectFile(projectRoot, file) {
  if (!projectRoot || !path.isAbsolute(file)) return slash(file);
  return slash(path.relative(projectRoot, file));
}

// Extracted out of
// runProjectTestFiles so it can be tested in isolation against a real git
// fixture, not just the live monorepo tree. Annotates every non-bundle
// `fileSpec` in place with `.cache`: `{ eligible: false, reason }` or
// `{ eligible: true, digest }`. Bundle members are left untouched (out of
// this module's scope -- see report; they always run for real).
//
// Fail closed on an unknown blob sha: digestForTest's own manifest is
// the ground truth for "do we actually know every byte this test's outcome
// depends on" -- a `['file'|'closure'|'source-read', path, sha]` row with an EMPTY sha
// means blobShaOf had no entry for that path (an out-of-repo file, a
// gitignored/unreadable dependency, ...), which makes the digest blind to
// that path's content. A cache keyed on a content-blind digest is exactly the
// "a hit that never notices an edit" failure the cache must forbid, so such a fileSpec
// is marked ineligible (`reason: 'unknown-blob'`), never cached, never
// widened.
// Evidence lines share printResult's channel choice: memda writes stderr, ctm stdout.
function cacheEvidenceWrite(line, project) {
  (project === 'memda' ? process.stderr : process.stdout).write(line);
}

// ONE file's cache descriptor -- `{ eligible: true, digest }` or `{ eligible: false, reason[, sites] }`.
// The single implementation both a
// plain fileSpec and every member of a bundle entry go through, so a member is looked up under exactly the
// digest the same file gets when it runs alone.
function cacheDescriptorFor(file, resources, {
  projectRoot,
  repoRoot,
  project,
  graph,
  blobShaOf,
  quarantinedFiles,
  flakyFile,
  tierForFile: tierForFileFn = tierForFile,
  fileTimeoutFn,
  toolchainIdentity = ACTUAL_TOOLCHAIN_IDENTITY,
  // Optional NODE_OPTIONS override forwarded to digestForTest. Only the platform ledger passes it
  // (with the shield/guard preloads normalized away); every other caller omits it, so their
  // result-cache digests keep the raw ambient process env value and do not change.
  nodeOptions,
}) {
  // `rel` (project-relative, e.g.
  // `tests/x.test.js`) is correct for tierForFile (tools/lib-test-env.js's
  // tierForFile normalizes against projectRoot, matching every other call
  // site in this file -- see deriveFileSpec's own `rel` above and
  // printResult's `tierForFile(testRow.file)`, where testRow.file is
  // relativeFile(rootDir=projectRoot, ...)), for quarantinedFiles (its
  // entries are keyed by the SAME project-relative `file` the ctm/memda
  // quarantine fixtures write -- see e.g.
  // packages/ctm/tests-integration/run-test-suite-args.test.js's
  // `fileKey = path.relative(ROOT, failing)`), and for the flaky ledger
  // (flakyEvents below are pushed with `file: testRow.file`, itself
  // project-relative). But graph.edges/graph.dynamicCounts and
  // blobShaMap(repoRoot) are REPO-relative (`packages/ctm/tests/
  // x.test.js`) -- using project-relative `rel` against them made
  // graph.dynamicCounts.has(rel) always false and blobShaOf.get(rel)
  // always '', so the digest silently ignored the test file's own content
  // and its whole closure. `repoRel` is the repo-relative form used for
  // every graph/blob-sha-keyed lookup below.
  const rel = projectFile(projectRoot, file);
  const repoRel = slash(path.relative(repoRoot, path.resolve(projectRoot, file)));
  const tier = tierForFileFn(rel);
  const resolvedTimeoutMs = fileTimeoutFn(rel);
  const eligibility = resultCacheLib.eligibilityDecision(rel, {
    tier,
    resourceClass: resources,
    quarantine: quarantinedFiles.has(rel),
    ledgerPath: flakyFile,
    project,
    undeclaredDynamic: graph.dynamicCounts.has(repoRel),
  });
  if (!eligibility.eligible) return eligibility;
  if (!cacheSourceKnown(repoRel, { graph, blobShaOf, repoRoot, toolchainIdentity })) {
    cacheEvidenceWrite(`[${project === 'ctm' ? 'test-suite' : 'run-hermetic'}] uncached: unknown source authority ${repoRel}\n`, project);
    return { eligible: false, reason: 'unknown-blob' };
  }
  // An unresolvable read of product source (server.js, lib/, public/, ...)
  // makes the digest blind to that file. Refuse to cache unless the test
  // declares its inputs with a `// @test-inputs:` header. Same consequence
  // as undeclaredDynamic: ineligible, and red attribution skips the row.
  // Every member of the executed closure counts: a member's unresolvable
  // reads are covered only by a header on THAT member.
  const undeclaredReads = undeclaredClosureReads(repoRel, graph, repoRoot);
  if (undeclaredReads.length) {
    for (const site of undeclaredReads) {
      cacheEvidenceWrite(`[${project === 'ctm' ? 'test-suite' : 'run-hermetic'}] uncached: undeclared source read ${site.file}:${site.line} (declare with // @test-inputs:)\n`, project);
    }
    return { eligible: false, reason: 'undeclared-source-read', sites: undeclaredReads };
  }
  let digestResult;
  try {
    digestResult = digestLib.digestForTest(repoRel, {
      graph,
      rootDir: repoRoot,
      tier,
      fileTimeoutMs: resolvedTimeoutMs,
      resourceClass: resources,
      component: project,
      blobShaOf,
      ...(nodeOptions !== undefined ? { nodeOptions } : {}),
    });
  } catch (error) {
    if (error && error.code === 'DECLARED_INPUT_NOT_FOUND') {
      cacheEvidenceWrite(`[${project === 'ctm' ? 'test-suite' : 'run-hermetic'}] uncached: declared input not found ${repoRel}: ${error.glob}\n`, project);
      return { eligible: false, reason: 'declared-input-missing' };
    }
    throw error;
  }
  const { digest, manifest } = digestResult;
  const hasUnknownBlob = unknownCacheInputs(manifest);
  if (hasUnknownBlob) return { eligible: false, reason: 'unknown-blob' };
  return { eligible: true, digest };
}

module.exports = {
  CORE_INPUTS,
  ACTUAL_TOOLCHAIN_IDENTITY,
  unknownCacheInputs,
  cacheSourceKnown,
  closureSourceKnown,
  undeclaredClosureReads,
  slash,
  projectFile,
  cacheEvidenceWrite,
  cacheDescriptorFor,
};
