#!/usr/bin/env node
'use strict';

// The TREE-KEYED gate dedupe — "never gate the same tree twice".
//
// "A gate request for a tree that already has a PASS proof or a gate in flight joins that run
// (keyed by tree hash, the queue's `verdicts/<tree>.json` key) instead of starting another." The
// three same-commit gates of are the local pre-commit hook, `tools/box-gate.sh` on the box, and
// the landing queue's train gate; all three ask this file first, and the first two also record the
// run they started so the next asker can see it.
//
// Two stores are read, both already owned by other modules:
//
//   PROOF   `<git-common-dir>/landing/verdicts/<tree>.json` (the legacy tree-keyed store, written by
//           packages/ctm/lib/landing/gate.js) and `<tree>.<planBaseTree>.json` (the pair-keyed
//           store of packages/ctm/lib/landing/proof.js). Only `verdict: "PASS"` is a proof;
//           when a gates hash is supplied, a record carrying a different one is not a proof either
//           (of the landing design: changing `gates` invalidates every proof).
//
//   RUN     `<runs-root>/<runId>/run.json` — `{runId, tree, tip, branch, host, pid, startedAtMs,
//           endedAtMs, verdict}`, written by `record` below and called by tools/box-gate.sh. A record
//           with no `endedAtMs` whose `pid` is alive is a gate IN FLIGHT for that tree.
//
// Verbs:
//   check  --git-dir <d> --tree <t> [--gates-hash <h>] [--wait-ms N] [--runs-root <d>] [--json]
//          exits 0 (`join_proof`/`join_run`: the caller must NOT gate again) or 1 (`proceed`: no
//          proof and no live in-flight run, so the caller gates as usual). 2 is a usage error.
//   record --dir <runDir> | --runs-root <d> --run-id <id>
//          --tree <t> --tip <sha> --branch <b> --host <h> [--pid N] [--started-at-ms N]
//          [--ended-at-ms N] [--verdict PASS|FAIL|INCONCLUSIVE]
//          writes/updates `<runDir>/run.json` (merge, never clobber) and prints its path.
//
// ADVISORY, like every other record call site in this repo: a store that cannot be read is "no
// proof, no run" (the caller gates, which is the safe direction), and a record that cannot be
// written never changes a gate's verdict.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RUNS_DIRNAME = 'gate-runs';
const RUN_RECORD_FILENAME = 'run.json';
/** Poll step while waiting for an in-flight run to end. */
const POLL_MS = 250;
/** Default bound for a `check --wait-ms` that is not given (0: look, never wait). */
const DEFAULT_WAIT_MS = 0;
const VERDICTS = new Set(['PASS', 'FAIL', 'INCONCLUSIVE']);

const DECISION_JOIN_PROOF = 'join_proof';
const DECISION_JOIN_RUN = 'join_run';
const DECISION_PROCEED = 'proceed';

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** `${XDG_STATE_HOME:-$HOME/.local/state}/ctm-memda/gate-runs` — tools/gate-run-record.js's root. */
function runsRootFor(options = {}) {
  if (nonEmpty(options.runsRoot)) return path.resolve(String(options.runsRoot).trim());
  const source = options.env && typeof options.env === 'object' ? options.env : process.env;
  const explicit = nonEmpty(source.XDG_STATE_HOME) ? String(source.XDG_STATE_HOME).trim() : '';
  const base = explicit || path.join(nonEmpty(source.HOME) ? String(source.HOME) : os.homedir(), '.local', 'state');
  return path.join(base, 'ctm-memda', RUNS_DIRNAME);
}

/** `<git-common-dir>/landing/verdicts` — the landing queue's proof stores. */
function verdictsDirFor(gitDir) {
  return path.join(String(gitDir || ''), 'landing', 'verdicts');
}

function readJsonSafe(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch (error) {
    /* expected: absent, torn or foreign JSON is a cache miss, never a failure */
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* expected: ESRCH for a dead run; EPERM means the pid exists but is another user's */
    return Boolean(error && error.code === 'EPERM');
  }
}

