#!/usr/bin/env node
'use strict';

// The human-facing maintenance entry point for tests/request-zone-baseline.json.
//
//   node tests/helpers/request-zone-baseline-prune.js --report [--baseline <path>] [--observed <jsonl>]
//   node tests/helpers/request-zone-baseline-prune.js --emit <collect.jsonl> [--owner <name>]
//
// It does three things the fixture teardown cannot:
//   1. RE-RUNS the schema + expiry check (both are also asserted by the folded
//      tests/coding-session-model-owner-contract.test.js cases) and exits non-zero on a failure.
//   2. Reports rows whose tuple is NO LONGER OBSERVED — a stale row is a fixed site, and the row
//      should be deleted in its own isolated commit so the ratchet stays tight.
//   3. `--emit` turns a collect-pass JSONL into CANDIDATE baseline rows on stdout; the
//      baseline is generated, never hand-written. It writes NO file; the caller reviews and pastes.
//      Exact command (from packages/ctm/):
//        node tests/helpers/request-zone-baseline-prune.js --emit ../.lane/collect/observed-all.jsonl
//
// It reads NO raw `CTM_*` env (lint/flag-read.config.json covers `bin/`): every input arrives as a
// flag. `--observed`/`--emit` take the JSONL a collect pass wrote
// (`CTM_TEST_REQUEST_GUARD_ASSERT=collect CTM_TEST_REQUEST_GUARD_BASELINE_OUT=<file>` driven
// through `node bin/run-test-suite.js`); without `--observed` the stale check is SKIPPED, loudly,
// and only the schema/expiry check runs.

const fs = require('node:fs');
const path = require('node:path');

const { loadRequestZoneBaseline, guardTupleKey, normalizeGuardTuple } = require('./server-fixture');

const ROW_KEYS = Object.freeze(['method', 'pathname', 'op', 'sql', 'owner', 'evidence', 'created', 'expires']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_BASELINE = path.join(__dirname, '..', 'request-zone-baseline.json');

class BaselineValidationError extends Error {}

/**
 * Schema-check every row: exactly the 8 keys, all non-empty strings, and `created`/`expires` in
 * `YYYY-MM-DD`. Extra keys are refused rather than ignored -- a mis-keyed row would silently never
 * match a tuple.
 *
 * @param {Array<object>} rows
 * @returns {{rows: Array<object>, expired: Array<object>}} expired = rows whose `expires` is before
 *   today's UTC date (inclusive rule: expired only when today > expires), the same rule
 *   tools/quarantine-lib.js#validateQuarantine:176-182 applies to tests/quarantine.json.
 */
function validateRows(rows, { now = new Date() } = {}) {
  if (!Array.isArray(rows)) throw new BaselineValidationError('request-zone-baseline: expected a JSON array of rows');
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const expired = [];
  rows.forEach((row, i) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new BaselineValidationError(`request-zone-baseline: rows[${i}] is not an object`);
    }
    const keys = Object.keys(row).sort();
    const expected = [...ROW_KEYS].sort();
    if (keys.length !== expected.length || keys.some((k, idx) => k !== expected[idx])) {
      throw new BaselineValidationError(
        `request-zone-baseline: rows[${i}] must have exactly these keys: ${ROW_KEYS.join(', ')}; got: ${keys.join(', ') || '(none)'}`,
      );
    }
    for (const field of ROW_KEYS) {
      if (typeof row[field] !== 'string' || row[field] === '') {
        throw new BaselineValidationError(`request-zone-baseline: rows[${i}]."${field}" must be a non-empty string`);
      }
    }
    for (const field of ['created', 'expires']) {
      if (!DATE_RE.test(row[field])) {
        throw new BaselineValidationError(`request-zone-baseline: rows[${i}]."${field}" must be YYYY-MM-DD, got ${JSON.stringify(row[field])}`);
      }
      if (Number.isNaN(Date.parse(`${row[field]}T00:00:00Z`))) {
        throw new BaselineValidationError(`request-zone-baseline: rows[${i}]."${field}" is not a real date: ${row[field]}`);
      }
    }
    const expiresAt = new Date(`${row.expires}T00:00:00Z`);
    if (expiresAt.getTime() < todayUtc.getTime()) expired.push(row);
  });
  return { rows, expired };
}

