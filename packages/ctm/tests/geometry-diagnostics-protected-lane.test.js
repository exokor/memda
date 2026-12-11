'use strict';
// geometry-lease diagnostics (claim/owner-revoked, focus-owner, the authority-divergence
// report, viewer-roles) must survive the SESSION_DIAGNOSTIC_PROTECTED_SQL retention lane so a
// warm-switch churn burst can't evict the evidence a geometry convergence bug needs.
//
// This reads db.js's own SQL source and evaluates its LIKE/`=` clauses in-process (a tiny
// LIKE→RegExp translator) rather than opening a real DB -- the SQL fragment IS the contract,
// and this pins it directly without a sqlite round trip.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DB_PATH = path.join(__dirname, '..', 'db.js');
const dbSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(DB_PATH));
// Execute the real production statement builder against a recording handle; no DB opens.
const { _sessionDiagnosticRetentionStatements } = require('../db/parts/08-migrate-to-2');

function extractProtectedSql(source) {
  const marker = 'const SESSION_DIAGNOSTIC_PROTECTED_SQL = `';
  const start = source.indexOf(marker);
  assert.ok(start > 0, 'SESSION_DIAGNOSTIC_PROTECTED_SQL declaration must exist in db.js');
  const bodyStart = start + marker.length;
  const end = source.indexOf('`;', bodyStart);
  assert.ok(end > bodyStart, 'SESSION_DIAGNOSTIC_PROTECTED_SQL template literal must be closed');
  return source.slice(bodyStart, end);
}

// Translates one `event LIKE '...'` / `event = '...'` clause into a predicate over an event
// name string. SQL LIKE: '%' = any run of characters, '_' = any single character.
function clauseToPredicate(clause) {
  const likeMatch = clause.match(/event\s+LIKE\s+'([^']*)'/);
  if (likeMatch) {
    const escaped = likeMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regexBody = escaped.replace(/%/g, '.*').replace(/_/g, '.');
    const re = new RegExp(`^${regexBody}$`);
    return (event) => re.test(event);
  }
  const eqMatch = clause.match(/event\s*=\s*'([^']*)'/);
  if (eqMatch) {
    const value = eqMatch[1];
    return (event) => event === value;
  }
  throw new Error(`unrecognized clause: ${clause}`);
}

function buildProtectedPredicate(sql) {
  // The fragment is a flat `(a OR b OR c OR ...)` -- no nested parens -- so splitting on
  // ' OR ' after stripping the outer parens/whitespace/newlines is exact.
  const inner = sql.trim().replace(/^\(/, '').replace(/\)$/, '');
  const clauses = inner.split(/\s+OR\s+/).map((c) => c.trim()).filter(Boolean);
  assert.ok(clauses.length > 0, 'must parse at least one clause out of the protected SQL');
  const predicates = clauses.map(clauseToPredicate);
  return (event) => predicates.some((p) => p(event));
}

test('geometry-lease diagnostics join the protected retention lane', () => {
  const sql = extractProtectedSql(dbSource);
  const prepared = _sessionDiagnosticRetentionStatements({ prepare: statement => statement });
  assert.ok(prepared.trimProtected.includes(sql),
    'the production retention statement embeds this exact protected event predicate');
  const isProtected = buildProtectedPredicate(sql);

  const protectedEvents = [
    'terminal-geometry-claim',
    'terminal-geometry-owner-revoked',
    'geometry-focus-owner',
    'geometry-focus-owner-retained',
    'terminal-authority-divergence',
    'viewer-roles-no-primary',
    // Pre-existing protected events must still match -- this WP only appends, never narrows.
    'terminal-fence-set',
    'secondary-push-summary',
  ];
  for (const event of protectedEvents) {
    assert.ok(isProtected(event), `expected '${event}' to be protected`);
  }

  const unprotectedEvents = [
    'client-memory',
    'codex-rollout-history-composed',
    'mirror-restored-pty-grid',
  ];
  for (const event of unprotectedEvents) {
    assert.ok(!isProtected(event), `expected '${event}' to remain unprotected`);
  }
});

// The real SQLite-backed eviction proof (not just the static-source predicate check above) lives in
// tests-integration/geometry-diagnostics-protected-lane-eviction.test.js -- it requires db.js
// and an mkdtemp fixture, which classifies as integration tier (test-tier-lint), unlike this
// pure source-regex file.

// The pinned keyframe-stall evidence (state-sync-ack-stall, geometry-provenance, keyframe-req-coalesced,
// ...) belongs in the protected retention lane.
test('event names join the protected retention lane', () => {
  const sql = extractProtectedSql(dbSource);
  const isProtected = buildProtectedPredicate(sql);
  const d5Names = [
    'state-sync-ack-stall', 'state-sync-nack-blocked', 'geometry-provenance',
    'geometry-forced-convergence', 'keyframe-req-coalesced', 'keyframe-request-status',
    'ui-refresh-suppress-capped', 'frame-apply-slow', 'client-state-sync-watchdog',
    'frame-apply-pending-deadline', 'state-sync-ack-suppressed', 'pty-resize-applied',
    'fit-baseline-adopted',
    // 'state-sync-ack-unverified' is the ONLY evidence of the release-only unverified-ack path,
    // so it must be protected by this lane too.
    'state-sync-ack-unverified',
  ];
  for (const event of d5Names) assert.ok(isProtected(event), `expected '${event}' to be protected`);
});

// the client-side wake/freeze beacons join the same protected lane. The batcher
// side of the evidence path (its own ring, a rejected flush retained and retried) is pinned in
// tests/session-diagnostic-evidence.test.js; this pins the RETENTION half, so a storm of rows
// cannot evict its own explanation before this file can read it.
test('wake/freeze evidence events join the protected retention lane', () => {
  const sql = extractProtectedSql(dbSource);
  const isProtected = buildProtectedPredicate(sql);
  const evidenceNames = [
    'client-loaf-burst',        // the wake-burst row
    'client-wake-first-tick',
    'client-wake-longtasks',
  ];
  for (const event of evidenceNames) assert.ok(isProtected(event), `expected '${event}' to be protected`);
  // 'server-memory' is the fourth evidence event but is recorded under the '__host__' pseudo-
  // session; it is deliberately NOT added to this lane (db.js's comment says so) and the pin here
  // is what makes that deliberate rather than an oversight.
  assert.ok(!isProtected('server-memory'), "'server-memory' stays out of the per-session lane");
  assert.ok(!isProtected('client-wake'), 'the new clauses are exact names, never a prefix glob');
});
