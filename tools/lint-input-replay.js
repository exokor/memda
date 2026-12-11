#!/usr/bin/env node
'use strict';

// WHAT A DECLARATION IS WORTH, MEASURED OVER REAL COMMITS.
//
// A declaration is only as good as the share of commits that leave the entry's key alone: that share
// is exactly the store's hit rate over a linear history. This tool replays the chain over the
// first-parent commits of `main` since a date and prints, per entry, two numbers:
//
//   declared -- the share of consecutive commit pairs whose cache KEY is identical. This is what the
//               store would serve: `git ls-tree -r -z <commit>` supplies the blob ids (the same
//               content identity `treeSnapshot` computes from the index), and the key itself is
//               tools/lint-result-store.js#entryKey, never a copy of it.
//   traced   -- the share of consecutive pairs whose commit touches NONE of the files the entry was
//               traced reading. That is the ceiling a declaration that covers everything the entry
//               reads can reach; it is computed from the tracer's own evidence
//               (tools/lint-input-trace.js), not from the declaration.
//
// `declared` above `traced` is impossible for an honest declaration (the key covers a superset of the
// reads); a `declared` far BELOW `traced` is over-declaration -- the entry is served less often than
// it could be, which is safe but wasteful, and it is the number this report exists to expose. The
// tail prints every entry whose declared share is below half its traced share, so each one is either
// tightened or justified by name.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const store = require('./lint-result-store.js');
const { TRACER_PATH } = require('./lint-input-trace.js');
const { globRe } = require('./test-impact-graph.js');

// The epoch: replay the whole first-parent history unless --since narrows it.
const DEFAULT_SINCE = '1970-01-01';
const DEFAULT_BRANCH = 'main';
const TRACE_TIMEOUT_MS = 600000;
const TRACE_CONCURRENCY = 6;

function parseArgs(argv) {
  const opts = { since: DEFAULT_SINCE, branch: DEFAULT_BRANCH, traceDir: null, only: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--since') { opts.since = argv[++index]; continue; }
    if (arg === '--branch') { opts.branch = argv[++index]; continue; }
    if (arg === '--trace-dir') { opts.traceDir = argv[++index]; continue; }
    if (arg === '--chain') { opts.only = argv[++index]; continue; }
  }
  return opts;
}

function git(repo, args) {
  const res = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  if (res.error || res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.error ? res.error.message : String(res.stderr || '').trim()}`);
  }
  return String(res.stdout || '');
}

/** Every `<project>/lint/lint-chain.json` this tree carries, as repository-relative paths. */
function chainFiles(repo) {
  const found = [];
  for (const entry of fs.readdirSync(repo, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const rel = path.join(entry.name, 'lint', 'lint-chain.json');
    if (fs.existsSync(path.join(repo, rel))) found.push(rel.split(path.sep).join('/'));
  }
  return found.sort();
}

/** One commit's `{ relPath: blobId }`, straight out of `git ls-tree -r -z`. */
function treeBlobs(repo, commit) {
  const blobs = new Map();
  for (const record of git(repo, ['ls-tree', '-r', '-z', commit]).split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(' ');
    const rel = record.slice(tab + 1);
    // `<mode> SP <type> SP <object> TAB <file>`: a submodule or tree entry is not a file.
    if (meta[1] !== 'blob' || !rel) continue;
    blobs.set(rel, meta[2]);
  }
  return blobs;
}

/** The paths one commit changed (`--first-parent`, so a merge is judged by its own delta). */
function changedPaths(repo, commit) {
  const out = new Set();
  for (const line of git(repo, ['diff-tree', '--no-commit-id', '-r', '--name-only', '-z', '-m', '--first-parent', commit]).split('\0')) {
    if (line) out.add(line);
  }
  return out;
}

function commitsSince(repo, branch, since) {
  return git(repo, ['log', '--first-parent', branch, `--since=${since}`, '--format=%H'])
    .split('\n').map((line) => line.trim()).filter(Boolean);
}

/** One entry's trace: run it under the preload tracer from its project dir, once. */
function traceEntry({ repo, projectDir, argv, tracePath }) {
  return new Promise((resolve) => {
    try { fs.unlinkSync(tracePath); } catch { /* expected: no trace to clear on a first run */ }
    const child = spawn(argv[0], ['-r', TRACER_PATH, ...argv.slice(1)], {
      cwd: path.join(repo, projectDir),
      env: { ...process.env, LINT_TRACE_OUT: tracePath },
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: TRACE_TIMEOUT_MS,
    });
    child.on('error', () => resolve({ reads: [], dirs: [], spawns: [], status: null }));
    child.on('close', (status) => {
      let trace = { reads: [], dirs: [], spawns: [] };
      try {
        trace = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
      } catch {
        /* REPORT: an entry whose trace is missing is reported as reading nothing, never silently credited */
      }
      resolve({ ...trace, status });
    });
  });
}

/** Trace every entry of every chain, bounded-width, reusing a trace file that already exists. */
async function traceChains({ repo, chains, traceDir }) {
  fs.mkdirSync(traceDir, { recursive: true });
  const jobs = [];
  for (const chain of chains) {
    chain.argvList.forEach((argv, index) => {
      const tracePath = path.join(traceDir, `${chain.slug}-${index}.json`);
      jobs.push({ ...chain, argv, tracePath });
    });
  }
  const results = new Map();
  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor];
      cursor += 1;
      const key = `${job.projectDir}\0${job.argv.join(' ')}`;
      if (fs.existsSync(job.tracePath)) {
        try {
          results.set(key, JSON.parse(fs.readFileSync(job.tracePath, 'utf8')));
          continue;
        } catch {
          /* REPORT: an unreadable cached trace is re-run rather than reported as evidence */
        }
      }
      results.set(key, await traceEntry({ repo, projectDir: job.projectDir, argv: job.argv, tracePath: job.tracePath }));
      process.stderr.write(`[replay] traced ${job.projectDir}: ${job.argv.slice(1).join(' ')}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(TRACE_CONCURRENCY, jobs.length) }, worker));
  return results;
}

