#!/usr/bin/env node
'use strict';

// The `derived` path class and the `derived-fresh` phase.
//
// A path listed in `<root>/.ctm.json#landing.refresh[].paths` or
// `landing.regenerate[].paths` is GENERATED -- the landing train regenerates it on every
// train (`packages/ctm/lib/landing/train.js`), so a gate must never treat it as
// hand-written source or as gate infrastructure. `tools/lib-test-gate-classes.sh` classifies
// those paths `derived`; they never widen the phase list and never set `SHELL_CLASS_BROAD`.
//
// `derived-fresh` (a G0 phase of the `--commit` gate, `tools/test-gate.sh`) replays each
// `landing.refresh` entry's own command IN A PRIVATE COPY of the gated tree and FAILS, naming the
// path and the exact command to run, when an owned path differs afterwards. A stale generated
// file is what `derived-fresh` prevents: a `merge-first` admission can skip the refresh pass and
// let `packages/installer/lib/runtime-closure-policy.json` reach main stale, failing
// `create-memda-unit` for every later gate.
//
// The rule the private copy enforces is that a CHECKING phase never writes into the tree it
// checks. The refresh commands write (`tools/generate-doc-index.js:138` truncate-writes
// `packages/ctm/docs/INDEX.html`, one of the paths `doc-lint` reads), and G0 runs
// `derived-fresh` CONCURRENTLY with `doc-lint` and `ctm-lint` against ONE shared snapshot
// (`tools/test-gate.sh:3181-3191`). Replaying in that snapshot made a correct commit read a 0-byte
// or partial owned file and fail ("INDEX.html is stale (regeneration differs)"; a probe observed
// checker failures with a concurrent writer and none without). checkFresh therefore leaves
// `rootDir` byte-identical: no writes, no `git checkout --`
// restores, no index changes.
//
// The refresh-command side runs `bash -c <entry.run>` in the private copy, the shape `train.js`'s
// refresh pass uses; making and removing that copy is the only other process this file runs (git
// plumbing, plus the tree's own dependency materializer). `derivedPaths()` itself reads no process
// and no repository -- fs and path only.
//
// CLI:
//   node tools/landing-derived-paths.js [--root <dir>]                     one repo-relative path per line
//   node tools/landing-derived-paths.js [--root <dir>] --refresh-entries   the refresh entries as JSON
//   node tools/landing-derived-paths.js [--root <dir>] --check             check freshness in a private copy
//
// A missing or unparsable `.ctm.json` is an EMPTY list, never a crash: the reason goes to
// stderr and the exit status stays 0 (a gate must not be talked out of its other phases by a
// config file it could not read -- a "slower, never unsound" fallback).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { snapshotIndex } = require('./lib-git-index-snapshot');

const CONFIG_NAME = '.ctm.json';
const ENTRY_KEYS = Object.freeze(['refresh', 'regenerate']);

// The PRIVATE REPLAY TREE (a checking phase never writes into the tree it checks).
const REPLAY_PREFIX = 'derived-fresh-replay-';
const REPLAY_COMMIT_MESSAGE = 'derived-fresh replay snapshot (temporary, unreferenced)';
// The throwaway commit's identity. The object is unreferenced and no reader consumes it, so the
// check must neither depend on -- nor write -- the operator's own git identity
// (tools/deflake-source-snapshot.js:501 pins one for the same reason).
const REPLAY_IDENT = Object.freeze({
  GIT_AUTHOR_NAME: 'derived-fresh replay',
  GIT_AUTHOR_EMAIL: 'derived-fresh@localhost',
  GIT_COMMITTER_NAME: 'derived-fresh replay',
  GIT_COMMITTER_EMAIL: 'derived-fresh@localhost',
});

