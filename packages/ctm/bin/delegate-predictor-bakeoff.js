#!/usr/bin/env node
'use strict';

// the OFFLINE PREDICTOR BAKE-OFF. It answers one question — can a model of
// a single delegation's own facts predict whether that delegation succeeded — and it answers
// it with four arms on one time split:
//
//   A  base rates per task_class (the floor every other arm must beat)
//   B  logistic regression by IRLS, plain Node
//   D  the SAME d -> 16 -> 1 network arm C is asked for, trained here by Adam
// C weight-space: a writer model writes directly, with train-only metric
//      read-backs (the post's protocol), and the run audited under the run directory
//
// CONTRACT. Reads the brain READ-ONLY (`new DatabaseSync(path, { readOnly: true })` — the
// SQLite "mode=ro" open) and writes nothing but stdout and the run directory under
// `$XDG_STATE_HOME/ctm-memda/bakeoff/<runId>/` (fallback `~/.local/state/ctm-memda/...`).
// Exits 0 for a closed gate and for an undefined (single-class) fit — those are ANSWERS;
// 2 is a usage error. Nothing here routes or grades anything: `adopt` is always
// false and is printed as a fact.
//
// Arm C spends money (one writer call per round, K+1 rounds), so it is OFF by default and
// refuses to start without an explicit `--writer`.
//
// usage:
//   node bin/delegate-predictor-bakeoff.js --brain <path> [--target label|grade]
//        [--since-days 90] [--min-rows N] [--force] [--arms A,B,D] [--writer codex-exec:<model>]
//        [--writer cmd:<shell command>] [--forward-passes K] [--seed S] [--json]

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

// The writer child never inherits the caller's shell env: PATH is rebuilt from an allow-list
// and the credential knobs are stripped (the repo's one sandbox-CLI env builder — the same
// require that sanctions a real-CLI spawn in this tree).
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');

const features = require('../lib/predictor/features');
const logistic = require('../lib/predictor/logistic');
const metrics = require('../lib/predictor/metrics');
const mlp = require('../lib/predictor/mlp');
const weightSpace = require('../lib/predictor/weight-space-arm');

const DEFAULT_SINCE_DAYS = 90;
const DEFAULT_FORWARD_PASSES = 10;
const MAX_FORWARD_PASSES = 50;
const DEFAULT_SEED = 7;
const ROUND_TIMEOUT_MS = 600000;
// The post's writer, printed in the refusal message: arm C must be asked for explicitly.
const POST_WRITER = 'codex-exec:gpt-6-astra';
const DEFAULT_ARMS = Object.freeze(['A', 'B', 'D']);
const TRAIN_FRACTION = 0.6;
const VAL_FRACTION = 0.2;
const GATE_DEFAULTS = Object.freeze({
  label: Object.freeze({ rows: 300, perClass: 30 }),
  grade: Object.freeze({ rows: 200, perClass: 20 }),
});
const ADOPT_RULE = 'beats A by >= 0.05 AUC on two consecutive weekly runs AND AUC >= 0.70; nothing routes or grades on it this round';
const TEMPLATE_PATH = path.join(__dirname, '..', 'lib', 'predictor', 'weight-space-arm.md');
// codex `exec --json` item types that ARE a tool or command execution (the repo's canonical
// set, packages/agent/agent-runners/codex.js:23, plus the two shapes the older projection layer
// already had to read).
const CODEX_TOOL_ITEM_TYPES = Object.freeze(new Set([
  'command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'local_shell_call', 'custom_tool_call',
]));
// The columns the feature extractor wants; a brain predating one reads NULL in its place.
const ROW_COLUMNS = Object.freeze([
  'id', 'seq', 'created_at', 'label', 'landed', 'grade_json', 'facts_json', 'verdict_json',
  'task_class', 'task_size', 'task_risk', 'worker_profile', 'generation',
  'report_chars', 'report_citation_rows', 'touched_paths_n', 'worker_spend_usd',
]);

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/delegate-predictor-bakeoff.js --brain <path> [--target label|grade]',
    '         [--since-days 90] [--min-rows N] [--force] [--arms A,B,D]',
    '         [--writer codex-exec:<model> | --writer cmd:<shell command>]',
    '         [--forward-passes 10] [--seed 7] [--json]',
    '',
    '  Always exits 0 except for a usage error (2). Arm C is off by default and requires',
    `  an explicit --writer; the post's writer is ${POST_WRITER} (each round is an external`,
    `  model call, up to ${MAX_FORWARD_PASSES} rounds, ${ROUND_TIMEOUT_MS / 1000} s timeout each).`,
  ].join('\n');
}

