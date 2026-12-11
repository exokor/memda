#!/usr/bin/env node
'use strict';

// Worktree GC report/prune tool.
//
// --report (default, and the ONLY mode this tool should ever be run in
// against the real ~/src/project repo): enumerates `git worktree list
// --porcelain`, classifies each worktree as clean/dirty, missing-on-disk,
// merged/unmerged to main, and idle age, then prints a sorted table plus a
// suggested-prune list (clean AND idle >7d AND merged) and a needs-decision
// list (dirty or unmerged). NEVER modifies anything.
//
// --prune: removes ONLY clean+idle+merged worktrees via `git worktree
// remove` (never --force), and NEVER deletes branches. Requires BOTH --yes
// and --limit N or it refuses outright. This mode exists for the meta-test
// against a scratch fixture repo (tests/worktree-gc.test.js) — it must
// never be invoked against the real repo; the user decides on real pruning.

const { execFileSync } = require('node:child_process');
const path = require('node:path');

const IDLE_DAYS_THRESHOLD = 7;

function run(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function tryRun(args, cwd) {
  try {
    return { ok: true, out: run(args, cwd) };
  } catch (err) {
    return { ok: false, out: '', err };
  }
}

function parsePorcelain(text) {
  const entries = [];
  let cur = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice('worktree '.length).trim(), branch: null, bare: false, detached: false };
    } else if (line.startsWith('HEAD ')) {
      if (cur) cur.headSha = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ')) {
      if (cur) cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    } else if (line === 'bare') {
      if (cur) cur.bare = true;
    } else if (line === 'detached') {
      if (cur) cur.detached = true;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function classifyOne(entry, repoCwd) {
  const result = {
    path: entry.path,
    branch: entry.branch || (entry.detached ? '(detached)' : '(unknown)'),
    bare: entry.bare,
    missing: false,
    dirty: null,
    ageDays: null,
    lastCommitDate: null,
    merged: null,
  };
  if (entry.bare) return result;

  const fs = require('node:fs');
  if (!fs.existsSync(entry.path)) {
    result.missing = true;
    return result;
  }

  const dateRes = tryRun(['log', '-1', '--format=%cI', entry.headSha || 'HEAD'], entry.path);
  if (dateRes.ok) {
    const iso = dateRes.out.trim();
    result.lastCommitDate = iso;
    const ageMs = Date.now() - new Date(iso).getTime();
    result.ageDays = Math.floor(ageMs / (24 * 60 * 60 * 1000));
  }

  const statusRes = tryRun(['status', '--porcelain'], entry.path);
  if (statusRes.ok) {
    result.dirty = statusRes.out.trim().length > 0;
  } else {
    result.dirty = 'unknown';
  }

  const mergedRes = tryRun(['merge-base', '--is-ancestor', entry.headSha || 'HEAD', 'main'], repoCwd);
  // exit code 0 = ancestor (merged), 1 = not an ancestor, other = error.
  if (mergedRes.ok) {
    result.merged = true;
  } else if (mergedRes.err && typeof mergedRes.err.status === 'number' && mergedRes.err.status === 1) {
    result.merged = false;
  } else {
    result.merged = 'unknown';
  }

  return result;
}

function collect(repoCwd) {
  const listRes = tryRun(['worktree', 'list', '--porcelain'], repoCwd);
  if (!listRes.ok) {
    throw new Error(`git worktree list failed: ${listRes.err && listRes.err.message}`);
  }
  const entries = parsePorcelain(listRes.out).filter((e) => !e.bare);
  // `git worktree list --porcelain` always lists the main working tree
  // first. It can never be removed via `git worktree remove`, so it must
  // never be a prune candidate even if it happens to look clean+merged+old.
  return entries.map((e, index) => Object.assign(classifyOne(e, repoCwd), { isMain: index === 0 }));
}

function isSuggestedPrune(w) {
  return !w.isMain && w.missing !== true && w.dirty === false && w.merged === true &&
    typeof w.ageDays === 'number' && w.ageDays > IDLE_DAYS_THRESHOLD;
}

function isNeedsDecision(w) {
  if (w.missing) return false; // surfaced separately
  return w.dirty === true || w.merged === false || w.dirty === 'unknown' || w.merged === 'unknown';
}

function report(repoCwd) {
  const worktrees = collect(repoCwd);
  const sorted = worktrees.slice().sort((a, b) => {
    const aAge = typeof a.ageDays === 'number' ? a.ageDays : -1;
    const bAge = typeof b.ageDays === 'number' ? b.ageDays : -1;
    return bAge - aAge; // oldest first
  });

  console.log('path | branch | age(d) | dirty | merged');
  console.log('-'.repeat(80));
  for (const w of sorted) {
    const age = w.missing ? 'MISSING' : (typeof w.ageDays === 'number' ? w.ageDays : '?');
    const dirty = w.missing ? '-' : String(w.dirty);
    const merged = w.missing ? '-' : String(w.merged);
    console.log(`${w.path} | ${w.branch} | ${age} | ${dirty} | ${merged}`);
  }

  const missingCount = worktrees.filter((w) => w.missing).length;
  const dirtyCount = worktrees.filter((w) => w.dirty === true).length;
  const mergedCount = worktrees.filter((w) => w.merged === true).length;
  const suggestPrune = worktrees.filter(isSuggestedPrune);
  const needsDecision = worktrees.filter(isNeedsDecision);

  console.log('');
  console.log(`Summary: total=${worktrees.length} missing=${missingCount} dirty=${dirtyCount} merged=${mergedCount}`);
  console.log('');
  console.log(`Suggested prune (clean AND idle>${IDLE_DAYS_THRESHOLD}d AND merged): ${suggestPrune.length}`);
  for (const w of suggestPrune) console.log(`  ${w.path} (${w.branch}, ${w.ageDays}d)`);
  console.log('');
  console.log(`Needs decision (dirty or unmerged or unknown): ${needsDecision.length}`);
  for (const w of needsDecision) console.log(`  ${w.path} (${w.branch}, dirty=${w.dirty}, merged=${w.merged})`);

  return { worktrees, suggestPrune, needsDecision };
}

function prune(repoCwd, { yes, limit }) {
  if (!yes) {
    console.error('[worktree-gc] --prune refused: --yes is mandatory.');
    process.exitCode = 1;
    return;
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    console.error('[worktree-gc] --prune refused: --limit N is mandatory (N > 0).');
    process.exitCode = 1;
    return;
  }

  const { worktrees } = report(repoCwd);
  const candidates = worktrees.filter(isSuggestedPrune).slice(0, limit);

  console.log('');
  console.log(`[worktree-gc] pruning ${candidates.length} worktree(s) (limit=${limit})`);
  for (const w of candidates) {
    console.log(`  removing ${w.path} (branch ${w.branch} left intact)`);
    run(['worktree', 'remove', w.path], repoCwd); // never --force
  }
  console.log('[worktree-gc] prune complete. No branches were deleted.');
}

function parseArgs(argv) {
  const args = { mode: 'report', yes: false, limit: null, cwd: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--report') args.mode = 'report';
    else if (a === '--prune') args.mode = 'prune';
    else if (a === '--yes') args.yes = true;
    else if (a === '--limit') { args.limit = Number(argv[i + 1]); i += 1; }
    else if (a.startsWith('--limit=')) args.limit = Number(a.slice('--limit='.length));
    else if (a === '--cwd') { args.cwd = path.resolve(argv[i + 1]); i += 1; }
  }
  return args;
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.mode === 'prune') {
    prune(args.cwd, { yes: args.yes, limit: args.limit });
  } else {
    report(args.cwd);
  }
}

if (require.main === module) {
  main();
}

module.exports = { parsePorcelain, classifyOne, collect, report, prune, isSuggestedPrune, isNeedsDecision, main };