// readConfig(rootDir) -> { config: object|null, reason: string }
// `reason` is '' when a config was read and parsed; otherwise it names the file and the
// failure so the caller can print it. Never throws.
function readConfig(rootDir) {
  const file = path.join(rootDir, CONFIG_NAME);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    /* HANDLE: an absent/unreadable config is an empty derived set, reported by the caller. */
    return { config: null, reason: `${file}: ${error.code || error.message}` };
  }
  try {
    return { config: JSON.parse(text), reason: '' };
  } catch (error) {
    /* HANDLE: an unparsable config is an empty derived set, reported by the caller. */
    return { config: null, reason: `${file}: ${error.message}` };
  }
}

// landingEntries(config, key) -> [{ run: string, paths: string[] }]
// Only well-formed entries count: `run` must be a non-empty string and `paths` a non-empty
// array of non-empty strings. A malformed entry is dropped rather than throwing, for the same
// reason as above.
function landingEntries(config, key) {
  const landing = config && typeof config === 'object' ? config.landing : null;
  const list = landing && Array.isArray(landing[key]) ? landing[key] : [];
  const entries = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    if (typeof raw.run !== 'string' || raw.run.trim() === '') continue;
    if (!Array.isArray(raw.paths)) continue;
    const paths = raw.paths.filter((p) => typeof p === 'string' && p !== '');
    if (paths.length === 0) continue;
    entries.push({ run: raw.run, paths });
  }
  return entries;
}

// derivedPaths(rootDir) -> string[]  (sorted, deduped, repo-relative)
// The union of every `landing.refresh[].paths` and `landing.regenerate[].paths`.
function derivedPaths(rootDir) {
  const { config } = readConfig(rootDir);
  const union = new Set();
  for (const key of ENTRY_KEYS) {
    for (const entry of landingEntries(config, key)) {
      for (const p of entry.paths) union.add(p);
    }
  }
  return Array.from(union).sort();
}

// refreshEntries(rootDir) -> [{ run, paths }]
// The `landing.refresh` entries alone: the ones `derived-fresh` replays. `--refresh-entries`
// prints them as JSON so the gate can drive the check without importing the landing library.
function refreshEntries(rootDir) {
  const { config } = readConfig(rootDir);
  return landingEntries(config, 'refresh');
}