function costWarning() {
  return [
    'refusing to run arm C without an explicit --writer (no silent model spend).',
    `Pass --writer codex-exec:gpt-6-astra to use the post's writer, or --writer cmd:<command> for your own.`,
    `Arm C makes one writer call per round: --forward-passes + 1 rounds, 600 s timeout each.`,
  ].join('\n');
}

function positiveInt(value, flag) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${flag} needs a non-negative integer, got "${value}"`);
  return n;
}

function parseArms(value) {
  const arms = String(value).split(',').map((arm) => arm.trim().toUpperCase()).filter(Boolean);
  if (!arms.length) throw new UsageError('--arms needs at least one of A,B,C,D');
  for (const arm of arms) {
    if (!['A', 'B', 'C', 'D'].includes(arm)) throw new UsageError(`--arms: unknown arm "${arm}" (A,B,C,D)`);
  }
  return [...new Set(arms)].sort();
}

function parseWriter(value) {
  const spec = String(value);
  if (spec.startsWith('codex-exec:')) {
    const model = spec.slice('codex-exec:'.length).trim();
    if (!model) throw new UsageError('--writer codex-exec:<model> needs a model id');
    return { kind: 'codex-exec', model };
  }
  if (spec.startsWith('cmd:')) {
    const command = spec.slice('cmd:'.length).trim();
    if (!command) throw new UsageError('--writer cmd:<shell command> needs a command');
    return { kind: 'cmd', command };
  }
  throw new UsageError(`--writer must be codex-exec:<model> or cmd:<command>, got "${spec}"`);
}

function parseArgs(argv) {
  const args = {
    brain: null,
    target: 'label',
    sinceDays: DEFAULT_SINCE_DAYS,
    minRows: null,
    force: false,
    arms: [...DEFAULT_ARMS],
    writer: null,
    forwardPasses: DEFAULT_FORWARD_PASSES,
    seed: DEFAULT_SEED,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new UsageError(`${flag} needs a value`);
      return next;
    };
    if (flag === '--brain') args.brain = value();
    else if (flag === '--target') {
      const target = value();
      if (target !== 'label' && target !== 'grade') throw new UsageError(`--target must be label or grade, got "${target}"`);
      args.target = target;
    } else if (flag === '--since-days') args.sinceDays = positiveInt(value(), flag);
    else if (flag === '--min-rows') args.minRows = positiveInt(value(), flag);
    else if (flag === '--force') args.force = true;
    else if (flag === '--arms') args.arms = parseArms(value());
    else if (flag === '--writer') args.writer = value();
    else if (flag === '--forward-passes') {
      const passes = positiveInt(value(), flag);
      if (passes > MAX_FORWARD_PASSES) throw new UsageError(`--forward-passes must be <= ${MAX_FORWARD_PASSES}`);
      args.forwardPasses = passes;
    } else if (flag === '--seed') args.seed = positiveInt(value(), flag);
    else if (flag === '--json') args.json = true;
    else throw new UsageError(`unknown argument "${flag}"`);
  }
  if (!args.brain) throw new UsageError('--brain <path> is required');
  if (args.arms.includes('C') && !args.writer) throw new UsageError(costWarning());
  args.writerSpec = args.writer ? parseWriter(args.writer) : null;
  return args;
}

/** A brain path that is not a readable file is a caller mistake: exit 2, not a crash. */
function assertBrainReadable(brainPath) {
  let stats;
  try {
    stats = fs.statSync(brainPath);
  } catch {
    throw new UsageError(`--brain ${brainPath} does not exist`);
  }
  if (!stats.isFile()) throw new UsageError(`--brain ${brainPath} is not a file`);
}

// --- brain read ------------------------------------------------------------------

// The ONLY way this tool opens the brain: `readOnly: true` becomes SQLite `mode=ro`, so no
// journal, WAL or `-shm` side file can appear next to the live brain and no write can land.
const OPEN_OPTIONS = Object.freeze({ readOnly: true });

/** Read the delegate rows of the window. Returns null when the brain has no such table. */
function readDelegateRows(brainPath, sinceDays) {
  const db = new DatabaseSync(brainPath, OPEN_OPTIONS);
  try {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='helper_outcomes'").get();
    if (!exists) return [];
    const present = new Set(db.prepare('PRAGMA table_info(helper_outcomes)').all().map((row) => row.name));
    const select = ROW_COLUMNS.map((column) => (present.has(column) ? column : `NULL AS ${column}`)).join(', ');
    return db.prepare(
      `SELECT ${select} FROM helper_outcomes
        WHERE kind = 'delegate' AND created_at >= datetime('now', ?)
        ORDER BY created_at ASC, seq ASC`,
    ).all(`-${sinceDays} days`);
  } finally {
    db.close();
  }
}

function eligibleRows(rows, target) {
  const labelled = [];
  for (const row of rows) {
    const y = features.targetOf(row, target);
    if (y === null) continue;
    labelled.push({ row, y });
  }
  return labelled;
}

function gateCounts(labelled) {
  let pos = 0;
  let neg = 0;
  for (const entry of labelled) (entry.y === 1 ? pos++ : neg++);
  return { rows: labelled.length, pos, neg };
}

function gateOpen(counts, need) {
  return counts.rows >= need.rows && counts.pos >= need.pos && counts.neg >= need.neg;
}

function closedReason(counts, need, target) {
  const parts = [
    `eligible rows ${counts.rows}/${need.rows}, positives ${counts.pos}/${need.pos}, negatives ${counts.neg}/${need.neg}`,
  ];
  if (target === 'label' && counts.pos === 0) {
    // the cause is the scheduler's equal-lane/equal-priority name
    // tie-break, not restarts. helper-rules-probe sits behind two always-due
    // sub-tick pollers in the size-1 maintenance pool, so it never gets the
    // slot;
    // least-recently-run tie-break fixes that, and the live check for
    // the first real run is kv helper_rules.last_daily_tick.
    parts.push('positives are 0 because no delegate row has reached `accepted` and none is landed: the daily facts refresh is starved in the scheduler by the equal-lane/priority name tie-break behind the size-1 maintenance pool\'s always-due sub-tick pollers — not by restarts — so no row has yet been observed as accepted (gate 300/30)');
  }
  return parts.join('; ');
}

// --- split ----------------------------------------------------------------------

function splitRows(labelled) {
  const n = labelled.length;
  const nTrain = Math.max(1, Math.floor(n * TRAIN_FRACTION));
  const nVal = Math.max(1, Math.floor(n * VAL_FRACTION));
  const train = labelled.slice(0, nTrain);
  const val = labelled.slice(nTrain, Math.min(n, nTrain + nVal));
  const test = labelled.slice(nTrain + nVal);
  return { train, val, test };
}

// --- arms A / B / D -------------------------------------------------------------

/** Arm A: the train positive rate of the row's task_class, global rate as fallback. */
function armA(trainViews, trainY, testViews) {
  const global = trainY.length ? trainY.reduce((a, b) => a + b, 0) / trainY.length : 0.5;
  const byClass = new Map();
  const totals = new Map();
  for (let i = 0; i < trainViews.length; i++) {
    const key = trainViews[i].taskClass || '(none)';
    byClass.set(key, (byClass.get(key) || 0) + trainY[i]);
    totals.set(key, (totals.get(key) || 0) + 1);
  }
  return testViews.map((view) => {
    const key = view.taskClass || '(none)';
    const n = totals.get(key) || 0;
    return n ? byClass.get(key) / n : global;
  });
}

function armB(trainX, trainY, testX) {
  const fitted = logistic.fit(trainX, trainY);
  return { probs: logistic.predict(testX, fitted.weights), meta: { iterations: fitted.iterations, converged: fitted.converged } };
}

function armD(trainX, trainY, valX, valY, testX, seed) {
  const fitted = mlp.train(trainX, trainY, { Xval: valX, yval: valY, seed });
  return { probs: mlp.predict(fitted.params, testX), meta: { steps: fitted.steps, stopped: fitted.stopped, best_step: fitted.bestStep } };
}

// --- arm C ---------------------------------------------------------------------

/** Run one child to completion: prompt on stdin, stdout collected, 600 s default timeout. */
function runChild(file, argv, { prompt, cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`writer timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (code !== 0) reject(new Error(`writer exited ${code}: ${err.trim().slice(0, 400)}`));
      else resolve({ stdout: out, stderr: err });
    });
    child.stdin.end(String(prompt));
  });
}