// The files a declaration can ever name: every path any commit carried. A path outside this universe
// can only come from the working tree (an untracked file), and is ignored -- exactly as the store
// ignores a path its snapshot does not describe.
function relativeRepoPaths(paths, repoRoot) {
  return [...paths].map((abs) => {
    const rel = path.relative(repoRoot, abs);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
  }).filter(Boolean);
}

// ── the replay ──────────────────────────────────────────────────────────────────────────────────

// One entry's two shares over the consecutive commit pairs. `keys[i]` is the entry's cache key in
// commit i; `changedSets[i]` is what commit i touched; `tracedPaths` is the entry's traced evidence
// (files it read, directories it listed). A commit "touches" a traced read when it changes the file
// itself or a direct child of a listed directory -- the listing is what a re-run would notice.
function sharesFor({ keys, changedSets, tracedPaths }) {
  let declaredHits = 0;
  let tracedHits = 0;
  const pairs = Math.max(0, keys.length - 1);
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index] !== null && keys[index] === keys[index - 1]) declaredHits += 1;
    let touched = false;
    for (const file of changedSets[index]) {
      if (tracedPaths.has(file) || tracedPaths.has(path.posix.dirname(file))) { touched = true; break; }
    }
    if (!touched) tracedHits += 1;
  }
  return { pairs, declared: pairs ? declaredHits / pairs : 0, traced: pairs ? tracedHits / pairs : 0 };
}