/**
 * The PASS proof for this exact tree, or null. Both layouts count (`<tree>.json` legacy,
 * `<tree>.<planBaseTree>.json` pair-keyed); `.tmp` staging files never do.
 */
function readProofForTree(verdictsDir, tree, gatesHash) {
  if (!nonEmpty(tree)) return null;
  let names = [];
  try {
    names = fs.readdirSync(verdictsDir).sort();
  } catch (error) {
    /* expected: nothing has ever been proved in this repository — an empty store */
    return null;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    if (name !== `${tree}.json` && !name.startsWith(`${tree}.`)) continue;
    const file = path.join(verdictsDir, name);
    const raw = readJsonSafe(file);
    if (!raw || raw.tree !== tree) continue;
    if (nonEmpty(gatesHash) && nonEmpty(raw.gatesHash) && raw.gatesHash !== gatesHash) continue;
    if (raw.verdict !== 'PASS') continue;
    return { path: file, record: raw };
  }
  return null;
}

/** Every readable run record under the runs root, newest directory first. */
function listRunRecords(runsRoot) {
  let entries = [];
  try {
    entries = fs.readdirSync(runsRoot, { withFileTypes: true });
  } catch (error) {
    /* expected: no gate has ever run on this machine — an empty store */
    return [];
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = path.join(runsRoot, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = Math.round(fs.statSync(dir).mtimeMs);
      } catch (error) {
        /* expected: the directory was pruned between readdir and stat — sort it last */
        mtimeMs = 0;
      }
      return { dir, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const records = [];
  for (const { dir } of dirs) {
    const record = readJsonSafe(path.join(dir, RUN_RECORD_FILENAME));
    if (record) records.push({ dir, record });
  }
  return records;
}

/** The first run for `tree` that has no `endedAtMs` and whose owner pid is alive, or null. */
function findInflightRun(runsRoot, tree) {
  if (!nonEmpty(tree)) return null;
  for (const entry of listRunRecords(runsRoot)) {
    const record = entry.record;
    if (record.tree !== tree) continue;
    if (record.endedAtMs) continue;
    if (!isPidAlive(record.pid)) continue;
    return entry;
  }
  return null;
}

function sleepMs(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, Math.max(1, Math.round(ms)));
}

function readRunRecord(dir) {
  return readJsonSafe(path.join(dir, RUN_RECORD_FILENAME));
}

/**
 * The whole decision. Pure except for the two stores it reads, and `sleep`/`now` are injected
 * so the in-flight wait is unit-testable without real time passing.
 *
 * @returns {{decision:string, tree:string, proofPath:string|null, runId:string|null, runDir:string|null,
 *   verdict:string|null, waitedMs:number, reason:string|null}}
 */
function checkJoin(options = {}) {
  const tree = nonEmpty(options.tree) ? String(options.tree).trim() : '';
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sleep = typeof options.sleep === 'function' ? options.sleep : sleepMs;
  const write = typeof options.write === 'function' ? options.write : (line) => process.stdout.write(line);
  const waitMs = Number.isFinite(Number(options.waitMs)) ? Math.max(0, Math.round(Number(options.waitMs))) : DEFAULT_WAIT_MS;
  const base = { tree, proofPath: null, runId: null, runDir: null, verdict: null, waitedMs: 0, reason: null };

  const proof = readProofForTree(verdictsDirFor(options.gitDir), tree, options.gatesHash);
  if (proof) {
    return { ...base, decision: DECISION_JOIN_PROOF, proofPath: proof.path, verdict: 'PASS', reason: 'proof_exists' };
  }

  const inflight = findInflightRun(runsRootFor(options), tree);
  if (!inflight) return { ...base, decision: DECISION_PROCEED, reason: 'no_proof_no_run' };

  const startedAtMs = now();
  write(`[gate-dedupe] a gate for tree ${tree} is in flight (run ${inflight.record.runId}); waiting up to ${waitMs}ms\n`);
  for (;;) {
    const record = readRunRecord(inflight.dir) || inflight.record;
    const waitedMs = now() - startedAtMs;
    if (record.endedAtMs) {
      const verdict = nonEmpty(record.verdict) ? String(record.verdict) : 'FAIL';
      if (verdict === 'PASS') {
        return {
          ...base,
          decision: DECISION_JOIN_RUN,
          runId: record.runId || null,
          runDir: inflight.dir,
          verdict,
          waitedMs,
          reason: 'run_passed',
        };
      }
      // A non-PASS verdict is this run's verdict, not ours to adopt: the tree is gated again, and
      // the caller's own gate is what the commit is blocked or allowed by.
      return { ...base, decision: DECISION_PROCEED, runId: record.runId || null, runDir: inflight.dir, verdict, waitedMs, reason: 'run_not_pass' };
    }
    if (!isPidAlive(record.pid)) {
      return { ...base, decision: DECISION_PROCEED, runId: record.runId || null, runDir: inflight.dir, waitedMs, reason: 'run_owner_gone' };
    }
    if (waitedMs >= waitMs) {
      return { ...base, decision: DECISION_PROCEED, runId: record.runId || null, runDir: inflight.dir, waitedMs, reason: 'wait_timeout' };
    }
    sleep(Math.min(POLL_MS, Math.max(1, waitMs - waitedMs)));
  }
}

/** The record file for a run: an explicit `--dir`, else `<runs-root>/<runId>`. */
function runDirFor(options = {}) {
  if (nonEmpty(options.dir)) return path.resolve(String(options.dir).trim());
  const runId = nonEmpty(options.runId) ? String(options.runId).trim() : '';
  if (!runId) throw new Error('gate-dedupe: record needs --dir <runDir> or --runs-root + --run-id');
  if (runId.includes('/') || runId.includes('\\') || runId === '.' || runId === '..') {
    throw new Error(`gate-dedupe: refusing a run id that is a path: ${JSON.stringify(runId)}`);
  }
  return path.join(runsRootFor(options), runId);
}

/**
 * Write (or update) the run record for one gate run. Merges into an existing record, so
 * `record ... --verdict PASS --ended-at-ms <ms>` finishes a run started by an earlier call.
 *
 * @returns {string} the record path
 */
function recordRun(options = {}) {
  const dir = runDirFor(options);
  const existing = readRunRecord(dir) || {};
  const runId = nonEmpty(options.runId) ? String(options.runId).trim() : String(existing.runId || path.basename(dir));
  const endedAtMs = Number(options.endedAtMs);
  const verdict = nonEmpty(options.verdict) ? String(options.verdict).trim() : '';
  if (verdict && !VERDICTS.has(verdict)) throw new Error(`gate-dedupe: unknown verdict ${JSON.stringify(verdict)}`);
  const record = {
    runId,
    tree: nonEmpty(options.tree) ? String(options.tree).trim() : String(existing.tree || ''),
    tip: nonEmpty(options.tip) ? String(options.tip).trim() : String(existing.tip || ''),
    branch: nonEmpty(options.branch) ? String(options.branch).trim() : String(existing.branch || ''),
    host: nonEmpty(options.host) ? String(options.host).trim() : String(existing.host || ''),
    pid: Number.isInteger(options.pid) && options.pid > 0 ? options.pid : (existing.pid || process.ppid),
    startedAtMs: Number.isFinite(Number(options.startedAtMs))
      ? Number(options.startedAtMs)
      : (Number.isFinite(Number(existing.startedAtMs)) ? Number(existing.startedAtMs) : Date.now()),
    endedAtMs: Number.isFinite(endedAtMs) ? endedAtMs : (existing.endedAtMs || null),
    verdict: verdict || existing.verdict || null,
  };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, RUN_RECORD_FILENAME);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

function parseArgs(argv) {
  const out = { unknown: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = index + 1 < argv.length ? argv[index + 1] : '';
    switch (arg) {
      case '--git-dir': out.gitDir = value; index += 1; break;
      case '--tree': out.tree = value; index += 1; break;
      case '--gates-hash': out.gatesHash = value; index += 1; break;
      case '--wait-ms': out.waitMs = Number(value); index += 1; break;
      case '--runs-root': out.runsRoot = value; index += 1; break;
      case '--dir': out.dir = value; index += 1; break;
      case '--run-id': out.runId = value; index += 1; break;
      case '--tip': out.tip = value; index += 1; break;
      case '--branch': out.branch = value; index += 1; break;
      case '--host': out.host = value; index += 1; break;
      case '--pid': out.pid = Number(value); index += 1; break;
      case '--started-at-ms': out.startedAtMs = Number(value); index += 1; break;
      case '--ended-at-ms': out.endedAtMs = Number(value); index += 1; break;
      case '--verdict': out.verdict = value; index += 1; break;
      case '--json': out.json = true; break;
      default: out.unknown = arg; break;
    }
  }
  return out;
}

function renderDecision(result) {
  return [
    `decision=${result.decision}`,
    `tree=${result.tree}`,
    `proof_path=${result.proofPath || ''}`,
    `run_id=${result.runId || ''}`,
    `run_dir=${result.runDir || ''}`,
    `verdict=${result.verdict || ''}`,
    `reason=${result.reason || ''}`,
    `waited_ms=${result.waitedMs}`,
    '',
  ].join('\n');
}

function main(argv) {
  const op = argv[0];
  const args = parseArgs(argv.slice(1));
  if (args.unknown) {
    process.stderr.write(`[gate-dedupe] unknown argument: ${args.unknown}\n`);
    return 2;
  }
  if (op === 'check') {
    if (!nonEmpty(args.gitDir) || !nonEmpty(args.tree)) {
      process.stderr.write('[gate-dedupe] check requires --git-dir <d> and --tree <t>\n');
      return 2;
    }
    const result = checkJoin(args);
    process.stdout.write(args.json ? `${JSON.stringify(result)}\n` : renderDecision(result));
    return result.decision === DECISION_PROCEED ? 1 : 0;
  }
  if (op === 'record') {
    let file = '';
    try {
      file = recordRun(args);
    } catch (error) {
      // REPORT: a record the caller cannot write is a usage/config error, never a silent no-op --
      // the hook and box-gate read a non-zero exit as "no record", so it must be loud here.
      process.stderr.write(`[gate-dedupe] ${(error && error.message) || error}\n`);
      return 2;
    }
    process.stdout.write(args.json ? `${JSON.stringify({ op, file })}\n` : `${file}\n`);
    return 0;
  }
  const runId = nonEmpty(args.runId) ? String(args.runId).trim() : '';
  if (op === 'show') {
    const records = nonEmpty(args.dir)
      ? [{ dir: runDirFor(args), record: readRunRecord(runDirFor(args)) }]
      : listRunRecords(runsRootFor(args)).filter((entry) => !runId || entry.record.runId === runId);
    process.stdout.write(args.json
      ? `${JSON.stringify(records)}\n`
      : `${records.filter((entry) => entry.record).map((entry) => JSON.stringify(entry.record)).join('\n')}${records.length ? '\n' : ''}`);
    return 0;
  }
  process.stderr.write('usage: gate-dedupe.js <check|record|show> [--git-dir d] [--tree t] [--gates-hash h] [--wait-ms n] [--runs-root d] [--dir d] [--run-id id] [--verdict v] [--json]\n');
  return 2;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = {
  RUNS_DIRNAME, RUN_RECORD_FILENAME, POLL_MS, DEFAULT_WAIT_MS, VERDICTS,
  DECISION_JOIN_PROOF, DECISION_JOIN_RUN, DECISION_PROCEED,
  runsRootFor, verdictsDirFor, readProofForTree, listRunRecords, findInflightRun,
  checkJoin, recordRun, runDirFor, renderDecision, main,
};
