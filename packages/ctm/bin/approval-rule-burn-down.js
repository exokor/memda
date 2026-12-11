#!/usr/bin/env node
'use strict';

// The owner-run CLI for lib/migrations/approval-rule-burn-down.js.
//
// NOT A LADDER STEP — see that module's header: the CTM ladder is frozen at v61 and
// forbids any boot path from DELETING FROM perm_rules. This script is the explicit,
// owner-invoked entry point, and nothing else calls it.
//
// NO DDL HERE (the DDL lives in the sanctioned lib/migrations/** module).
//
//   node bin/approval-rule-burn-down.js --db <path>                # DRY RUN (default)
//   node bin/approval-rule-burn-down.js --db <path> --apply        # archive + disable
//   node bin/approval-rule-burn-down.js --db <path> --apply --allow-live-db
//
// Dry run opens the database { readonly: true } and prints the counts, a per-code
// breakdown, and up to 100 rows of each list. Every row preview is REDACTED: the first
// 40 characters, cut at the first SECRET_LIKE (lib/approval-rule-validity.js) match and
// ended with `[redacted]`, so a rule that embeds a credential never reaches stdout in full.
//
// --apply opens read-write, re-plans, applies, and prints { permRetired, approvalDisabled }.
// The resolved --db path is REFUSED (exit 2) when it is inside the live data dir
// (lib/data-dir.js#getDataDir()) unless --allow-live-db is also passed — that flag exists
// only for an owner who has stopped CTM and accepts writing to the live store.
//
// NEVER requires server.js and never calls db.initDb().

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { getDataDir } = require('../lib/data-dir');
const { validatePermRule, validateLearnedPattern, SECRET_LIKE } = require('../lib/approval-rule-validity');
const { parseRule } = require('../lib/permission-match');
const { planBurnDown, applyBurnDown } = require('../lib/migrations/approval-rule-burn-down');
// approval-agent.js exports the ReDoS screen the learned-rule validator takes. Requiring
// it here loads the approval stack (no database is opened and no timer starts at require
// time — verified by a probe); the alternative is passing
// isSafeRegex: undefined, which would silently drop the ReDoS screen from the plan.
const { isSafeRegex } = require('../approval-agent');

const DEPS = Object.freeze({ validatePermRule, validateLearnedPattern, parseRule, isSafeRegex });
const PREVIEW_CHARS = 40;
const MAX_ROWS = 100;
const USAGE = 'usage: node bin/approval-rule-burn-down.js --db <path> [--apply] [--allow-live-db]';

// Everything from the first SECRET_LIKE match onward is cut, found on the FULL text: the
// match only spans the keyword and the value's first character, so replacing just the
// match would print the rest of the value (observed on a live-DB copy: `…[redacted]<hex>`).
function preview(text) {
  const full = String(text == null ? '' : text);
  const at = full.search(SECRET_LIKE);
  if (at >= 0 && at < PREVIEW_CHARS) return `${full.slice(0, at)}[redacted]`;
  return full.slice(0, PREVIEW_CHARS);
}

function parseArgs(argv) {
  const opts = { db: null, apply: false, allowLiveDb: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--db') {
      opts.db = argv[i + 1];
      i += 1;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--allow-live-db') {
      opts.allowLiveDb = true;
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  if (typeof opts.db !== 'string' || opts.db.trim() === '') return { error: '--db <path> is required' };
  return opts;
}

function isUnderLiveDataDir(dbPath) {
  const live = path.resolve(getDataDir());
  const resolved = path.resolve(dbPath);
  return resolved === live || resolved.startsWith(live + path.sep);
}

function refuse(message) {
  process.stderr.write(`${message}\n${USAGE}\n`);
  return 2;
}

function byCode(rows) {
  const counts = {};
  for (const row of rows) counts[row.code] = (counts[row.code] || 0) + 1;
  return counts;
}

function dryRun(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  let plan;
  try {
    plan = planBurnDown(db, DEPS);
  } finally {
    db.close();
  }
  const report = {
    db: path.resolve(dbPath),
    mode: 'dry-run',
    permRetire: {
      count: plan.permRetire.length,
      byCode: byCode(plan.permRetire),
      rows: plan.permRetire.slice(0, MAX_ROWS).map((row) => ({
        id: row.id,
        code: row.code,
        list_type: row.list_type,
        scope: row.scope,
        project: row.project,
        preview: preview(row.rule),
      })),
    },
    approvalDisable: {
      count: plan.approvalDisable.length,
      byCode: byCode(plan.approvalDisable),
      rows: plan.approvalDisable.slice(0, MAX_ROWS).map((row) => ({
        id: row.id,
        code: row.code,
        preview: preview(row.pattern),
      })),
    },
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

function applyRun(dbPath) {
  const db = new Database(dbPath);
  let result;
  try {
    result = applyBurnDown(db, planBurnDown(db, DEPS));
  } finally {
    db.close();
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) return refuse(parsed.error);
  const dbPath = path.resolve(parsed.db);
  if (!fs.existsSync(dbPath)) return refuse(`database not found: ${dbPath}`);
  if (parsed.apply && !parsed.allowLiveDb && isUnderLiveDataDir(dbPath)) {
    return refuse(
      `refusing --apply: ${dbPath} is under the live data dir ${path.resolve(getDataDir())}. `
      + 'Stop CTM and re-run with --db pointing at a copy (the safe path), or pass --allow-live-db to write to the live store.',
    );
  }
  return parsed.apply ? applyRun(dbPath) : dryRun(dbPath);
}

process.exitCode = main(process.argv.slice(2));