/** The codex `exec --json` argv. Read-only sandbox: no writes; network is denied by that mode. */
function codexArgv(model) {
  return [
    'exec', '--model', String(model), '--skip-git-repo-check', '--ephemeral', '--json',
    '--ignore-user-config', '-c', 'sandbox_workspace_write.network_access=false',
    '-s', 'read-only', '-',
  ];
}

/** Split a codex JSONL stream into the final agent message and the tool events it shows. */
function parseCodexStream(stdout) {
  const toolTypes = new Set();
  let message = null;
  let sawJson = false;
  for (const line of String(stdout).split('\n')) {
    const text = line.trim();
    if (!text) continue;
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      continue; // HANDLE: codex prints occasional non-JSON notices; they carry no event.
    }
    sawJson = true;
    const item = event && event.item;
    if (item && CODEX_TOOL_ITEM_TYPES.has(item.type)) toolTypes.add(item.type);
    if (event && event.type === 'item.completed' && item && item.type === 'agent_message' && typeof item.text === 'string') {
      message = item.text;
    }
  }
  if (!sawJson) {
    return {
      text: String(stdout),
      tool_free: null,
      reason: 'codex stdout was not JSONL, so tool or command execution events are not observable',
      tool_types: [],
    };
  }
  return {
    text: message === null ? '' : message,
    tool_free: toolTypes.size === 0,
    reason: toolTypes.size === 0 ? null : `codex reported tool items: ${[...toolTypes].join(', ')}`,
    tool_types: [...toolTypes],
  };
}

