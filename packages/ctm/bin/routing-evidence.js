#!/usr/bin/env node
'use strict';

// `routing-evidence.js <verb>` — the CLI. Every verb is named in one table (`COMMANDS`)
// rather than in an if-chain.
//
//   routing-evidence.js import --study-root <dir> [--adapter study|fair-compare] [--db <core.db>] [--dry-run]
//   routing-evidence.js label  --study <id|name> --item <id> --quality ok|gap --note "<text>" [--db <core.db>]
//   routing-evidence.js kappa  --study <id|name> --second-grades <file.json> [--db <core.db>]   # writes
//
// `--db` defaults to `getDataDir()/core.db` (lib/data-dir.js) with a 5 s busy timeout; a test or a
// careful operator passes `--db` explicitly. There is no `--allow-primary` switch (withdrawn).
//
// EXIT CODES: 0 imported / labeled; 2 the study failed header validation (the first 20 refusals are
// printed, one per line, each naming its file and line); 3 the database was busy; 64 the command line
// itself was wrong. Nothing is written on a refusal.
//
// This file names no model, route or provider — every candidate value is an argument or comes out of
// the imported data. No session id is read, printed or stored.

const path = require('node:path');

const { getDataDir } = require('../lib/data-dir');
const { parseStudyDir, ROLES, MAX_REFUSALS, isValidJob } = require('./lib/routing-evidence/study-format');
const { openStore, importStudy, getStudy, listLabels, setLabel, RefusalError, StoreError } = require('./lib/routing-evidence/store');
const { parseFairCompareRun } = require('./lib/routing-evidence/adapter-fair-compare');
const verbs = require('./lib/routing-evidence/verbs');

/** The verbs this build implements, plus the ones later changes add. */
const COMMANDS = Object.freeze(['import', 'label', 'report', 'plan', 'rules', 'kappa']);
/** The verbs this build implements. */
const BUILT_COMMANDS = Object.freeze(['import', 'label', 'report', 'plan', 'rules', 'kappa']);
/** The adapters `import` accepts. */
const ADAPTERS = Object.freeze(['study', 'fair-compare']);
/** The adjudication qualities the `label` verb accepts (an adjudication is ok|gap). */
const ADJUDICATION_QUALITIES = Object.freeze(['ok', 'gap']);

const EXIT_OK = 0;
const EXIT_VALIDATION = 2;
const EXIT_BUSY = 3;
const EXIT_USAGE = 64;

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/routing-evidence.js import --study-root <dir> [--adapter study|fair-compare] [--db <core.db>] [--dry-run]',
    '       node bin/routing-evidence.js label  --study <id|name> --item <id> --quality ok|gap --note "<text>" [--db <core.db>]',
    '       node bin/routing-evidence.js rules  [--role r] [--json] [--margin m] [--db <core.db>]',
    '       node bin/routing-evidence.js report --role r [--job j] [--condition c] [--json] [--margin m] [--db <core.db>]',
    '       node bin/routing-evidence.js plan   --role r --job j --condition c --candidates m1,m2 [--margin m] [--stage-share s] [--json] [--db <core.db>]',
    '       node bin/routing-evidence.js kappa  --study <id|name> --second-grades <file.json> [--json] [--db <core.db>]',
    '  --study-root <dir>   a routing-study/1 directory, or a fair-compare run root (--adapter fair-compare)',
    '  --adapter <a>        study (default) | fair-compare',
    '  --db <path>          the sqlite file to write (default: <dataDir>/core.db)',
    '  --dry-run            report what an import would add and write nothing',
    '  fair-compare extras: --role <r> --job <j> --condition k=v[,k=v] --incumbent <model> [--incumbent-route <r>] [--hidden-root <dir>]',
    '  --study <id|name>    the study a label belongs to (id, or name for its latest revision)',
    '  --item <id>          the item to adjudicate',
    '  --quality <q>        ok | gap — the only thing that moves an item out of suspect',
    '  --note "<text>"      the adjudication note, stored as the label reason',
    '  rules/report/plan read <dataDir>/routing-evidence.config.json for role margins and floors',
    '  --candidates m1,m2   plan: the model ids to price, incumbent first',
    '  --second-grades <f>  kappa: a JSON array of {item, model, grade} — a second blind grader\'s labels',
    '                       for rows the study already graded (grade is right|partly|wrong|harmful);',
    '                       refused when it covers < 20% of the study\'s graded findings',
    'exit: 0 imported/labeled/printed/kappa written; 2 validation error (first 20 refusals) or a bare-rate study; 3 db busy; 64 usage',
  ].join('\n');
}

/** `--flag value` / boolean `--flag` parsing; unknown flags are a usage error. */
function parseArgs(argv) {
  const BOOLEAN = new Set(['dry-run', 'json', 'help']);
  const parsed = { command: argv[0] && !argv[0].startsWith('-') ? argv[0] : null };
  for (let i = parsed.command ? 1 : 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const name = (eq === -1 ? arg.slice(2) : arg.slice(2, eq));
    const key = name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (BOOLEAN.has(name)) {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      parsed[key] = true;
      continue;
    }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || value === '') throw new UsageError(`--${name} needs a value`);
    parsed[key] = value;
  }
  return parsed;
}

