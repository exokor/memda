#!/usr/bin/env node
'use strict';

// brand-window-readiness -- the "safe to open" readiness check as a CLI (the program's readiness
// rule). Thin: the rule lives in
// ../lib/brand-window-readiness.js, which this file parses argv for and prints.
//
//   node bin/brand-window-readiness.js [--repo <dir>] [--sha <sha>]
//        [--peers <name>=<level>[,<name>=<level>...]] [--count <n>] [--total <n>] [--record <path>]
//        [--json]
//
// THREE CONDITIONS, ONE DECISION. (a_build) every must-do option-A commit is an ancestor of the
// commit this machine runs. (b_peers) every peer in the pool reports brain migration 113 -- a MEMDA
// brain migration, not a CTM one. (c_rowcount) on a node with more than 1,000,000 `memories` rows,
// the window-open re-measure is done. All three must be ESTABLISHED and PASSING for a ready verdict;
// a condition that cannot be established is a refusal, never a pass.
//
// IT DECIDES; IT NEVER OPENS. There is deliberately no `--open`: this command does not call
// lib/brand-window-control.js#openBrandWindow, does not write the `brand_window` settings row and
// does not set CTM_BRAND_WINDOW. It is READ-ONLY against data.
//
// EXIT CODES
//   0  READY: every condition is established and passing.
//   1  REFUSED: at least one condition failed OR could not be established. The distinction is carried
//      in the report (`established` per condition) and in the refusal lines on stderr, not by
//      inventing a second code -- a caller that must tell "failed" from "could not tell" reads the
//      JSON (`--json`), which always carries all three rows.
//   2  USAGE / BAD INPUT: an unknown flag, a flag with no value, or a value that is not usable.
//
// OUTPUT. A human-readable report goes to stdout; refusal lines and usage go to stderr. `--json`
// prints the module's own result object on stdout instead of the human report (refusals are still
// summarised on stderr).

const {
  checkBrandWindowReadiness,
  formatRefusal,
} = require('../lib/brand-window-readiness');

const TOOL = 'brand-window-readiness';
const EXIT_READY = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;

const USAGE = [
  `usage: ${TOOL} [--repo <dir>] [--sha <sha>] [--peers <name>=<level>[,...]] [--count <n>] [--total <n>] [--record <path>] [--json]`,
  '',
  '  Decides whether the brand window may be turned on for THIS machine. It never turns it on.',
  '',
  '  --repo <dir>    repository root to answer ancestry from (default: this checkout).',
  '  --sha <sha>     the commit this machine runs (default: the build-info/git resolution). A value',
  '                  that is not a 40-hex commit id is refused as "not established", never compared.',
  '  --peers <spec>  the pool, explicitly: an empty string means NO configured peers (which passes,',
  '                  vacuously, by name); otherwise `<name>=<level>[,<name>=<level>...]`. A level that',
  '                  is not an integer reads as unreadable for that peer. Omit to use the default',
  '                  peer source (which cannot establish a pool today).',
  '  --count <n>     this node\'s `memories` row count (the gate count). Omit to read the local Memda',
  '                  proxy /api/memda/stats.',
  '  --total <n>     the all-rows count, reported beside the gate count (default: --count).',
  '  --record <path> the re-measure record to read (default: the machine\'s data dir).',
  '  --json          print the raw result object instead of the human report.',
  '  --help          this text.',
  '',
  'exit: 0 ready | 1 refused (failed or unestablished) | 2 usage / bad input',
].join('\n');

class UsageError extends Error {}

function parseArgs(argv) {
  const out = { repo: undefined, sha: undefined, peers: null, peersGiven: false, count: null, total: null, record: undefined, json: false, help: false };
  const args = Array.isArray(argv) ? argv : [];
  const value = (index, flag) => {
    const next = args[index];
    if (typeof next !== 'string') throw new UsageError(`${flag} needs a value`);
    return next;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--repo') { out.repo = value(i + 1, '--repo'); i += 1; }
    else if (arg.startsWith('--repo=')) out.repo = arg.slice('--repo='.length);
    else if (arg === '--sha') { out.sha = value(i + 1, '--sha'); i += 1; }
    else if (arg.startsWith('--sha=')) out.sha = arg.slice('--sha='.length);
    else if (arg === '--peers') { out.peers = value(i + 1, '--peers'); out.peersGiven = true; i += 1; }
    else if (arg.startsWith('--peers=')) { out.peers = arg.slice('--peers='.length); out.peersGiven = true; }
    else if (arg === '--count') { out.count = parseCount(value(i + 1, '--count'), '--count'); i += 1; }
    else if (arg.startsWith('--count=')) out.count = parseCount(arg.slice('--count='.length), '--count');
    else if (arg === '--total') { out.total = parseCount(value(i + 1, '--total'), '--total'); i += 1; }
    else if (arg.startsWith('--total=')) out.total = parseCount(arg.slice('--total='.length), '--total');
    else if (arg === '--record') { out.record = value(i + 1, '--record'); i += 1; }
    else if (arg.startsWith('--record=')) out.record = arg.slice('--record='.length);
    else throw new UsageError(`unknown argument ${arg}`);
  }
  return out;
}