/**
 * One writer: `codex-exec:<model>` spawns `codex exec ...` (cwd = the run directory), and
 * `cmd:<command>` runs the command with the prompt on stdin. Both return
 * `{ text, tool_free, tool_free_reason, argv, file }`.
 */
function makeWriter(spec, { runDir, env }) {
  if (spec.kind === 'codex-exec') {
    const argv = codexArgv(spec.model);
    return {
      file: 'codex',
      argv,
      async run(prompt) {
        const { stdout } = await runChild('codex', argv, { prompt, cwd: runDir, env, timeoutMs: ROUND_TIMEOUT_MS });
        const parsed = parseCodexStream(stdout);
        return { text: parsed.text, tool_free: parsed.tool_free, tool_free_reason: parsed.reason, tool_types: parsed.tool_types };
      },
    };
  }
  const argv = ['-c', spec.command];
  return {
    file: '/bin/sh',
    argv,
    async run(prompt) {
      const { stdout } = await runChild('/bin/sh', argv, { prompt, cwd: runDir, env, timeoutMs: ROUND_TIMEOUT_MS });
      return {
        text: stdout,
        tool_free: null,
        tool_free_reason: 'the cmd: writer is an opaque shell command; tool or command execution is not observable',
        tool_types: [],
      };
    },
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

async function runArmC({ args, runDir, names, schema, train, val, test, env }) {
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');
  const trainCsv = features.toCsv(names, train.X, train.y);
  const writer = makeWriter(args.writerSpec, { runDir, env });
  const observations = [];
  let calls = 0;
  // A runaway writer (one that never answers) cannot loop forever: the arm makes exactly
  // forwardPasses + 1 calls, and any extra call is refused rather than paid for.
  const write = async (prompt) => {
    calls += 1;
    if (calls > args.forwardPasses + 1) throw new Error('arm C called the writer more than forward-passes + 1 times');
    const result = await writer.run(prompt);
    observations[calls - 1] = result;
    return result.text;
  };
  const record = (event) => {
    const name = `round-${pad2(event.round)}`;
    if (event.kind === 'prompt') fs.writeFileSync(path.join(runDir, `${name}.prompt.txt`), event.text);
    else if (event.kind === 'reply') fs.writeFileSync(path.join(runDir, `${name}.reply.txt`), event.text);
    else fs.writeFileSync(path.join(runDir, `${name}.json`), `${JSON.stringify(event.record, null, 2)}\n`);
  };
  const result = await weightSpace.runWeightSpaceArm({
    template,
    d: names.length,
    schema,
    trainCsv,
    trainX: train.X,
    trainY: train.y,
    valX: val.X,
    valY: val.y,
    forwardPasses: args.forwardPasses,
    write,
    record,
  });
  const toolStates = observations.filter(Boolean).map((observation) => observation.tool_free);
  const toolFree = toolStates.length === 0 ? null : toolStates.every((state) => state === true) ? true : toolStates.some((state) => state === false) ? false : null;
  const toolFreeReason = observations.find((observation) => observation && observation.tool_free_reason)?.tool_free_reason || null;
  const meta = armCMeta({ writerSpec: args.writer, forwardPasses: args.forwardPasses }, result, toolFree);
  const armC = result.weights
    ? { ...scoreArm(mlp.predict(result.weights, test.X), test.y, args, {}), ...meta }
    : { auc: null, brier: null, logloss: null, not_fitted: 'no round produced valid weights', ...meta };
  fs.writeFileSync(path.join(runDir, 'writer.json'), `${JSON.stringify({
    writer: args.writer,
    kind: args.writerSpec.kind,
    file: writer.file,
    argv: writer.argv,
    cwd: runDir,
    // The writer's sandbox state (gh-disabled dir, tripwire log) lives INSIDE the run
    // directory: the env builder would otherwise mkdtemp under os.tmpdir(), which would be a
    // write outside "stdout and the run directory".
    env_state_dir: runDir,
    sandbox: args.writerSpec.kind === 'codex-exec' ? 'read-only (codex exec --sandbox read-only)' : null,
    timeout_ms: ROUND_TIMEOUT_MS,
  }, null, 2)}\n`);
  return {
    armC,
    audit: {
      run: path.basename(runDir),
      target: args.target,
      writer: args.writer,
      argv: [writer.file, ...writer.argv],
      cwd: runDir,
      env_state_dir: runDir,
      forward_passes: args.forwardPasses,
      rounds_total: result.rounds.length,
      rounds_failed: result.rounds_failed,
      best_round: result.best ? result.best.round : null,
      weights_sha256: result.weights_sha256,
      tool_free: toolFree,
      tool_free_reason: toolFreeReason,
      tool_types: [...new Set(observations.flatMap((observation) => (observation && observation.tool_types) || []))],
      rounds: result.rounds.map((round) => ({
        round: round.round,
        ok: round.ok,
        error: round.error,
        weights_sha256: round.weights_sha256,
        train: round.train,
        val_logloss: round.val_logloss,
      })),
    },
  };
}

function armCMeta({ writerSpec, forwardPasses }, result, toolFree) {
  return {
    writer: writerSpec,
    forward_passes: forwardPasses,
    best_round: result.best ? result.best.round : null,
    rounds_failed: result.rounds_failed,
    weights_sha256: result.weights_sha256,
    tool_free: toolFree,
  };
}

// --- output --------------------------------------------------------------------

function armLine(letter, result) {
  const parts = [`${letter}  auc=${fmt(result.auc)} brier=${fmt(result.brier)} logloss=${fmt(result.logloss)}`];
  if (typeof result.steps === 'number') parts.push(`steps=${result.steps}`);
  if (result.writer) parts.push(`writer=${result.writer}`);
  if (typeof result.forward_passes === 'number') parts.push(`forward_passes=${result.forward_passes}`);
  if (typeof result.best_round === 'number' || result.best_round === null) parts.push(`best_round=${result.best_round}`);
  if (typeof result.rounds_failed === 'number') parts.push(`rounds_failed=${result.rounds_failed}`);
  if (result.weights_sha256) parts.push(`sha=${result.weights_sha256.slice(0, 12)}`);
  if (result.tool_free !== undefined) parts.push(`tool_free=${String(result.tool_free)}`);
  return parts.join(' ');
}

function fmt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(4) : 'n/a';
}

function emitText(lines) {
  for (const line of lines) process.stdout.write(`${line}\n`);
}

function emit(output, { json }) {
  if (json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

// --- main ---------------------------------------------------------------------

async function main(argv) {
  const args = parseArgs(argv);
  assertBrainReadable(args.brain);
  const rows = readDelegateRows(args.brain, args.sinceDays);
  const labelled = eligibleRows(rows, args.target);
  const counts = gateCounts(labelled);
  const defaults = GATE_DEFAULTS[args.target];
  const need = { rows: args.minRows === null ? defaults.rows : args.minRows, pos: defaults.perClass, neg: defaults.perClass };
  const open = gateOpen(counts, need);
  if (!open && !args.force) {
    const output = { gate: 'closed', target: args.target, eligible: counts, need, reason: closedReason(counts, need, args.target) };
    if (args.json) emit(output, { json: true });
    else emitText([`gate=closed target=${args.target} rows=${counts.rows} pos=${counts.pos} neg=${counts.neg} — ${output.reason}`]);
    return 0;
  }
  if (counts.pos < 2 || counts.neg < 2) {
    const output = {
      gate: open ? 'open' : 'closed',
      target: args.target,
      underpowered: true,
      eligible: counts,
      need,
      reason: `AUC is undefined with fewer than 2 rows in a class (pos=${counts.pos}, neg=${counts.neg}); nothing was fitted`,
    };
    if (args.json) emit(output, { json: true });
    else emitText([`gate=${output.gate} target=${args.target} — ${output.reason}`]);
    return 0;
  }
  const underpowered = !open;
  return runBakeoff({ args, labelled, counts, need, underpowered });
}

async function runBakeoff({ args, labelled, counts, need, underpowered }) {
  const split = splitRows(labelled);
  const matrix = features.buildMatrix(labelled.map((entry) => entry.row), { target: args.target });
  const views = labelled.map((entry) => features.rowView(entry.row));
  const names = matrix.names;
  const d = names.length;
  const nTrain = split.train.length;
  const nVal = split.val.length;
  const stats = features.standardisationStats(matrix.X.slice(0, nTrain));
  const X = features.standardise(matrix.X, stats);
  const trainX = X.slice(0, nTrain);
  const valX = X.slice(nTrain, nTrain + nVal);
  const testX = X.slice(nTrain + nVal);
  const trainY = matrix.y.slice(0, nTrain);
  const valY = matrix.y.slice(nTrain, nTrain + nVal);
  const testY = matrix.y.slice(nTrain + nVal);
  const runId = `${stamp()}-${args.target}-s${args.seed}`;
  const runDir = path.join(stateRoot(), 'ctm-memda', 'bakeoff', runId);
  fs.mkdirSync(runDir, { recursive: true });

  const arms = {};
  if (args.arms.includes('A')) {
    arms.A = scoreArm(armA(views.slice(0, nTrain), trainY, views.slice(nTrain + nVal)), testY, args, {});
  }
  if (args.arms.includes('B')) {
    const result = armB(trainX, trainY, testX);
    arms.B = scoreArm(result.probs, testY, args, result.meta);
  }
  if (args.arms.includes('D')) {
    const result = armD(trainX, trainY, valX, valY, testX, args.seed);
    arms.D = scoreArm(result.probs, testY, args, result.meta);
  }
  let audit = null;
  if (args.arms.includes('C')) {
    audit = await runArmC({
      args,
      runDir,
      names,
      schema: schemaFor(args.target),
      train: { X: trainX, y: trainY },
      val: { X: valX, y: valY },
      test: { X: testX, y: testY },
      // `stateDir: runDir` keeps every byte the sandbox env builder would otherwise place
      // under os.tmpdir() inside the run directory.
      env: buildSandboxCliEnv({ baseEnv: process.env, stateDir: runDir }),
    });
    arms.C = audit.armC;
  }
  const output = {
    runId,
    target: args.target,
    gate: underpowered ? 'closed' : 'open',
    underpowered,
    eligible: counts,
    need,
    split: { train: nTrain, val: nVal, test: testY.length },
    features: d,
    arms,
    winner_vs_A: winnerVsA(arms),
    adopt: false,
    adopt_rule: ADOPT_RULE,
  };
  fs.writeFileSync(path.join(runDir, 'run.json'), `${JSON.stringify(output, null, 2)}\n`);
  if (audit) fs.writeFileSync(path.join(runDir, 'audit.json'), `${JSON.stringify(audit.audit, null, 2)}\n`);
  if (args.json) emit(output, { json: true });
  else printText(output, runDir);
  return 0;
}

function schemaFor(target) {
  const indices = features.featureIndices(target);
  return indices.map((index) => features.FEATURE_SCHEMA[index]);
}

function scoreArm(probs, testY, args, meta) {
  const scored = metrics.scoreAll(probs, testY);
  const out = {
    auc: scored.auc,
    brier: scored.brier,
    logloss: scored.logloss,
    accuracy: scored.accuracy,
    confusion: scored.confusion,
    ...meta,
  };
  if (args.force) out.ci = metrics.ciBundle(probs, testY, { seed: args.seed });
  return out;
}

function winnerVsA(arms) {
  if (!arms.A || typeof arms.A.auc !== 'number') return { winner: null, auc_delta: null, threshold: 0.05, note: 'no comparable A' };
  let winner = null;
  for (const letter of ['B', 'D', 'C']) {
    const arm = arms[letter];
    if (!arm || typeof arm.auc !== 'number') continue;
    if (!winner || arm.auc > arms[winner].auc) winner = letter;
  }
  if (!winner) return { winner: null, auc_delta: null, threshold: 0.05, note: 'no comparable arm' };
  return {
    winner,
    auc_delta: Math.round((arms[winner].auc - arms.A.auc) * 1e6) / 1e6,
    threshold: 0.05,
    auc_floor: 0.7,
    note: 'single run; requires two consecutive weekly runs above the floor to adopt',
  };
}

function printText(output, runDir) {
  const lines = [
    `bakeoff run=${output.runId} target=${output.target} gate=${output.gate} underpowered=${output.underpowered}`,
    `eligible rows=${output.eligible.rows} pos=${output.eligible.pos} neg=${output.eligible.neg} (need rows>=${output.need.rows} pos>=${output.need.pos} neg>=${output.need.neg})`,
    `split train=${output.split.train} val=${output.split.val} test=${output.split.test} features=${output.features}`,
  ];
  for (const letter of ['A', 'B', 'C', 'D']) {
    if (output.arms[letter]) lines.push(armLine(letter, output.arms[letter]));
  }
  const winner = output.winner_vs_A;
  lines.push(`winner_vs_A: ${winner.winner || 'none'} ${winner.auc_delta === null ? '' : `${winner.auc_delta >= 0 ? '+' : ''}${winner.auc_delta}`} (threshold ${winner.threshold}, floor ${winner.auc_floor || 'n/a'}) adopt=${output.adopt}`);
  lines.push(`run directory: ${runDir}`);
  emitText(lines);
}

function stateRoot() {
  const configured = typeof process.env.XDG_STATE_HOME === 'string' ? process.env.XDG_STATE_HOME.trim() : '';
  return configured || path.join(os.homedir(), '.local', 'state');
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      if (error instanceof UsageError) {
        process.stderr.write(`${error.message}\n\n${usage()}\n`);
        process.exitCode = 2;
        return;
      }
      process.stderr.write(`bakeoff failed: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = { OPEN_OPTIONS, main, parseArgs, parseCodexStream, codexArgv, splitRows, gateOpen, closedReason, stateRoot };
