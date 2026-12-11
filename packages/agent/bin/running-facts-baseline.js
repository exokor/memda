#!/usr/bin/env node
'use strict';

// The READ-ONLY running-facts baseline CLI.
//
//   node packages/agent/bin/running-facts-baseline.js [--days N] [--json] [--brain <path>]
//
// WHY IT EXISTS. Before "running facts" ships, this measures the baseline it will be judged against.
// The scoped metrics were (hub_* calls that ended unreachable, per day and per machine, with
// elapsed ms) and (distinct sessions per day that hit one for the same machine). A read-only
// survey found the store cannot answer either: the tool-call ledger records no target machine and no
// caller session, and a hub_unreachable refusal is thrown so its named code never reaches a row. The
// lead therefore re-scoped this report to the two PROXIES that already exist, with NO recording or
// schema change (the finding itself is the deliverable — see lib/running-facts-baseline.js and
// the running-facts baseline):
//
//   1. memory-read fan-out leg (proxy)   — memory_read_member_outcomes rows whose `code` is one of
//      hub_unreachable / machine_unreachable / member_deadline / population_read_timeout, per day and
//      per member: calls and mean ms.
//   2. hub tool errors, any cause (proxy) — mcp_tool_outcomes rows for `hub_%` with outcome 'error',
//      per tool per day: calls and mean ms.
//   3. the unmeasured dimensions           — per-machine hub_* failures, the specific unreachable code
//      on hub_* errors, and sessions per day, each named with its field-level reason.
//
// READ-ONLY, ALWAYS. The brain is opened strictly read-only ({readonly:true, fileMustExist:true,
// timeout:0} — the bin/agent-memory-audit.js options, inlined below rather than imported from
// bin/memory-usage-report.js so this command stays off that file's import graph, see openReadonly),
// no PRAGMA is ever run, and every query is a SELECT. A missing database, a missing table or a failed
// query degrades exactly ONE section to `{unavailable: <reason>}`; it is never a throw, and never a
// write. Exit 0 covers every degraded section (a malformed flag is the only usage error, exit 2).
//
// The report contains counts, tool/member ids and outcome codes already stored in those tables. It
// NEVER reads memory content. The pure functions live in lib/running-facts-baseline.js; this file
// only parses flags, resolves the brain path, opens it read-only and prints.

const fs = require('node:fs');
const path = require('node:path');

const { defaultLiveDataDir } = require('../lib/boot-preflight');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
const { BRAIN_DB_FILENAME } = require('../lib/live-data-role-guard');
const baseline = require('../lib/running-facts-baseline');

/**
 * Open an existing SQLite file strictly read-only. Deliberately INLINE: this script does not
 * `require('./memory-usage-report')` (a reach hub — tools/test-reach-lint.js's hubFilesOver25Pct), so
 * the four options are copied here verbatim from bin/memory-usage-report.js's `openReadonly`, which is
 * itself the bin/agent-memory-audit.js pattern. A missing file throws (fileMustExist).
 */
function openReadonly(dbPath) {
  const Database = require('better-sqlite3');
  return new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 0 });
}

/**
 * The brain path this run will read: the explicit `--brain` value when given (as-is, so a caller can
 * hand it a fixture), otherwise the FIRST existing candidate under the live/data dirs, otherwise null
 * (which every section reports as `unavailable: 'missing'`). The two dirs come from the existing
 * resolvers rather than a literal layout, exactly like bin/memory-usage-report.js.
 */
function resolveBrainPath(explicit, env = process.env) {
  if (explicit) return explicit;
  const candidates = [
    path.join(defaultLiveDataDir(env), BRAIN_DB_FILENAME),
    path.join(resolveCtmDataDir(env), BRAIN_DB_FILENAME),
  ];
  for (const candidate of candidates) {
    let stat = null;
    try {
      stat = fs.statSync(candidate);
    } catch {
      stat = null; // expected: an absent candidate is simply skipped — the next one may exist
    }
    if (stat && stat.isFile() && stat.size > 0) return candidate;
  }
  return null;
}

async function main(argv = process.argv.slice(2), io = { out: process.stdout, err: process.stderr }, deps = {}) {
  let opts;
  try {
    opts = baseline.parseArgv(argv);
  } catch (error) {
    // expected: a malformed flag is a usage error, never a partial run
    io.err.write(`${error.message}\n${baseline.USAGE}\n`);
    return baseline.EXIT.usage;
  }
  if (opts.help) {
    io.out.write(`${baseline.USAGE}\n`);
    return baseline.EXIT.ok;
  }
  const brainPath = deps.brainPath !== undefined ? deps.brainPath : resolveBrainPath(opts.brain);
  let db = null;
  try {
    db = brainPath ? openReadonly(brainPath) : null;
  } catch {
    // expected: an unreadable brain is reported as a missing source, never a stack trace on stdout
    db = null;
  }
  let report;
  try {
    report = baseline.readBaseline(db, { days: opts.days, now: deps.now ? new Date(deps.now) : new Date() });
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // expected: the read is finished; a handle that will not close has nothing left to release
      }
    }
  }
  const output = { ...report, brain_path: brainPath };
  io.out.write(opts.json ? `${JSON.stringify(output, null, 2)}\n` : `${baseline.renderBaseline(output)}\n`);
  return baseline.EXIT.ok;
}

if (require.main === module) {
  main().then((code) => {
    process.exitCode = code;
  }, () => {
    // expected: an unexpected failure is still a report-shaped exit, never a stack trace on stdout
    process.exitCode = baseline.EXIT.usage;
  });
}

module.exports = { main, resolveBrainPath, openReadonly };