// A `["**"]` entry's key is a digest over EVERY file in the tree (plus argv and the closure, both of
// which the same globs already cover), so its declared share is the share of pairs whose whole tree
// digest is unchanged. That is computed once per commit instead of once per entry -- a whole-tree
// digest per commit is the one combination too slow to run through entryKey.
function treeDigest(blobs) {
  const pairs = [...blobs.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = require('node:crypto').createHash('sha256');
  for (const [rel, blob] of pairs) hash.update(`${rel}\0${blob}\n`);
  return hash.digest('hex');
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const repo = store.repoTopLevel(process.cwd());
  if (!repo) {
    console.error('[lint-input-replay] not inside a git work tree: there is nothing to replay');
    return 1;
  }
  const chainPaths = opts.only ? [opts.only] : chainFiles(repo);
  const chains = chainPaths.map((rel) => {
    const file = path.join(repo, rel);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      rel,
      file,
      projectDir: path.posix.dirname(path.posix.dirname(rel)),
      slug: rel.replace(/[^\w]/g, '_'),
      argvList: parsed.scripts,
      entries: parsed.entries || {},
    };
  });
  const traces = await traceChains({ repo, chains, traceDir: opts.traceDir || fs.mkdtempSync(path.join(os.tmpdir(), 'lint-input-replay-')) });

  // The commits to replay: first-parent history, minus a commit whose own delta is empty (a merge
  // that changed nothing on this branch), whose key is trivially the previous commit's.
  const commits = commitsSince(repo, opts.branch, opts.since);
  const trees = [];
  for (const commit of commits) {
    const changed = changedPaths(repo, commit);
    if (!changed.size) continue;
    trees.push({ commit, blobs: treeBlobs(repo, commit), changed });
  }
  process.stderr.write(`[lint-input-replay] ${trees.length} first-parent ${opts.branch} commit(s) since ${opts.since}\n`);
  const universe = new Set();
  for (const tree of trees) for (const rel of tree.blobs.keys()) universe.add(rel);
  const changedSets = trees.map((tree) => tree.changed);
  const treeDigests = trees.map((tree) => treeDigest(tree.blobs));

  const rows = [];
  const flagged = [];
  for (const chain of chains) {
    const cwd = path.join(repo, chain.projectDir);
    for (const argv of chain.argvList) {
      const entry = argv.join(' ');
      const meta = chain.entries[entry] || {};
      const inputs = Array.isArray(meta.inputs) && meta.inputs.length ? meta.inputs : ['**'];
      const trace = traces.get(`${chain.projectDir}\0${entry}`) || { reads: [], dirs: [], spawns: [] };
      const tracedPaths = new Set([
        ...relativeRepoPaths(trace.reads || [], repo),
        ...relativeRepoPaths(trace.dirs || [], repo),
      ]);
      // The paths the key can move on: everything the declaration matches in this tree's universe,
      // plus the files the entry's own script closure reads (the store keys on both). A filtered
      // snapshot keeps entryKey's own implementation the only key in play while making it cheap
      // enough to call per commit.
      let keys;
      if (inputs.includes('**')) {
        keys = treeDigests.map((digest) => `tree:${digest}`);
      } else {
        const globRes = inputs.map((glob) => globRe(glob));
        const matched = [...universe].filter((rel) => globRes.some((re) => re.test(rel)));
        const closureRels = relativeRepoPaths([...store.scriptClosure(store.scriptPathOf(argv, cwd), repo)], repo);
        const pathSet = [...new Set([...matched, ...closureRels])];
        keys = trees.map((tree) => {
          const blobs = new Map();
          for (const rel of pathSet) blobs.set(rel, tree.blobs.has(rel) ? tree.blobs.get(rel) : 'missing');
          return store.entryKey({ argv, cwd, repoRoot: repo, inputs, snapshot: { root: repo, blobs } });
        });
      }
      const shares = sharesFor({ keys, changedSets, tracedPaths });
      const row = {
        chain: chain.rel,
        entry,
        inputs,
        ...shares,
        ratio: shares.traced ? shares.declared / shares.traced : 1,
        git: (trace.spawns || []).some((line) => /(^|\/|\s)git(\.exe)?( |$)/.test(line)),
      };
      rows.push(row);
      if (!row.git && row.declared < row.traced / 2) flagged.push(row);
    }
  }

  const pct = (value) => `${(value * 100).toFixed(1)}%`.padStart(6);
  console.log(`[lint-input-replay] ${opts.branch} since ${opts.since}: ${rows.length} entr(ies) over ${rows[0] ? rows[0].pairs + 1 : 0} commit(s)`);
  console.log('  declared  traced   ratio  entry');
  for (const row of [...rows].sort((a, b) => a.ratio - b.ratio)) {
    console.log(`  ${pct(row.declared)}  ${pct(row.traced)}  ${(row.ratio * 100).toFixed(0).padStart(4)}%  ${row.git ? '[git] ' : ''}${row.chain.replace('/lint/lint-chain.json', '')}: ${row.entry}`);
  }
  const means = rows.reduce((acc, row) => ({ declared: acc.declared + row.declared, traced: acc.traced + row.traced }), { declared: 0, traced: 0 });
  if (rows.length) console.log(`[lint-input-replay] mean declared ${pct(means.declared / rows.length)}, mean traced ${pct(means.traced / rows.length)}`);
  console.log(`[lint-input-replay] ${flagged.length} entr(ies) below half their traced share:`);
  for (const row of flagged.sort((a, b) => a.ratio - b.ratio)) {
    console.log(`  ${pct(row.declared)} of ${pct(row.traced)}  ${row.chain.replace('/lint/lint-chain.json', '')}: ${row.entry}  inputs=[${row.inputs.length > 6 ? `${row.inputs.slice(0, 6).join(', ')}, … (${row.inputs.length})` : row.inputs.join(', ')}]`);
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error && error.stack || error);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArgs, chainFiles, treeBlobs, changedPaths, commitsSince, sharesFor };
