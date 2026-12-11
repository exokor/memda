#!/usr/bin/env node
'use strict';

// The doc corpus states its own truth.
//
// Every docs/*.html carries one machine-readable status line (a
// `<meta name="ctm-doc-status" ...>` tag in <head> -- see AGENTS.md "Doc status
// format" for the schema). Two independent checks live in this one script:
//
//   1. Corpus scan (default mode): every docs/*.html under the configured
//      --docs-dir roots must have a parseable status meta tag with a `content`
//      value in the allowed enum. Any `data-implementing-commits`/`data-base-commit`
//      citation is verified with tools/doc-commit-provenance.js, which accepts a
//      reference only when its unique full object ID is reachable from HEAD or its
//      exact commit payload is archived in docs/commit-provenance.json.
//      Local objects outside HEAD are not enough -- a branch-only clone must reach the
//      same verdict. --no-verify-commits keeps the fixture-only bypass (and cannot be
//      combined with archive generation). "0 docs without a parseable status".
//
//   2. Commit-message mode (--check-commit-message <file>): a commit that CITES a
//      docs/<name>.html path in its message must also touch that doc's status line
//      (or the project's generated docs/INDEX.html) in the same commit -- otherwise
//      the doc corpus silently drifts from the tree again (the "citing without
//      re-marking" failure this rule exists to prevent).
//
// CLI:
//   node tools/doc-status-lint.js [--docs-dir <dir>]... [--no-verify-commits] [--archive-commits]
//   node tools/doc-status-lint.js --check-commit-message <file> --staged-files <file> [--repo-root <dir>]
//
// --archive-commits is the ONLY writing mode: it captures the exact payloads of the
// cited commits that are not reachable from HEAD into docs/commit-provenance.json
// It never runs as part of a normal gate, never fetches, and refuses
// missing/ambiguous/invalid inputs before publishing anything.
//
// --staged-files points at a newline-separated list of paths (relative to
// --repo-root, default cwd) that are part of the commit being checked -- callers
// not in a git hook context (tests, `git log -1` previews) pass this explicitly;
// the pre-commit gate passes `git diff --cached --name-only` piped to a tmp file.

const fs = require('node:fs');
const path = require('node:path');
const { captureCommitArchive, commitReferencesExist, readCommitArchive, resolveCommitReferences } = require('./doc-commit-provenance');
// The two project directories come from the layout table (./lib-repo-layout.js): the oss export
// carries them at `packages/ctm` and `packages/agent`, so a bare directory name is true in one tree
// only.
const { projectDirs } = require('./lib-repo-layout.js');

const ALLOWED_STATUS = new Set(['PROPOSED', 'IMPLEMENTED', 'PARTIAL', 'SUPERSEDED', 'STALE', 'UNTRIAGED']);
const NEEDS_SUPERSEDED_BY = new Set(['SUPERSEDED', 'STALE']);

function options(args) {
  const out = { docsDirs: [], verifyCommits: true, archiveCommits: false, checkCommitMessage: null, stagedFiles: null, repoRoot: process.cwd() };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--docs-dir') { out.docsDirs.push(args[index += 1]); }
    else if (arg === '--no-verify-commits') { out.verifyCommits = false; }
    else if (arg === '--archive-commits') { out.archiveCommits = true; }
    else if (arg === '--check-commit-message') { out.checkCommitMessage = args[index += 1]; }
    else if (arg === '--staged-files') { out.stagedFiles = args[index += 1]; }
    else if (arg === '--repo-root') { out.repoRoot = args[index += 1]; }
    else { throw new Error(`doc-status-lint: unknown argument ${arg}`); }
  }
  if (out.archiveCommits && !out.verifyCommits) {
    throw new Error('doc-status-lint: --archive-commits cannot be combined with --no-verify-commits (archive generation must verify its inputs)');
  }
  return out;
}

function listHtmlDocs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.html') && name !== 'INDEX.html')
    .map((name) => path.join(dir, name))
    .sort();
}

