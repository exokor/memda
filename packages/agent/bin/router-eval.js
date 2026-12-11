#!/usr/bin/env node
'use strict';

// Print the
// router's confusion matrix, and (only onto a COPY) recompute it.
//
//   node packages/agent/bin/router-eval.js [--db <path>] [--json]
//   node packages/agent/bin/router-eval.js --recompute --db <copy-of-brain.db>
//
// The default mode is READ-ONLY, always: the brain file is opened with
// better-sqlite3 {readonly:true, fileMustExist:true} (the bin/memory-usage-report.js pattern, whose
// resolver and opener this reuses) and the row printed is whatever `router.health.v1` holds. The
// CLI writes nothing and never runs PRAGMA, so pointing it at a live brain cannot checkpoint or
// upgrade it.
//
// `--recompute` is the opposite and is therefore fenced: the replay WRITES `router.thresholds.v1`
// and `router.health.v1`, so it refuses to run without an explicit `--db` and refuses a path that
// resolves to this host's live brain. The intended use is a copy —
// `cp <brain>.db /tmp/brain-copy.db && node packages/agent/bin/router-eval.js --recompute --db /tmp/brain-copy.db`.
// To recompute on the live brain, let the daily job (memory/router-calibration.js) do it.

const fs = require('node:fs');
const path = require('node:path');

const { resolvePaths, openReadonly } = require('./memory-usage-report');
const { defaultLiveDataDir } = require('../lib/boot-preflight');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
const {
  HEALTH_KV_KEY, THRESHOLDS_KV_KEY, runRouterCalibration,
} = require('../memory/router-calibration');

const EXIT = Object.freeze({ ok: 0, failure: 1, usage: 2 });

const USAGE = `Usage: node packages/agent/bin/router-eval.js [options]

  --db <path>    brain database to read (default: this host's live brain, read-only)
  --json         print router.health.v1 as JSON instead of a table
  --recompute    replay and WRITE router.thresholds.v1 / router.health.v1; requires --db <copy>
  --help         print this message
`;

function parseArgv(argv = []) {
  const args = { db: null, json: false, recompute: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') args.json = true;
    else if (arg === '--recompute') args.recompute = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--db') {
      index += 1;
      args.db = argv[index] || null;
      if (!args.db) return { error: '--db needs a path' };
    } else if (arg.startsWith('--db=')) args.db = arg.slice('--db='.length) || null;
    else return { error: `unknown argument: ${arg}` };
  }
  return args;
}

/** The kv_store value for `key`, or null; a brain without the table has no such row. */
function readKv(db, key) {
  try {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
    return row ? row.value : null;
  } catch {
    return null; // expected: this file is not a brain (no kv_store table) — report "no health row"
  }
}

/** Write one kv row on THIS handle (the copy's, never the process's own brain). */
function writeKv(db, key, value) {
  db.prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, String(value));
}

function parseJson(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: a kv row that is not JSON is treated as missing rather than crashing the report
  }
}

function fmt(value, digits = 3) {
  if (value == null || !Number.isFinite(Number(value))) return '-';
  return Number(value).toFixed(digits);
}

/**
 * The confusion-style table: one row per label with the kNN operating point next to v1's on the
 * same examples, so the comparison ("health compares kNN vs v1") is
 * read off one screen.
 */
function renderHealthTable(health) {
  if (!health) return 'router.health.v1: no calibration row yet (run the daily job, or --recompute onto a copy)\n';
  const labels = Object.keys(health.examples_by_label || {}).sort();
  const lines = [];
  lines.push(`router.health.v1  at=${health.at || '?'}  window=${health.window_days ?? '?'}d  examples=${health.examples ?? 0}`);
  if (!labels.length) return `${lines.join('\n')}\nno labelled examples in the window\n`;
  lines.push('');
  lines.push('label            n    knn_prec  knn_recall  thr    v1_prec  v1_recall');
  for (const label of labels) {
    const knn = (health.knn || {})[label] || {};
    const v1 = (health.v1 || {})[label] || {};
    lines.push([
      label.padEnd(16),
      String(health.examples_by_label[label] ?? 0).padStart(4),
      fmt(knn.precision).padStart(9),
      fmt(knn.recall).padStart(11),
      fmt(knn.threshold, 2).padStart(6),
      fmt(v1.precision).padStart(8),
      fmt(v1.recall).padStart(9),
    ].join(' '));
  }
  const thresholds = health.thresholds || {};
  lines.push('');
  lines.push(`thresholds: ${Object.keys(thresholds).length ? JSON.stringify(thresholds) : '{} (no label clears the bar)'}`);
  for (const lang of ['cjk', 'other']) {
    const row = (health.by_lang || {})[lang];
    if (!row || !Object.keys(row).length) continue;
    const recall = Object.keys(row).sort().map((label) => `${label}=${fmt(row[label].recall)} (n=${row[label].n})`).join(' ');
    lines.push(`recall[${lang}]: ${recall}`);
  }
  return `${lines.join('\n')}\n`;
}

