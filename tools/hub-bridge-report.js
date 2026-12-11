#!/usr/bin/env node
'use strict';

// The read-only hub-bridge report.
//
// A DIRECT host<->host data path is deferred until data shows hosts need each other while the
// hub is gone. This script is the "look at the data" half of it: it counts the
// `exec` rows labelled `ssh` in the hub audit (the ssh-through-the-hub hops the relay is meant to
// replace), the `relay.*` rows the hub actually carried, and the hub-link down intervals the
// host recorded in `hub-link-events.jsonl`.
//
// It is READ-ONLY, uses Node builtins only, opens no socket and writes nothing.
//
//   node tools/hub-bridge-report.js [--data-dir DIR] [--since 7d|24h|<ms>] [--json]
//
// A missing audit file prints "no audit file" and exits 0.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const AUDIT_FILE = 'hub-bridge-audit.jsonl';
const LINK_EVENTS_FILE = 'hub-link-events.jsonl';
const DEFAULT_SINCE_MS = 7 * DAY_MS;

/**
 * The default data dir, matching packages/ctm/lib/data-dir.js's precedence exactly
 * (CTM_DATA_DIR -> MEMDA_DATA_DIR -> <home>/.memda/data). The script requires no project module,
 * so the rule is restated here — it is the one place that must never drift.
 */
function defaultDataDir(env = process.env) {
  const override = env.CTM_DATA_DIR || env.MEMDA_DATA_DIR;
  if (override) return path.resolve(override);
  return path.resolve(os.homedir(), '.memda', 'data');
}

/** `24h` / `7d` / `90m` / a bare millisecond count -> ms, or NaN when unparseable. */
function parseSince(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return NaN;
  const match = text.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i);
  if (!match) return NaN;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return NaN;
  const unit = (match[2] || 'ms').toLowerCase();
  const scale = { ms: 1, s: 1000, m: 60 * 1000, h: HOUR_MS, d: DAY_MS }[unit];
  return amount * scale;
}

/** Parse argv (no dependency, no hidden flag). Returns `{ opts }` or `{ error }`. */
function parseArgs(argv) {
  const opts = { dataDir: '', sinceMs: DEFAULT_SINCE_MS, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--data-dir') {
      opts.dataDir = String(argv[i + 1] || '');
      i += 1;
    } else if (arg === '--since') {
      const sinceMs = parseSince(argv[i + 1]);
      if (!Number.isFinite(sinceMs)) return { error: `--since expects 24h | 7d | <ms>, got '${argv[i + 1]}'` };
      opts.sinceMs = sinceMs;
      i += 1;
    } else {
      return { error: `unknown argument '${arg}'` };
    }
  }
  return { opts };
}

/** Every line of one generation, parsed; a torn/unparseable line is skipped, never surfaced. */
function readRows(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return []; // expected: a missing generation contributes no rows
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let row = null;
    try {
      row = JSON.parse(line);
    } catch {
      continue; // expected: a torn last line (or a hand-broken one) is skipped
    }
    if (row && typeof row === 'object') rows.push(row);
  }
  return rows;
}

/**
 * The audit rows in the window, `.1` first then the current file (the store's own order). Returns
 * `null` when NEITHER generation exists — the caller prints "no audit file".
 */
function readAuditRows(dataDir, windowStart) {
  const current = path.join(dataDir, AUDIT_FILE);
  const rotated = `${current}.1`;
  const present = fs.existsSync(current) || fs.existsSync(rotated);
  if (!present) return null;
  const rows = [];
  for (const file of [rotated, current]) {
    for (const row of readRows(file)) {
      const at = Number(row.at);
      if (Number.isFinite(at) && at < windowStart) continue;
      rows.push(row);
    }
  }
  return rows;
}

/**
 * (a) `exec` rows grouped machineId -> label, plus the `ssh` count. The label is only the command's
 * FIRST TOKEN (lib/hub-bridge-access.js `argsLabel`), so an `ssh` row is a LOWER BOUND: a hop
 * spelled `bash -c 'ssh …'`, an `env ssh …` or a full path to ssh is not counted.
 * (b) `relay.*` rows grouped machineId -> target (the display name the caller typed).
 */
function summarizeAudit(rows) {
  const exec = { rows: 0, sshRows: 0, byMachine: {} };
  const relay = { rows: 0, byMachine: {} };
  const bump = (table, machine, key) => {
    const forMachine = table[machine] || (table[machine] = {});
    forMachine[key] = (forMachine[key] || 0) + 1;
  };
  for (const row of rows) {
    const op = String(row.op || '');
    const machine = String(row.machineId || '') || '(unknown)';
    if (op === 'exec') {
      const label = String(row.label || '') || '(no label)';
      exec.rows += 1;
      if (label === 'ssh') exec.sshRows += 1;
      bump(exec.byMachine, machine, label);
    } else if (op.startsWith('relay.')) {
      const target = String(row.target || '') || '(unknown)';
      relay.rows += 1;
      bump(relay.byMachine, machine, target);
    }
  }
  return { exec, relay };
}