/**
 * Read the `{kind:'tuple', ...}` records out of a collect-pass JSONL.
 *
 * A collect pass appends to the file as it runs, so the LAST line can be torn mid-write -- that
 * one line is tolerated. Any OTHER malformed line is a real corruption, not a race, and must fail
 * loud (naming the 1-based line number) rather than being silently skipped, which would make good
 * rows show up as stale.
 *
 * @param {string} observedPath
 * @returns {Array<object>} the parsed tuple records, in file order
 * @throws {BaselineValidationError} on a malformed non-final line
 */
function readCollectRecords(observedPath) {
  const lines = fs.readFileSync(observedPath, 'utf8').split('\n');
  let lastNonEmpty = -1;
  for (let i = 0; i < lines.length; i += 1) if (lines[i].trim()) lastNonEmpty = i;
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch (error) {
      if (i === lastNonEmpty) continue; /* expected: torn trailing JSONL line */
      throw new BaselineValidationError(
        `request-zone-baseline: ${observedPath} line ${i + 1} is not valid JSON: ${(error && error.message) || error}`,
      );
    }
    if (!record || typeof record !== 'object' || record.kind !== 'tuple') continue;
    records.push(record);
  }
  return records;
}

/** Read the observed tuple keys out of a collect-pass JSONL. */
function readObservedKeys(observedPath) {
  return new Set(readCollectRecords(observedPath).map((record) => guardTupleKey(record)));
}