// Extracts the ctm-doc-status meta tag's attributes from raw HTML. Deliberately a
// small linear regex scan (no DOM parser dependency), mirroring the other lints'
// ReDoS-guarded conventions -- attribute values are `"[^"]*"` (no nested quantifiers).
function parseStatusMeta(html) {
  const tagMatch = html.match(/<meta\s+name=["']ctm-doc-status["'][^>]*>/i);
  if (!tagMatch) return null;
  const tag = tagMatch[0];
  const attrs = {};
  const attrRegex = /([a-zA-Z-]+)=["']([^"']*)["']/g;
  let match;
  while ((match = attrRegex.exec(tag)) !== null) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

function shaList(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function isInternalDoc(file, repoRoot) {
  const rel = path.relative(repoRoot, path.resolve(file)).split(path.sep);
  return rel[0] === 'internal';
}

function citationProblem(file, sha, status) {
  if (status === 'unretained') {
    return `${file}: cited commit ${sha} exists locally but is not reachable from HEAD and is not archived -- run \`node tools/doc-status-lint.js --archive-commits\` to record its exact commit payload`;
  }
  if (status === 'ambiguous') {
    return `${file}: cited commit ${sha} is ambiguous (prefix matches more than one known commit ID); cite a longer prefix`;
  }
  if (status === 'invalid') {
    return `${file}: cited commit ${sha} is not a commit ID (expected a 4-64 character hexadecimal object ID)`;
  }
  return `${file}: cited commit ${sha} does not exist in this repo`;
}

function runCorpusScan(opts) {
  const dirs = projectDirs(opts.repoRoot);
  const docsDirs = opts.docsDirs.length ? opts.docsDirs : ['ctm', 'memda']
    .map((project) => dirs[project])
    .filter((dir) => typeof dir === 'string' && dir.length > 0)
    .map((dir) => path.join(opts.repoRoot, dir, 'docs'));
  const problems = [];
  const citedCommits = [];
  let scanned = 0;

  for (const dir of docsDirs) {
    for (const file of listHtmlDocs(dir)) {
      scanned += 1;
      const html = fs.readFileSync(file, 'utf8');
      const attrs = parseStatusMeta(html);
      if (!attrs) {
        problems.push(`${file}: no <meta name="ctm-doc-status"> tag -- unparseable status`);
        continue;
      }
      const status = attrs.content;
      if (!status || !ALLOWED_STATUS.has(status)) {
        problems.push(`${file}: content="${status}" is not one of ${[...ALLOWED_STATUS].join('|')}`);
        continue;
      }
      if (NEEDS_SUPERSEDED_BY.has(status) && !attrs['data-superseded-by']) {
        problems.push(`${file}: status ${status} requires a non-empty data-superseded-by`);
      }
      // internal/ docs cite private-history SHAs by design (the OSS export has fresh history),
      // so only the cited-commit existence check is skipped for them; every other check runs.
      const internalDoc = isInternalDoc(file, opts.repoRoot);
      if (opts.verifyCommits && !internalDoc) {
        for (const sha of [...shaList(attrs['data-implementing-commits']), ...shaList(attrs['data-base-commit'])]) {
          citedCommits.push({ file, sha });
        }
      }
    }
  }

  if (opts.verifyCommits) {
    const shas = citedCommits.map(({ sha }) => sha);
    // Never publish evidence for a corpus this run is already rejecting: a status/schema
    // problem would otherwise be accompanied by a fresh archive write for a partial
    // citation set. The corpus problems are reported below; capture waits for a clean scan.
    if (opts.archiveCommits && problems.length) {
      console.error(`[doc-status-lint] --archive-commits skipped: ${problems.length} corpus problem(s) must be fixed first`);
    } else if (opts.archiveCommits) {
      captureCommitArchive(shas, opts.repoRoot);
    }
    // Read (and therefore validate) every archive row once per corpus, including rows
    // no document cites: a corrupt record is never ignored just because it is unused.
    const archive = readCommitArchive(opts.repoRoot);
    const resolved = resolveCommitReferences(shas, opts.repoRoot, { archive });
    for (const { file, sha } of citedCommits) {
      const entry = resolved.get(sha) || { status: 'missing' };
      if (entry.status === 'reachable' || entry.status === 'archived') continue;
      problems.push(citationProblem(file, sha, entry.status));
    }
  }

  if (problems.length) {
    console.error(`[doc-status-lint] FAIL: ${problems.length} problem(s) across ${scanned} doc(s) scanned`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return false;
  }
  console.log(`[doc-status-lint] OK: ${scanned} doc(s) all carry a parseable status`);
  return true;
}

// A commit message citing "docs/<name>.html" (in either project) must also have
// touched that doc's status line, OR the owning project's docs/INDEX.html, in the
// same commit's staged file set.
function runCommitMessageCheck(opts) {
  const message = fs.readFileSync(opts.checkCommitMessage, 'utf8');
  const staged = fs.readFileSync(opts.stagedFiles, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  const stagedSet = new Set(staged);

  const citationRegex = /(docs\/[A-Za-z0-9._-]+\.html)/g;
  const cited = new Set();
  let match;
  while ((match = citationRegex.exec(message)) !== null) {
    if (!match[1].endsWith('INDEX.html')) cited.add(match[1]);
  }

  if (!cited.size) {
    console.log('[doc-status-lint] OK: commit message cites no docs/*.html paths');
    return true;
  }

  const problems = [];
  for (const citedPath of cited) {
    const project = citedPath.startsWith('packages/agent/') ? 'packages/agent' : citedPath.startsWith('packages/ctm/') ? 'packages/ctm' : null;
    const indexCandidates = project
      ? [`${project}/docs/INDEX.html`]
      : ['packages/ctm/docs/INDEX.html', 'packages/agent/docs/INDEX.html'];
    const docTouched = stagedSet.has(citedPath);
    const indexTouched = indexCandidates.some((candidate) => stagedSet.has(candidate));
    if (!docTouched && !indexTouched) {
      problems.push(`commit message cites ${citedPath} but neither that file nor ${indexCandidates.join('/')} is staged`);
    }
  }

  if (problems.length) {
    console.error(`[doc-status-lint] FAIL: ${problems.length} citation(s) without a matching status change`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return false;
  }
  console.log(`[doc-status-lint] OK: all ${cited.size} cited doc(s) had a status change staged`);
  return true;
}

function main() {
  try {
    const opts = options(process.argv.slice(2));
    if (opts.checkCommitMessage) {
      if (!opts.stagedFiles) throw new Error('doc-status-lint: --check-commit-message requires --staged-files');
      runCommitMessageCheck(opts);
    } else {
      runCorpusScan(opts);
    }
  } catch (error) {
    // Fail closed and loud: a Git failure, an unusable archive or an invalid citation
    // set is reported as a lint failure, never swallowed into an empty result.
    console.error(`[doc-status-lint] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  commitReferencesExist,
  parseStatusMeta,
  resolveCommitReferences,
  runCorpusScan,
};