/** The transitions in the events file's current generation (newest generation only), file order. */
function readLinkEvents(dataDir) {
  const file = path.join(dataDir, LINK_EVENTS_FILE);
  if (!fs.existsSync(file)) return null;
  const events = [];
  for (const row of readRows(file)) {
    const at = Number(row.at);
    if (!Number.isFinite(at)) continue;
    events.push({ at, kind: String(row.kind || '') });
  }
  return events;
}

/** (c) Down intervals in the window, paired down -> next up; an interval open at `now` runs to now. */
function summarizeLinkEvents(events, windowStart, now) {
  const summary = { present: events !== null, up: 0, down: 0, downMs: 0, intervals: [] };
  if (!events) return summary;
  let openAt = null;
  for (const event of events) {
    if (event.at < windowStart) {
      if (event.kind === 'down') openAt = windowStart;
      else if (event.kind === 'up') openAt = null;
      continue;
    }
    if (event.kind === 'down') {
      summary.down += 1;
      openAt = event.at;
    } else if (event.kind === 'up') {
      summary.up += 1;
      if (openAt !== null) {
        const ms = Math.max(0, event.at - openAt);
        summary.intervals.push({ from: openAt, to: event.at, ms });
        summary.downMs += ms;
        openAt = null;
      }
    }
  }
  if (openAt !== null) {
    const ms = Math.max(0, now - openAt);
    summary.intervals.push({ from: openAt, to: null, ms });
    summary.downMs += ms;
  }
  return summary;
}

/** Seconds with one decimal, for the text report. */
function seconds(ms) {
  return `${(Number(ms || 0) / 1000).toFixed(1)}s`;
}

/** `1 row` / `3 rows`. */
function count(value, word) {
  const n = Number(value) || 0;
  return `${n} ${n === 1 ? word : `${word}s`}`;
}

function renderText(report) {
  const lines = [];
  lines.push(`hub-bridge report — data dir ${report.dataDir}`);
  lines.push(`window: last ${seconds(report.sinceMs)} (since ${new Date(report.windowStart).toISOString()})`);
  lines.push('');

  const { exec, relay } = report.audit;
  lines.push(`exec rows by machine x label — label is the command's FIRST TOKEN, so an 'ssh' row is a LOWER BOUND on ssh-through-the-hub hops (${exec.sshRows} of ${count(exec.rows, 'row')})`);
  const execMachines = Object.keys(exec.byMachine).sort();
  if (!execMachines.length) {
    lines.push('  (no exec rows in the window)');
  } else {
    for (const machine of execMachines) {
      const labels = exec.byMachine[machine];
      const total = Object.values(labels).reduce((sum, n) => sum + n, 0);
      lines.push(`  ${machine}  (${count(total, 'row')})`);
      for (const label of Object.keys(labels).sort((a, b) => labels[b] - labels[a] || a.localeCompare(b))) {
        const highlight = label === 'ssh' ? '   <== ssh (lower bound)' : '';
        lines.push(`    ${label}  ${labels[label]}${highlight}`);
      }
    }
  }
  lines.push('');

  lines.push(`relay.* rows by machine -> target (${count(relay.rows, 'row')})`);
  const relayMachines = Object.keys(relay.byMachine).sort();
  if (!relayMachines.length) {
    lines.push('  (no relay rows in the window)');
  } else {
    for (const machine of relayMachines) {
      for (const target of Object.keys(relay.byMachine[machine]).sort()) {
        lines.push(`  ${machine} -> ${target}: ${relay.byMachine[machine][target]}`);
      }
    }
  }
  lines.push('');

  const link = report.linkEvents;
  if (!link.present) {
    lines.push('hub-link down intervals: no hub-link-events file (no hub link recorded on this box)');
  } else {
    lines.push(`hub-link down intervals in the window: ${link.intervals.length} (total down time ${seconds(link.downMs)})`);
    for (const interval of link.intervals) {
      const to = interval.to === null ? 'open (still down)' : new Date(interval.to).toISOString();
      lines.push(`  ${new Date(interval.from).toISOString()} -> ${to}  (${seconds(interval.ms)})`);
    }
  }
  return lines.join('\n');
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`hub-bridge-report: ${parsed.error}\n`);
    process.stderr.write('usage: node tools/hub-bridge-report.js [--data-dir DIR] [--since 7d|24h|<ms>] [--json]\n');
    return 2;
  }
  const { dataDir, sinceMs, json } = parsed.opts;
  const dir = path.resolve(dataDir || defaultDataDir());
  const now = Date.now();
  const windowStart = now - sinceMs;
  const rows = readAuditRows(dir, windowStart);
  if (rows === null) {
    process.stdout.write(`no audit file (${path.join(dir, AUDIT_FILE)})\n`);
    return 0;
  }
  const { exec, relay } = summarizeAudit(rows);
  const linkEvents = summarizeLinkEvents(readLinkEvents(dir), windowStart, now);
  const report = { dataDir: dir, generatedAt: now, sinceMs, windowStart, audit: { exec, relay }, linkEvents };
  if (json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  } else {
    process.stdout.write(`${renderText(report)}\n`);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { defaultDataDir, parseSince, parseArgs, summarizeAudit, summarizeLinkEvents, renderText, main };
