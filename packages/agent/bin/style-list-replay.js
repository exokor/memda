#!/usr/bin/env node
'use strict';

// Replay every hand-written list of writing rules over the owner's own text and print, per
// list, the number of TEXTS it matches and that share for four populations:
//
//   owner chat                the newest `--limit` message_sent rows (source 'slack')
//   owner email               every email_sent row
//   agent side of edit pairs  metadata.neutral of writing_pair rows whose metadata.origin is
//                             'edit' or 'correction'
//   writing_exemplar          every example kept from drafts
//
//   node packages/agent/bin/style-list-replay.js --brain <brain.db> [--limit 2000] [--json]
//
// THE LISTS ARE IMPORTED, NEVER RE-TYPED: `LISTS` below holds the very objects their source
// modules export, so a re-typed copy fails packages/agent/tests/writing-inventory.test.js. A name whose
// module does not export it today is simply absent from `LISTS` — this script never edits those
// modules (it does not own them) and never spells a list of its own.
//
// Absent today, each still a private const in its own module (the export it would need):
//   lib/writing-check.js     NOT_ONLY_PATTERN (covered here through the exported AI_ISM_PATTERNS,
//                            whose last entry IS that object), APPENDIX_HEAD_RE, DISPUTE_ALTERNATIVES
//   lib/writing-metrics.js   WARM_PHRASES
//
// READ-ONLY: the brain is opened through bin/memory-usage-report.js's exported
// `openReadonly` — `{readonly:true, fileMustExist:true, timeout:0}`, the bin/router-eval.js pattern
// — and no PRAGMA is run, so the file's bytes never move. The opener lives in the CLI, not in
// lib/writing-inventory.js, which only reads through the handle it is given (that module must not
// appear on the stabilization registry's sqlite-writer surface list). NO ROW TEXT IS PRINTED:
// counts, list names and shares only.
//
// Exit 0 normally; 2 when the arguments are wrong (a missing --brain, a bad --limit).

const { openReadonly } = require('./memory-usage-report');
const {
  replayLists,
  renderReplayText,
  DEFAULT_CHAT_LIMIT,
} = require('../lib/writing-inventory');
const writingCheck = require('../lib/writing-check');
const writingMetrics = require('../lib/writing-metrics');
const writingPack = require('../memory/writing-pack');

const EXIT = { ok: 0, usage: 2 };
const USAGE = 'usage: node packages/agent/bin/style-list-replay.js --brain <brain.db> [--limit 2000] [--json]';

/**
 * The lists, each taken from the module that owns it. `take` skips only an export that does not
 * exist (reported, with the export it needs) — it never substitutes a literal.
 */
function buildLists(sources = { check: writingCheck, metrics: writingMetrics, pack: writingPack }) {
  const lists = {};
  const take = (name, value) => {
    if (value !== undefined && value !== null) lists[name] = value;
  };
  // packages/agent/lib/writing-check.js
  take('AI_ISMS', sources.check.AI_ISMS);
  take('CHATTER_RE', sources.check.CHATTER_RE);
  // NOT_ONLY_PATTERN is not exported by name; AI_ISM_PATTERNS carries it as its last entry, so the
  // pattern is replayed without this script spelling it (the name is listed in the header comment).
  take('AI_ISM_PATTERNS', sources.check.AI_ISM_PATTERNS);
  take('NOT_ONLY_PATTERN', sources.check.NOT_ONLY_PATTERN);
  take('APPENDIX_RULE_RE', sources.check.APPENDIX_RULE_RE);
  take('APPENDIX_HEAD_RE', sources.check.APPENDIX_HEAD_RE);
  take('DISPUTE_ALTERNATIVES', sources.check.DISPUTE_ALTERNATIVES);
  // packages/agent/lib/writing-metrics.js (the warm lexicon: words + phrases + emoji)
  take('WARM_WORDS', sources.metrics.WARM_WORDS);
  take('WARM_PHRASES', sources.metrics.WARM_PHRASES);
  take('WARM_EMOJI', sources.metrics.WARM_EMOJI);
  // packages/agent/memory/writing-pack.js
  take('GENRE_KEYWORDS', sources.pack.GENRE_KEYWORDS);
  return lists;
}

const LISTS = buildLists();

function fail(message) {
  process.stderr.write(`style-list-replay: ${message}\n\n${USAGE}\n`);
  process.exit(EXIT.usage);
}

function parseArgs(argv) {
  const options = { brain: '', limit: DEFAULT_CHAT_LIMIT, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--json') { options.json = true; continue; }
    if (arg === '--brain' || arg === '--limit') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) fail(`${arg} needs a value`);
      if (arg === '--brain') options.brain = value;
      else {
        options.limit = Number(value);
        if (!Number.isInteger(options.limit) || options.limit <= 0) fail(`--limit must be a positive integer (got ${value})`);
      }
      i += 1;
      continue;
    }
    fail(`unknown argument ${arg}`);
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (!options.brain) fail('--brain is required');

  let db;
  try {
    db = openReadonly(options.brain);
  } catch (error) {
    fail(`cannot open --brain ${options.brain} read-only (${error && error.message})`);
  }
  try {
    const replay = replayLists(db, { lists: LISTS, limit: options.limit });
    process.stdout.write(options.json ? `${JSON.stringify(replay, null, 2)}\n` : renderReplayText(replay));
  } finally {
    db.close();
  }
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    // REPORT: the run failed as a whole (I/O, a broken handle); the message is the whole result.
    process.stderr.write(`style-list-replay: ${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
  }
}

module.exports = { LISTS, buildLists, main, parseArgs };