/** A UTC `YYYY-MM-DD` calendar date (no time component). */
function _utcDateString(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Turn a collect-pass JSONL into CANDIDATE baseline rows ("generated, never hand-written").
 * Each distinct normalized tuple becomes one row with the 8 baseline keys; the SAME `normalizeGuardTuple`
 * the teardown comparison uses collapses run-generated ids, so two `grp_<hex>` tuples emit one row.
 * Pure: it reads `observedPath` and returns rows -- it never writes a file.
 *
 * @param {string} observedPath
 * @param {{owner?:string, now?:Date}} [opts]
 * @returns {Array<object>} rows sorted stably by guard-tuple key
 */
function emitRows(observedPath, { owner = 'wp-3', now = new Date() } = {}) {
  const createdDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const created = _utcDateString(createdDate);
  const expires = _utcDateString(new Date(createdDate.getTime() + 90 * 24 * 60 * 60 * 1000));
  const byKey = new Map();
  for (const record of readCollectRecords(observedPath)) {
    const normalized = normalizeGuardTuple(record);
    const key = guardTupleKey(normalized);
    let entry = byKey.get(key);
    if (!entry) { entry = { ...normalized, files: new Set() }; byKey.set(key, entry); }
    if (record.file) entry.files.add(String(record.file));
  }
  return [...byKey.values()]
    .map((entry) => ({
      method: entry.method,
      pathname: entry.pathname,
      op: entry.op,
      sql: entry.sql,
      owner,
      evidence: `collect ${created} (${[...entry.files].sort().join(', ')})`,
      created,
      expires,
    }))
    .sort((a, b) => {
      const ka = guardTupleKey(a);
      const kb = guardTupleKey(b);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}

function report({ baselinePath = DEFAULT_BASELINE, observedPath = null, out = console.log, now = new Date() } = {}) {
  const rows = loadRequestZoneBaseline(baselinePath);
  // Expiry is re-checked here for humans (the test file asserts the same rule).
  const { expired } = validateRows(rows, { now });

  out(`request-zone-baseline: ${rows.length} row(s) in ${path.relative(process.cwd(), baselinePath) || baselinePath}`);
  for (const row of expired) {
    out(`  EXPIRED ${row.expires}  ${row.method} ${row.pathname} op=${row.op} (owner ${row.owner})`);
  }

  if (!observedPath) {
    out('  stale check: SKIPPED -- pass --observed <collect-pass.jsonl> to compare against what a run actually recorded');
    return { rows, expired, stale: [], staleChecked: false };
  }

  let observedKeys;
  try {
    observedKeys = readObservedKeys(observedPath);
  } catch (error) {
    throw new BaselineValidationError(`request-zone-baseline: could not read --observed ${observedPath}: ${(error && error.message) || error}`);
  }

  const stale = rows.filter((row) => !observedKeys.has(guardTupleKey(normalizeGuardTuple(row))));
  if (stale.length === 0) {
    out(`  stale check: no stale rows (every row was observed in ${observedPath})`);
  } else {
    out(`  stale rows (${stale.length}) -- the tuple was NOT observed in ${observedPath}; fix, or delete the row in its own isolated commit:`);
    for (const row of stale) out(`    ${row.method} ${row.pathname} op=${row.op} (owner ${row.owner}, expires ${row.expires})`);
  }
  return { rows, expired, stale, staleChecked: true };
}

function parseArgs(argv) {
  const opts = { baselinePath: DEFAULT_BASELINE, observedPath: null, report: false, emitPath: null, owner: 'wp-3' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--report') opts.report = true;
    else if (arg === '--baseline') { opts.baselinePath = path.resolve(argv[++i] || ''); }
    else if (arg.startsWith('--baseline=')) opts.baselinePath = path.resolve(arg.slice('--baseline='.length));
    else if (arg === '--observed') { opts.observedPath = path.resolve(argv[++i] || ''); }
    else if (arg.startsWith('--observed=')) opts.observedPath = path.resolve(arg.slice('--observed='.length));
    else if (arg === '--emit') { opts.emitPath = path.resolve(argv[++i] || ''); }
    else if (arg.startsWith('--emit=')) opts.emitPath = path.resolve(arg.slice('--emit='.length));
    else if (arg === '--owner') { opts.owner = String(argv[++i] || '').trim() || 'wp-3'; }
    else if (arg.startsWith('--owner=')) opts.owner = arg.slice('--owner='.length).trim() || 'wp-3';
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new BaselineValidationError(`request-zone-baseline-prune: unknown argument ${JSON.stringify(arg)}`);
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (opts.help) {
    console.log('usage: node tests/helpers/request-zone-baseline-prune.js --report [--baseline <path>] [--observed <collect.jsonl>]');
    console.log('       node tests/helpers/request-zone-baseline-prune.js --emit <collect.jsonl> [--owner <name>]');
    return 0;
  }
  // --emit: print candidate baseline rows (never writes a file). Takes precedence over --report when
  // both are given, so a caller can generate without also re-checking the committed file.
  if (opts.emitPath) {
    try {
      const rows = emitRows(opts.emitPath, { owner: opts.owner });
      console.log(JSON.stringify(rows, null, 2));
      return 0;
    } catch (error) {
      console.error(`${error.name || 'Error'}: ${error.message}`);
      return 1;
    }
  }
  if (!opts.report) {
    console.error('request-zone-baseline-prune: nothing to do — pass --report or --emit <collect.jsonl>');
    return 2;
  }
  try {
    const result = report(opts);
    // Schema/expiry failures exit non-zero. An EXPIRED row is a schema-valid but stale-by-date row:
    // an expired row fails the nightly, so it is a failure here too.
    return result.expired.length > 0 ? 1 : 0;
  } catch (error) {
    console.error(`${error.name || 'Error'}: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = {
  report, validateRows, readObservedKeys, readCollectRecords, emitRows, parseArgs, main,
  ROW_KEYS, BaselineValidationError, DEFAULT_BASELINE,
};
