#!/usr/bin/env node
'use strict';

// The thin CLI over lib/worker-parity-report.js
// so the same-brief A/B is reproducible from the repo. It reads each named transcript, prints one
// aligned text row per transcript (or a JSON array with --json), and never aborts the whole run for
// one bad path — a missing or unreadable transcript becomes an `error` field on its own row.
//
//   node bin/worker-parity-report.js --transcript <path> [--transcript <path> …] [--json]
//
// Exit codes: 0 on success, 2 on bad arguments. No child processes, no timers.

const { analyzeTranscript } = require('../lib/worker-parity-report');

const USAGE = 'usage: worker-parity-report.js --transcript <path> [--transcript <path> …] [--json]';

function parseArgs(argv) {
  const transcripts = [];
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--json') {
      json = true;
    } else if (token === '--transcript') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `--transcript needs a path\n${USAGE}` };
      transcripts.push(value);
      i += 1;
    } else {
      return { error: `unknown argument: ${token}\n${USAGE}` };
    }
  }
  if (transcripts.length === 0) return { error: `at least one --transcript is required\n${USAGE}` };
  return { transcripts, json };
}

async function analyzeOne(file) {
  try {
    const result = await analyzeTranscript(file);
    return { path: file, ...result };
  } catch (error) {
    // REPORT: a bad path is reported on its own row so the remaining transcripts still print.
    return { path: file, error: error && error.code ? `${error.code}: ${error.message}` : String((error && error.message) || error) };
  }
}

function totalCalls(row) {
  let n = 0;
  for (const value of Object.values(row.tool_calls_by_name || {})) n += value;
  return n;
}

function rowOf(row) {
  if (row.error) {
    return { path: row.path, harness: '-', model: '-', error: row.error };
  }
  return {
    path: row.path,
    harness: row.harness,
    model: row.model == null ? '-' : String(row.model),
    calls: String(totalCalls(row)),
    real_edits: String(row.real_edits),
    shell_edits: String(row.shell_edits),
    truncations: String(row.truncations),
    turns: String(row.turns.length),
    narration_only_turns: String(row.narration_only_turns),
    reasoning_items: String(row.reasoning_items),
    permission_denials: String(row.permission_denials),
    error: '',
  };
}

const COLUMNS = ['path', 'harness', 'model', 'calls', 'real_edits', 'shell_edits', 'truncations', 'turns', 'narration_only_turns', 'reasoning_items', 'permission_denials', 'error'];

function renderText(rows) {
  const cells = rows.map(rowOf);
  const widths = COLUMNS.map((col) => Math.max(col.length, ...cells.map((c) => String(c[col] == null ? '' : c[col]).length)));
  const line = (values) => values.map((v, i) => String(v == null ? '' : v).padEnd(widths[i])).join('  ').replace(/\s+$/, '');
  const lines = [line(COLUMNS)];
  for (const cell of cells) lines.push(line(COLUMNS.map((col) => cell[col])));
  return `${lines.join('\n')}\n`;
}

async function main(argv, out = process.stdout) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const rows = [];
  for (const file of parsed.transcripts) rows.push(await analyzeOne(file));
  if (parsed.json) {
    out.write(`${JSON.stringify(rows, null, 2)}\n`);
  } else {
    out.write(renderText(rows));
  }
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    process.stderr.write(`${(error && error.stack) || error}\n`);
    process.exit(1);
  });
}

module.exports = { main, parseArgs, rowOf, renderText };
