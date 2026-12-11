#!/usr/bin/env node
'use strict';

// Private-data scan — the OSS boundary's PII/secret layer, as a THIN WRAPPER over the ONE engine.
//
// What this file is now: three lines of contract and a call. The matcher, the extension allowlist
// (`TEXT_EXTENSIONS`), the secret regexes, the consumer-email and local-path rules, the fingerprint
// helpers and the retired fingerprint-baseline reader are ALL DELETED -- gitleaks 8.30.1 plus
// tools/privacy/{policy,scan}.js is the only thing that matches content, and an exception is a
// value-keyed waiver in routing.json `privacy.allow`, never a fingerprint baseline: forbids
// this file from reading the baseline document at all, and it reads no file of its own.
//
//   scan root   PRIVATE_DATA_SCAN_ROOT when set (the existing contract: point the scan at a tree
//               that is not this checkout), else this file's own repository root
//   source      the git-TRACKED set of that root, read from its INDEX (`--tracked`, i.e.
//               tools/privacy/scan.js `trackedEntries`/`git ls-files`): what the repository CONTAINS,
//               never the untracked files (`.briefs/out/**` snapshots, build output, local dumps) a
//               dirty worktree happens to carry. `--tree DIR` is the explicit PATH argument for
//               anything else -- an export copy, a scratch tree, a directory that is not a checkout
//               (`walkTree`: every regular file and symlink, `.git` and `node_modules` pruned) --
//               and a caller's later flag wins over this default, as every flag here does
//   policy      tools/privacy/policy.js `loadPolicy({ toolsRoot: <scan root> })`: the full tools
//               policy when that root carries the export routing registry, else the engine's GENERIC
//               policy (guard b) -- which needs a local gitignored denylist, or an explicit
//               `--generic-only`, and reports the verdict `generic-only`, never `clean`
//   output      the engine's one line per check, then one line per finding
//               (`path:line check rule id`) -- never a matched value
//   exit        0 clean (or generic-only) · 1 leak · 2 unmeasured / PolicyError
//
// One refusal lives HERE rather than in the engine (no session data in
// source): before the engine starts, an INDEX-backed run (the default `--tracked`, or an explicit
// `--tracked`/`--staged`) is refused when the repository TRACKS a path with a `.deflake` directory
// component -- a deflake run log or a whole-file pass receipt is local evidence and is never
// committed. The path set is read through the engine's own git plumbing (`tools/privacy/git-plumbing`,
// GIT_DIR/GIT_WORK_TREE scrubbed), so this is the same index the scan reads; tools/pre-commit-hook.sh
// makes the same refusal, so CI catches what the hook would. A `--tree`/`--rev`/`--history` scan of
// another source is untouched.
//
// Checks: every content check a SOURCE TREE can measure -- names, terms, pii, secrets, binaries,
// gitleaks. `private-content` is deliberately NOT in the list: 's check compares a
// tree's blobs against an INDEX of the bytes the export routes away, and only the tools side has
// one (`tools/privacy/cli.js index --rev X --out F`), which is why scan.js declares it inapplicable
// on a policy-less tree and unmeasured without `--index`. A caller that has an index passes its own
// `--checks` (a later `--checks` wins), or `--index`, and gets the check back.
//
// Flags: every engine flag passes through unchanged (`--generic-only`, `--json`, `--checks`,
// `--index`, `--dest`, `--toolsRoot`). `--no-baseline` is still ACCEPTED and is deliberately a
// NO-OP -- baselines are gone, so there is nothing to switch off; it is kept only because callers
// (the destination's CI step, `bin/parity-dest-gate` fixtures) still spell it. `--print-baseline`
// was removed in and is likewise just an ignored flag: this file prints no fingerprints
// and offers no bulk mode.

const path = require('node:path');
// The engine routes oss, so the export rewrites this specifier (`tools/` -> `tools/`): the exported
// copy at tools/check-private-data.js requires ../tools/privacy/cli.
const { main: engineMain } = require('./privacy/cli');
// The engine's own git plumbing, so the tracked-path refusal below reads the SAME index the scan
// reads (`git ls-files`, with GIT_DIR/GIT_WORK_TREE scrubbed) rather than spawning its own git.
const { git } = require('./privacy/git-plumbing');

/** PRIVATE_DATA_SCAN_ROOT (existing contract), else this file's own repository root. */
const SCAN_ROOT = process.env.PRIVATE_DATA_SCAN_ROOT
  ? path.resolve(process.env.PRIVATE_DATA_SCAN_ROOT)
  : path.resolve(__dirname, '..');

/** The checks a tree source can measure; a caller's own --checks (later in argv) replaces it. */
const CHECKS = 'names,terms,pii,secrets,binaries,gitleaks,hashed-terms,corpus-fp';

/**
 * The scan verb's SOURCE flags: a caller that spells one of these is choosing its own source, and the
 * wrapper's default (below) is then NOT supplied. The engine reads the source flags as MUTUALLY
 * exclusive (`source-conflict`, exit 2), and `--tracked`/`--tree` are two different flags -- so
 * emitting the default unconditionally would turn a caller's `--tree DIR` into a refusal instead of
 * the explicit path argument it is. Before the default became the tracked set it was `--tree
 * SCAN_ROOT`, and a caller's later `--tree DIR` simply overwrote it (one flag, one value); this keeps
 * that behaviour now that the default and the override are different flags.
 */