function runCommand(run, cwd) {
  execFileSync('bash', ['-c', run], { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
}

// --- the private replay tree --------------------------------------------------------------

// gitOut(rootDir, args, options) -> stdout  (throws on a non-zero exit, stderr captured)
function gitOut(rootDir, args, options = {}) {
  return execFileSync('git', ['-C', rootDir, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options,
  });
}

// exitStatus(error) -> number: git's own status, and 1 for a spawn failure (never a silent 0).
function exitStatus(error) {
  return typeof error.status === 'number' ? error.status : 1;
}

// gitFailure(error) -> string: "git exit <n>" plus the line of git's stderr that NAMES the failure.
//
// That line is the first `fatal:`/`error:` one, not git's last. A lock failure is the reason: git
// prints the lock and then three lines of advice that say nothing about which file it was --
//
//   fatal: Unable to create '<repo>/.git/index.lock': File exists.
//   <blank>
//   Another git process seems to be running in this repository, e.g.
//   ... remove the file manually to continue.
//
// -- so `stderr.split('\n').pop()` reported the advice ("remove the file manually to continue.") and
// lost the one fact an operator needs:
// which lock. The final line is the fallback for a git that printed no `fatal:`/`error:` line.
function gitFailure(error) {
  const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : '';
  if (stderr === '') return `git exit ${exitStatus(error)}`;
  const lines = stderr.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const named = lines.find((line) => /^(fatal|error):/.test(line));
  return `git exit ${exitStatus(error)}: ${named || lines[lines.length - 1]}`;
}

// buildReplayTree(rootDir, io) -> { parent, dir } | { error }
// A detached temporary `git worktree` of the gated tree's STAGED content: `git write-tree` names
// exactly the index `git commit` would write, `git commit-tree` turns it into a throwaway revision
// (no ref moves, no hook runs, the object is unreferenced and later collected by git), and the
// worktree is that revision checked out. The same plumbing the gate already uses for a tree it
// judges without committing (tools/pre-commit-hook.sh:311/317, tools/test-gate.sh:3290-3292,
// the export layout fixture parts/02-default-run.js:397-405).
//
// Building the tree touches the gated repository in exactly three places, all of them managed so a
// second run of this check -- a concurrent gate, or a `derived-fresh` in another worktree of the
// same repo -- cannot fail it: `write-tree` reads the index through a PRIVATE COPY under this run's
// own temp directory (snapshotIndex, tools/lib-git-index-snapshot.js, so the shared
// `<git dir>/index.lock` is never taken),
// `commit-tree` writes an unreferenced object (no lock), and `worktree add` registers under this
// run's own unique name (see below), which teardown then releases BY THAT NAME and never by a
// repository-wide sweep (discardReplayTree).
//
// Why a worktree rather than `git checkout-index -a --prefix=<tmp>/` (an export of the index, with
// no repository in it): one refresh entry, `bash tools/regen-golden.sh route-golden` in `.ctm.json`,
// is a git PROGRAM -- tools/regen-golden.sh:112,120,126 run `git diff --quiet`/`git hash-object`/
// `git add` and REFUSE when they are not in a repository -- and the route-golden generator that
// entry runs needs an installed module tree (tools/generate-route-golden.js:127 requires
// packages/ctm/lib/api-router.js, whose chain needs node_modules: a bare `git worktree add`
// reproduces `Error: Cannot find module 'pg/lib/utils'` from packages/shared/storage/libpq-pipeline.js).
function buildReplayTree(rootDir, io) {
  let parent;
  try {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), REPLAY_PREFIX));
  } catch (error) {
    /* HANDLE: no private tree to replay in; the caller reports it and fails the check closed. */
    return { error: `could not create a private replay directory (${error.message})` };
  }
  // The worktree directory carries the temp directory's OWN basename, so each run's registration
  // (`<common dir>/worktrees/<basename>`, the name git derives from the path it is given) is unique.
  // A fixed basename -- `tree`, until this change -- made every run on a host ask for the same admin
  // directory, so a run killed between `worktree add` and its teardown left `.git/worktrees/tree`
  // behind for the NEXT run to collide with. Unique names make a leaked registration inert: no later run can reach it,
  // and teardown releases this run's own by this name rather than by any repository-wide sweep
  // (discardReplayTree documents the `git worktree prune` window that broke concurrent runs).
  const name = path.basename(parent);
  const replay = { parent, dir: path.join(parent, name) };
  let commit;
  try {
    // `git write-tree` takes `<index>.lock` to write its cache-tree back, and dies with exit 128
    // ("... remove the file manually to continue.") when another process holds it. G0 runs this
    // check CONCURRENTLY with phases that run git in the same tree (a concurrent run failed
    // derived-fresh this way in 0s), and writing the cache-tree back is itself an index change this
    // check promises not to make. So the tree is written from a PRIVATE COPY of the index
    // (tools/lib-git-index-snapshot.js, shared with the export CLI --staged): git replaces the index
    // by renaming its lock over it, so the copy is one whole index, and the copy's own lock is ours
    // alone. This process's git exec is handed in, so the copy is the index THIS tree's git reads.
    const tree = gitOut(rootDir, ['write-tree'], {
      env: { ...process.env, GIT_INDEX_FILE: snapshotIndex(replay.parent, (args) => gitOut(rootDir, args)) },
    }).trim();
    commit = gitOut(rootDir, ['commit-tree', tree, '-m', REPLAY_COMMIT_MESSAGE], {
      env: { ...process.env, ...REPLAY_IDENT },
    }).trim();
  } catch (error) {
    /* HANDLE: nothing exists yet but the temp directory (removed here); the caller fails closed
       naming the git failure -- an unreadable index or a tree that is not a repository at all. */
    removeReplayDirectory(replay, io);
    return { error: error.syscall === undefined ? gitFailure(error) : `could not copy the index (${error.message})` };
  }
  try {
    gitOut(rootDir, ['worktree', 'add', '--detach', '--quiet', replay.dir, commit]);
  } catch (error) {
    /* HANDLE: no copy, so no replay; the caller fails closed naming the git failure, and the
       half-built tree is discarded here so nothing is left behind for later phases to trip on. */
    discardReplayTree(rootDir, replay, io);
    return { error: gitFailure(error) };
  }
  linkInstalledModules(rootDir, replay.dir, io);
  return replay;
}