function parseCount(raw, flag) {
  const n = Number(String(raw).trim());
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${flag} must be a non-negative number`);
  return n;
}

/** `name=level,...` -> peers plus a per-peer level reader. An empty spec is NO configured peers. */
function parsePeerSpec(spec) {
  const peers = [];
  const levels = new Map();
  for (const entry of String(spec).split(',')) {
    const piece = entry.trim();
    if (!piece) continue;
    const eq = piece.indexOf('=');
    const name = (eq === -1 ? piece : piece.slice(0, eq)).trim();
    const rawLevel = eq === -1 ? '' : piece.slice(eq + 1).trim();
    if (!name) throw new UsageError(`--peers entry ${JSON.stringify(piece)} has no name`);
    const level = rawLevel === '' ? Number.NaN : Number(rawLevel);
    peers.push({ name });
    levels.set(name, level);
  }
  return {
    peers,
    levelFor: (peer) => {
      const level = levels.get(peer && peer.name);
      if (!Number.isInteger(level)) {
        return { ok: false, reason: `peer '${(peer && peer.name) || 'unknown'}' reported no integer migration level` };
      }
      return { ok: true, version: level };
    },
  };
}

/** A record reader over one explicit path (the CLI's `--record`); an absent file reads as "no record". */
function recordReaderFor(file) {
  return () => {
    let text;
    try {
      text = require('node:fs').readFileSync(file, 'utf8');
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { ok: true, record: null, file };
      return { ok: false, reason: `the re-measure record at ${file} could not be read (${String((error && error.message) || error)})`, file };
    }
    try {
      return { ok: true, record: JSON.parse(text), file };
    } catch {
      return { ok: false, reason: `the re-measure record at ${file} is not valid JSON`, file }; // expected: a malformed record is reported unreadable, never read as "no record"
    }
  };
}

/** The deps the module is driven with, built only from what the caller actually supplied. */
function depsFromArgs(args) {
  const deps = {};
  if (args.repo !== undefined) deps.repoRoot = args.repo;
  if (args.sha !== undefined) deps.buildSha = args.sha;
  if (args.peersGiven) {
    const spec = parsePeerSpec(args.peers);
    deps.peers = () => ({ ok: true, peers: spec.peers });
    deps.peerMigrationLevel = spec.levelFor;
  }
  if (args.count !== null) {
    deps.memoriesCount = { ok: true, rows: args.count, total: args.total === null ? args.count : args.total };
  } else if (args.total !== null) {
    // --total without --count says nothing about the gate count: refuse loudly rather than guess.
    throw new UsageError('--total needs --count (the gate count) beside it');
  }
  if (args.record !== undefined) {
    deps.readRemeasureRecord = recordReaderFor(args.record);
    deps.remeasureRecordPath = args.record;
  }
  return deps;
}

function writeHumanReport(result, out) {
  out.write(`${TOOL}: ${result.ok ? 'READY' : 'REFUSED'}\n`);
  for (const row of result.conditions) {
    const state = !row.established ? 'NOT ESTABLISHED' : row.ok ? 'pass' : 'FAIL';
    out.write(`  ${row.id}: ${state}${row.detail && row.detail.vacuous ? ' (no peers configured)' : ''}\n`);
  }
}

/** Exit code and streams this bin writes. Returns 0/1/2 -- never throws. */
async function main(argv, io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    err.write(`${TOOL}: ${(error && error.message) || error}\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  if (args.help) {
    out.write(`${USAGE}\n`);
    return EXIT_READY;
  }

  let deps;
  try {
    deps = depsFromArgs(args);
  } catch (error) {
    err.write(`${TOOL}: ${(error && error.message) || error}\n${USAGE}\n`);
    return EXIT_USAGE;
  }

  let result;
  try {
    result = await checkBrandWindowReadiness(deps);
  } catch (error) {
    err.write(`${TOOL}: the readiness check failed to run -- ${(error && error.stack) || error}\n`);
    return EXIT_USAGE;
  }

  if (args.json) out.write(`${JSON.stringify(result, null, 2)}\n`);
  else writeHumanReport(result, out);

  for (const row of result.conditions) {
    for (const refusal of row.refusals) err.write(`refused: ${formatRefusal(row.id, refusal)}\n`);
  }
  return result.ok ? EXIT_READY : EXIT_REFUSED;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      process.stderr.write(`${TOOL}: ${(error && error.stack) || error}\n`);
      process.exitCode = EXIT_USAGE;
    });
}

module.exports = { main, parseArgs, parsePeerSpec, depsFromArgs, USAGE, EXIT_READY, EXIT_REFUSED, EXIT_USAGE };