const SOURCE_FLAGS = ['--tracked', '--tree', '--rev', '--staged', '--working-tree', '--history'];

/** Whether `argv` names the scan verb's source itself (as `--flag` or `--flag=value`). */
function namesSource(argv) {
  return argv.some((arg) => {
    const token = String(arg);
    return SOURCE_FLAGS.some((flag) => token === flag || token.startsWith(`${flag}=`));
  });
}

/**
 * The source flags whose paths come from THIS repository's INDEX -- the wrapper's own default
 * (`--tracked`) and an explicit `--tracked`/`--staged`. Only those runs can carry a `.deflake` path
 * this file refuses (below); a `--tree`/`--rev`/`--history` scan reads another source and is left to
 * the engine.
 */
const INDEX_SOURCE_FLAGS = ['--tracked', '--staged'];

/** Whether this run reads a path set from the repository's index (default included). */
function scansIndex(argv) {
  if (!namesSource(argv)) return true;
  return argv.some((arg) => {
    const token = String(arg);
    return INDEX_SOURCE_FLAGS.some((flag) => token === flag || token.startsWith(`${flag}=`));
  });
}

/**
 * A `.deflake` DIRECTORY component, anywhere in the path (`x/tests/.deflake/y.log`, `tests/.deflake`,
 * `.deflake/z`). The same boundary the pre-commit hook and tools/quarantine-lib.js apply: a file
 * merely PREFIXED with `.deflake` (`tests/.deflake-notes.md`) is not evidence under the directory.
 */
const DEFLAKE_PATH_RE = /(^|\/)\.deflake(\/|$)/;

/**
 * The git-TRACKED paths of `root` with a `.deflake` directory component, or null when `root` is not a
 * readable git checkout (git absent, or the directory is not a repository). A `--tree DIR` scan of a
 * plain directory (an export copy, a scratch tree) has no tracked set to judge, so this returns null
 * and the engine's own source resolution decides what happens next.
 */
function deflakeTrackedPaths(root) {
  const result = git(root, ['ls-files', '-z'], { allowFail: true });
  if (result.error || result.status !== 0) return null;
  return result.stdout.toString('utf8').split('\0').filter((p) => p && DEFLAKE_PATH_RE.test(p));
}

/**
 * Scan SCAN_ROOT with the engine and return its exit code. `--toolsRoot` is spelled out because the
 * POLICY must come from the tree being scanned (the scan root), not from wherever the engine module
 * happens to live: in this checkout they are the same directory, and on a scan of an exported copy
 * the policy is that copy's (guard b/c).
 *
 * The SOURCE is the git-TRACKED set of SCAN_ROOT (`--tracked`, read from that repository's index),
 * unless the caller names a source of its own: what the repository CONTAINS does not depend on the
 * untracked files a dirty worktree happens to carry, and a `--tree DIR` scan of a directory that is
 * not a checkout (an export copy, a scratch tree) still reads it as the filesystem walk it is.
 */
async function main(argv = process.argv.slice(2)) {
  // `--export` scans an EXPORT copy of HEAD with the full tools policy
  // (the export-side scanner). That verb stays in tools, so it is required optionally: a
  // tree without it (the destination) refuses the flag with exit 2 rather than scanning something else.
  if (argv.includes('--export')) {
    let exportScan = null;
    try {
      exportScan = require('./export/scan-private-export'); // export: optional (tools-only export scan; absent in the oss export)
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
    if (!exportScan) {
      process.stderr.write('[privacy] --export needs the tools repository (the export tool); in this tree run with --generic-only\n');
      return 2;
    }
    return exportScan.main(argv.filter((arg) => arg !== '--export'));
  }
  // No session data in source: a `.deflake` path is LOCAL evidence -- a
  // deflake run log or a whole-file pass receipt -- and is never committed. Refuse the run before the
  // engine starts whenever the source is this repository's INDEX (the wrapper's default, or an
  // explicit --tracked/--staged) and a `.deflake` path is tracked there: the same refusal
  // tools/pre-commit-hook.sh makes, so CI catches what the hook would. Paths are named (as every
  // engine finding is), never their content; the fix is `git rm --cached` and cite the proof by
  // content hash.
  if (scansIndex(argv)) {
    const deflakePaths = deflakeTrackedPaths(SCAN_ROOT);
    if (deflakePaths && deflakePaths.length > 0) {
      process.stderr.write(`[privacy] blocked: ${deflakePaths.length} git-tracked path(s) under .deflake are local evidence and are never committed; cite a settled run by content hash (a quarantine entry's "deflake sha256:<16hex> <pass>/<runs> pass", or a release commit's "Whole-File-Pass-Receipt:" trailer), then untrack the path (git rm --cached)\n`);
      for (const p of deflakePaths) process.stderr.write(`[privacy] ${p}:0 deflake evidence\n`);
      return 1;
    }
  }
  const source = namesSource(argv) ? [] : ['--tracked', SCAN_ROOT];
  return engineMain(['scan', ...source, '--toolsRoot', SCAN_ROOT, '--checks', CHECKS, ...argv]);
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`[privacy] ${error && error.stack ? error.stack : String(error)}\n`);
    process.exitCode = 2;
  });
}

module.exports = { main, SCAN_ROOT, CHECKS };