// linkInstalledModules(rootDir, replayDir, io) -> void
// The gated tree's installs, borrowed into the private tree: `git worktree add` carries TRACKED
// files only and node_modules is untracked (.gitignore:6), while one refresh entry runs a generator
// that requires the CTM API modules (see buildReplayTree). This is the tree's OWN materializer --
// `tools/deps-doctor.js --materialize`, the call tools/pre-commit-hook.sh:376 and
// tools/test-gate.sh:1449 make, with TREE_SUBS read from the tree instead of re-declared here. A tree
// that carries no materializer (a test fixture) keeps its tracked files only; an entry that then
// needs a module fails with its own named message, never silently.
function linkInstalledModules(rootDir, replayDir, io) {
  // The bin directory's NAME is derived from this script's own (the gate runs it from the tree it
  // is gating), never spelled: the export renames it `tools` (packages/shared/repo-root.js binDirName).
  const materializer = path.join(rootDir, path.basename(__dirname), 'deps-doctor.js');
  if (!fs.existsSync(materializer)) return;
  try {
    // Both paths ABSOLUTE: deps-doctor borrows by writing the source it is given into the link it
    // makes, and a relative source produces a link that points at itself (`node_modules ->
    // node_modules`, observed), i.e. an install-less copy that reads as a materializer failure.
    execFileSync(process.execPath,
      [materializer, '--materialize', '--source', path.resolve(rootDir), '--target', path.resolve(replayDir)],
      { stdio: 'ignore' });
  } catch (error) {
    /* REPORT: a copy without installs is not itself a verdict -- the entry that needs a module
       reports itself -- so this is named and the replay continues. */
    io.err(`derived-fresh: could not materialize node_modules into the private replay tree (${error.status === undefined ? error.message : `exit ${error.status}`})`);
  }
}

// removeReplayDirectory(replay, io) -> void
// The temp directory itself (the worktree's files go with it). REPORTED, never thrown.
function removeReplayDirectory(replay, io) {
  try {
    fs.rmSync(replay.parent, { recursive: true, force: true });
  } catch (error) {
    /* REPORT: a temp directory that survived is a leak the operator should see, not a verdict. */
    io.err(`derived-fresh: could not remove the private replay directory ${replay.parent} (${error.message})`);
  }
}

// discardReplayTree(rootDir, replay, io) -> void
// Removes the private tree on EVERY path that actually made one (success, failure, throw):
// `git worktree remove --force` unregisters it, and when that cannot (an add that failed before it
// registered, or a registration a concurrent process took first) THIS RUN'S OWN admin entry
// (`<common>/worktrees/<basename>`, the name buildReplayTree gave it) is dropped below -- and the
// temp directory always goes last.
//
// A repo-wide `git worktree prune` is NEVER run here, and must not be. It was the fallback until
// this change, and it is the interleaving that broke it: `git worktree add` creates its admin
// directory with one `mkdirat` and only THEN writes `locked` ("initializing") and `gitdir` into it
// (git 2.43, strace), while `git worktree prune` deletes every admin directory that has no
// `gitdir` file ("Removing worktrees/<id>: gitdir file does not exist") and skips only a `locked`
// one. So a prune that lands in that window deletes a CONCURRENT run's half-built registration and
// fails its `worktree add` with "could not open '<admin>/locked' for writing: No such file or
// directory". One run
// whose teardown cannot unregister therefore used to fail every other run in the repository at
// once; scoping the cleanup to this run's own name is what makes concurrent runs independent. A
// registration this run still cannot drop is REPORTED, never thrown: none of this can change the
// check's verdict.
function discardReplayTree(rootDir, replay, io) {
  try {
    gitOut(rootDir, ['worktree', 'remove', '--force', replay.dir]);
    removeReplayDirectory(replay, io);
    return;
  } catch (error) {
    /* expected: an add that failed before it registered, or a registration a concurrent process
       removed first -- git exits 128 ("... is not a working tree") for both, and neither is this
       run's to unregister. dropOwnRegistration below reclaims whatever of THIS RUN'S remains, and
       is the only thing that reports. */
  }
  dropOwnRegistration(rootDir, replay, io);
  removeReplayDirectory(replay, io);
}