function resolvePath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p); // expected: a path that does not exist yet cannot alias an existing live file
  }
}

/**
 * Refuse to recompute onto this host's live brain: the replay writes kv rows.
 *
 * Two tests, because a live brain is not always where `--db` would point: the resolved brain FILE
 * itself, and any file under a live/data directory — a path there is live by construction, whether
 * or not its file name matches.
 */
function assertNotLiveBrain(dbPath) {
  const env = process.env;
  const live = resolvePaths({}).brain;
  const dirs = [defaultLiveDataDir(env), resolveCtmDataDir(env)].filter(Boolean).map((dir) => resolvePath(dir));
  const target = resolvePath(dbPath);
  const inside = dirs.find((dir) => target === dir || target.startsWith(dir + path.sep));
  if (!inside && (!live || target !== resolvePath(live))) return;
  const error = new Error(`--recompute refuses this host's live brain (${inside || live}); copy it first, e.g. cp ${inside || live} /tmp/brain-copy.db`);
  error.code = 'ROUTER_EVAL_LIVE_BRAIN';
  throw error;
}

/**
 * Recompute onto the copy at `dbPath`. The embeddings module is wired to the COPY's handle (its own
 * adapter seam, embeddings.js:105-119) so the replay searches the copy and the kv rows land there;
 * nothing here reaches the live brain. `deps.embeddings`/`deps.readVector` are the test seam — a
 * test drives the whole write path with fixtures instead of an embedder.
 */
async function recompute({ dbPath, log = console, embeddings = null, readVector = null }) {
  assertNotLiveBrain(dbPath);
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    let model = embeddings;
    if (!model) {
      model = require('../embeddings');
      await model.init({
        getDb: () => db,
        getKv: (key) => readKv(db, key),
        setKv: (key, value) => writeKv(db, key, value),
        listModelProviders: () => [],
        getModelProviderWithKey: () => null,
        getPreferredModelProviderForType: () => null,
      });
    }
    // The kv store is bound to the COPY's handle: the default store is the process's own brain, and
    // pointing --recompute at a copy must never write the row onto the live one.
    const kvStore = { getKv: (key) => readKv(db, key), setKv: (key, value) => writeKv(db, key, value) };
    const result = await runRouterCalibration({ brainDb: db, embeddings: model, readVector, kvStore, log });
    log.log?.(`router-eval: recompute ${JSON.stringify(result && result.skipped ? { skipped: result.skipped } : { examples: result.examples, thresholds: result.thresholds })}`);
    return result;
  } finally {
    db.close();
  }
}

async function main(argv = process.argv.slice(2), { log = console, embeddings = null, readVector = null } = {}) {
  const args = parseArgv(argv);
  if (args.error) {
    log.error(`router-eval: ${args.error}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (args.help) {
    log.log(USAGE);
    return EXIT.ok;
  }
  if (args.recompute && !args.db) {
    log.error(`router-eval: --recompute writes kv rows, so it needs --db <copy-of-brain.db>\n\n${USAGE}`);
    return EXIT.usage;
  }

  try {
    if (args.recompute) await recompute({ dbPath: args.db, log, embeddings, readVector });
  } catch (err) {
    log.error(`router-eval: ${err && err.message}`);
    return EXIT.failure;
  }

  const dbPath = args.db || resolvePaths({}).brain;
  if (!dbPath) {
    log.error('router-eval: no brain database found (pass --db <path>)');
    return EXIT.failure;
  }
  let db = null;
  try {
    db = openReadonly(dbPath);
  } catch (err) {
    log.error(`router-eval: cannot open ${dbPath}: ${err && err.message}`);
    return EXIT.failure;
  }
  try {
    const health = parseJson(readKv(db, HEALTH_KV_KEY));
    if (args.json) {
      log.log(JSON.stringify({ thresholds: parseJson(readKv(db, THRESHOLDS_KV_KEY)), health }, null, 2));
      return EXIT.ok;
    }
    log.log(renderHealthTable(health));
    return EXIT.ok;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    process.stderr.write(`router-eval: ${err && err.message}\n`);
    process.exitCode = EXIT.failure;
  });
}

module.exports = { EXIT, USAGE, parseArgv, readKv, renderHealthTable, assertNotLiveBrain, recompute, main };