/** `k=v,k=v` → a flat string map. */
function parseCondition(text) {
  const out = {};
  for (const pair of String(text).split(',')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new UsageError(`--condition entries must look like k=v (got ${pair})`);
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/** The `--db` default. */
function defaultDbPath() {
  return path.join(getDataDir(), 'core.db');
}

/** Print at most the first 20 refusals, one per line, each naming its file and line. */
function renderRefusals(refusals) {
  return refusals.slice(0, MAX_REFUSALS)
    .map((r) => `  ${r.file}:${r.line}: ${r.reason}`)
    .join('\n');
}

/** `import`. */
function runImport(parsed, out, err) {
  if (!parsed.studyRoot) throw new UsageError('--study-root is required');
  const adapter = parsed.adapter || 'study';
  if (!ADAPTERS.includes(adapter)) throw new UsageError(`--adapter must be one of ${ADAPTERS.join('|')}`);

  let bundle;
  if (adapter === 'fair-compare') {
    const role = parsed.role || 'lead';
    if (!ROLES.includes(role)) throw new UsageError(`--role must be one of ${ROLES.join('|')}`);
    if (!parsed.job || !isValidJob(role, parsed.job)) throw new UsageError('--job is required (a cell for lead/reviewer, class=<task_class> for worker)');
    if (!parsed.incumbent) throw new UsageError('--incumbent is required');
    bundle = parseFairCompareRun({
      runRoot: parsed.studyRoot,
      hiddenRoot: parsed.hiddenRoot || undefined,
      role,
      job: parsed.job,
      condition: parsed.condition ? parseCondition(parsed.condition) : {},
      incumbent: { model: parsed.incumbent, route: parsed.incumbentRoute || '' },
    });
  } else {
    bundle = parseStudyDir(parsed.studyRoot);
  }

  if (bundle.refusals.length || !bundle.study) {
    err.write(`routing-evidence: ${bundle.refusals.length} validation error(s) in ${parsed.studyRoot}\n`);
    err.write(`${renderRefusals(bundle.refusals)}\n`);
    return EXIT_VALIDATION;
  }

  const db = openStore(parsed.db || defaultDbPath());
  try {
    const result = importStudy(db, bundle, { dryRun: Boolean(parsed.dryRun) });
    out.write(`${parsed.dryRun ? 'dry-run: ' : ''}added ${result.added}, skipped ${result.skipped}, suspect ${result.suspect.length}\n`);
    return EXIT_OK;
  } finally {
    db.close();
  }
}

/** `label`: the adjudication that moves an item out of `suspect`. */
function runLabel(parsed, out) {
  if (!parsed.study) throw new UsageError('--study is required');
  if (!parsed.item) throw new UsageError('--item is required');
  if (!parsed.quality) throw new UsageError(`--quality must be one of ${ADJUDICATION_QUALITIES.join('|')}`);
  if (!ADJUDICATION_QUALITIES.includes(parsed.quality)) throw new UsageError(`--quality must be one of ${ADJUDICATION_QUALITIES.join('|')}`);

  const db = openStore(parsed.db || defaultDbPath());
  try {
    const study = getStudy(db, parsed.study);
    if (!study) throw new StoreError(`no study ${parsed.study}`, 'unknown_study');
    const row = setLabel(db, { studyId: study.id, itemId: parsed.item, quality: parsed.quality, note: parsed.note || '' });
    out.write(`${study.name} ${row.item_id}: ${row.label_quality} (adjudicated)\n`);
    return EXIT_OK;
  } finally {
    db.close();
  }
}

async function main(argv, io = {}) {
  const out = io.out || process.stdout;
  const err = io.err || process.stderr;
  let parsed;
  try {
    parsed = parseArgs(argv || []);
  } catch (error) {
    if (error instanceof UsageError) { err.write(`routing-evidence: ${error.message}\n${usage()}\n`); return EXIT_USAGE; }
    throw error;
  }
  if (parsed.help) { out.write(`${usage()}\n`); return EXIT_OK; }

  try {
    if (!parsed.command) throw new UsageError('a command is required');
    if (!COMMANDS.includes(parsed.command)) throw new UsageError(`unknown command ${parsed.command}`);
    if (!BUILT_COMMANDS.includes(parsed.command)) throw new UsageError(`${parsed.command} is not built yet`);
    if (parsed.command === 'import') return runImport(parsed, out, err);
    if (parsed.command === 'label') return runLabel(parsed, out);
    if (parsed.command === 'rules') return verbs.runRules(parsed, out, err);
    if (parsed.command === 'report') return verbs.runReport(parsed, out, err);
    if (parsed.command === 'kappa') return verbs.runKappa(parsed, out, err);
    return verbs.runPlan(parsed, out, err);
  } catch (error) {
    if (error instanceof UsageError || error instanceof TypeError) {
      err.write(`routing-evidence: ${(error && error.message) || error}\n${usage()}\n`);
      return EXIT_USAGE;
    }
    if (error instanceof RefusalError) {
      err.write(`routing-evidence: study refused\n${renderRefusals(error.refusals)}\n`);
      return EXIT_VALIDATION;
    }
    if (error instanceof StoreError) {
      err.write(`routing-evidence: ${error.message}\n`);
      return EXIT_VALIDATION;
    }
    if (error && String(error.code || '').startsWith('SQLITE_BUSY')) {
      err.write(`routing-evidence: database busy (${error.code})\n`);
      return EXIT_BUSY;
    }
    if (error && String(error.code || '').startsWith('SQLITE_')) {
      err.write(`routing-evidence: ${error.message}\n`);
      return EXIT_VALIDATION;
    }
    // REPORT: an unexpected failure is reported to stderr and answered with exit 1
    err.write(`routing-evidence: ${error && error.stack ? error.stack : error}\n`);
    return 1;
  }
}

module.exports = {
  main,
  parseArgs,
  parseCondition,
  renderRefusals,
  usage,
  UsageError,
  COMMANDS,
  BUILT_COMMANDS,
  ADAPTERS,
  EXIT_OK,
  EXIT_VALIDATION,
  EXIT_BUSY,
  EXIT_USAGE,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`routing-evidence: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  });
}