// dropOwnRegistration(rootDir, replay, io) -> void
// Removes THIS RUN'S OWN admin entry -- `<git common dir>/worktrees/<basename>`, the unique name
// buildReplayTree registered (see the name comment there) -- and nothing else. It is what
// `git worktree prune` would do to one stale entry, without the repo-wide half that made one run's
// failure everyone's (discardReplayTree). The name is this run's own, so this cannot reach another
// run's registration; a run that still cannot drop its own entry is REPORTED (the entry is inert:
// no later run's name can collide with it).
function dropOwnRegistration(rootDir, replay, io) {
  let admin;
  try {
    const common = path.resolve(rootDir, gitOut(rootDir, ['rev-parse', '--git-common-dir']).trim());
    admin = path.join(common, 'worktrees', path.basename(replay.dir));
  } catch (error) {
    /* REPORT: git could not name the common dir, so nothing can be dropped; the leak is NAMED. */
    io.err(`derived-fresh: could not locate the private replay worktree's registration (${gitFailure(error)})`);
    return;
  }
  try {
    fs.rmSync(admin, { recursive: true, force: true });
  } catch (error) {
    /* REPORT: a leftover registration is a leak the operator should see; its name is this run's own. */
    io.err(`derived-fresh: could not remove the private replay worktree's registration ${admin} (${error.message})`);
  }
}

// ownedPathVerdict(rootDir, replayDir, p) -> { stale: boolean } | { error: number }
// The owned path's replayed bytes against the gated tree's STAGED blob (`:<path>`, the same index
// `git write-tree` committed, so the comparison survives a refresh entry that stages its own work:
// tools/regen-golden.sh:126 runs `git add`). A path missing on either side counts as differing.
function ownedPathVerdict(rootDir, replayDir, p) {
  const replayed = path.join(replayDir, p);
  // `.gitattributes` declares no clean/smudge or eol filter on these paths, and no `filter.*` is
  // configured, so the file's own bytes hash to exactly the blob the index holds.
  if (!fs.existsSync(replayed)) return { stale: true };
  let replayHash;
  try {
    replayHash = gitOut(replayDir, ['hash-object', '--', p]).trim();
  } catch (error) {
    /* HANDLE: git could not hash the replayed path; the caller names it as a diff it could not take. */
    return { error: exitStatus(error) };
  }
  let stagedHash;
  try {
    stagedHash = gitOut(rootDir, ['rev-parse', '--verify', '--quiet', `:${p}`]).trim();
  } catch (error) {
    // `--quiet` + `--verify` exits 1 for "no such path in the index": missing on one side is a
    // difference, never a git failure (rootDir answered `write-tree` a moment ago).
    if (exitStatus(error) === 1) return { stale: true };
    /* HANDLE: git could not read the staged blob; the caller names it as a diff it could not take. */
    return { error: exitStatus(error) };
  }
  return { stale: stagedHash !== replayHash };
}

// checkFresh(rootDir, io) -> exit code (0 fresh, 1 stale/failed)
// For each `landing.refresh` entry, in declared order: run the entry's command in a PRIVATE copy of
// the gated tree, then require every owned path of the copy to match the committed tree byte for
// byte. Every stale path of the entry is named (`derived-fresh: <path> is stale - run: <entry.run>`
// on stderr) and the first failing entry returns 1; a git that cannot answer for a path is a
// `could not diff` failure. Nothing is written into rootDir -- no restore step is needed because
// nothing there is ever touched -- and the private copy is removed on every path.
function checkFresh(rootDir, io) {
  const { config, reason } = readConfig(rootDir);
  if (reason) io.err(`landing-derived-paths: ${reason}`);
  if (!config) return 0;
  const entries = landingEntries(config, 'refresh');
  if (entries.length === 0) return 0;
  const replay = buildReplayTree(rootDir, io);
  if (replay.error) {
    io.err(`derived-fresh: could not diff — could not build a private replay tree (${replay.error})`);
    return 1;
  }
  try {
    for (const entry of entries) {
      try {
        runCommand(entry.run, replay.dir);
      } catch (error) {
        /* REPORT: an entry that cannot even run is a gate failure, named with its command. */
        io.err(`derived-fresh: refresh command failed (${error.status === undefined ? error.message : `exit ${error.status}`}) — run: ${entry.run}`);
        return 1;
      }
      let failed = false;
      for (const p of entry.paths) {
        const verdict = ownedPathVerdict(rootDir, replay.dir, p);
        if (verdict.stale === true) {
          failed = true;
          io.err(`derived-fresh: ${p} is stale — run: ${entry.run}`);
        } else if (typeof verdict.error === 'number') {
          failed = true;
          /* REPORT: git could not answer; fail closed but never call an unknown staleness a diff. */
          io.err(`derived-fresh: could not diff ${p} (git exit ${verdict.error}) — run: ${entry.run}`);
        }
      }
      if (failed) return 1;
    }
    return 0;
  } finally {
    discardReplayTree(rootDir, replay, io);
  }
}

function parseArgs(argv) {
  const args = { root: process.cwd(), mode: 'paths' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[i + 1];
      if (value === undefined) return { error: '--root needs a directory' };
      args.root = value;
      i += 1;
    } else if (arg === '--refresh-entries') {
      args.mode = 'refresh-entries';
    } else if (arg === '--check') {
      args.mode = 'check';
    } else if (arg === '--help' || arg === '-h') {
      args.mode = 'help';
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  return args;
}

const USAGE = [
  'usage: node tools/landing-derived-paths.js [--root <dir>] [--refresh-entries | --check]',
  '  (no mode)           print one derived repo-relative path per line, sorted and deduped',
  '  --refresh-entries   print the .ctm.json landing.refresh entries as JSON',
  '  --check             run each refresh entry and fail (exit 1) when an owned path is stale',
].join('\n');

function runCli(argv) {
  const args = parseArgs(argv);
  if (args.error) {
    process.stderr.write(`landing-derived-paths: ${args.error}\n${USAGE}\n`);
    return 2;
  }
  if (args.mode === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const io = {
    err: (line) => process.stderr.write(`${line}\n`),
  };
  if (args.mode === 'check') return checkFresh(args.root, io);
  if (args.mode === 'refresh-entries') {
    const { config, reason } = readConfig(args.root);
    if (reason) io.err(`landing-derived-paths: ${reason}`);
    process.stdout.write(`${JSON.stringify(config ? landingEntries(config, 'refresh') : [])}\n`);
    return 0;
  }
  const { reason } = readConfig(args.root);
  if (reason) io.err(`landing-derived-paths: ${reason}`);
  const paths = derivedPaths(args.root);
  if (paths.length > 0) process.stdout.write(`${paths.join('\n')}\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

// gitFailure is exported for tests (tests/derived-fresh-snapshot-isolation.test.js), the same shape
// tools/test-path-budget.js:26 uses for measureTestPaths(): the reported failure line is a contract an
// operator reads off a red gate, and that failure line is the case worth pinning.
module.exports = { derivedPaths, refreshEntries, checkFresh, gitFailure };
