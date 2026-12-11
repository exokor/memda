'use strict';

// The table records
// HISTORICAL MEASUREMENTS and grants nothing at runtime. Its shape is still a contract — a row that
// loses its evidence, a floor that moves off the first row, a `latest` that is not the maximum, or
// an id that quietly re-grows a version would each make the evidence record lie about what was
// measured. What no longer exists is any code path that reads this table to admit a version:
// tools/codex-version-literal-lint.js fails a production lib file that references it.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  CODEX_QUALIFIED_VERSIONS,
  LATEST_QUALIFIED_CODEX_VERSION,
  CODEX_QUALIFIED_FLOOR,
  CODEX_CONTROL_ADAPTER,
  CODEX_COMPACTION_SCHEMA_RECEIPT,
  CODEX_PRE_TURN_COMPACTION_SCHEMA,
  isQualifiedCodexVersion,
  codexQualification,
} = require('../lib/codex-harness-qualification');
const { compareSemver } = require('../lib/agent-version-service');

const VERSION_SHAPE = /\d+\.\d+\.\d+/;

test('every row carries non-empty qualification evidence', () => {
  const rows = Object.entries(CODEX_QUALIFIED_VERSIONS);
  assert.ok(rows.length >= 2, 'the table holds the measured rows');
  for (const [version, row] of rows) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${version} is an exact codex --version string`);
    assert.equal(typeof row.qualifiedOn, 'string');
    assert.match(row.qualifiedOn, /^\d{4}-\d{2}-\d{2}$/, `${version}.qualifiedOn is a date`);
    assert.equal(typeof row.by, 'string');
    assert.ok(row.by.trim().length > 0, `${version}.by names who qualified it`);
    assert.equal(typeof row.evidence, 'string');
    assert.ok(row.evidence.trim().length > 0, `${version}.evidence is non-empty (a row is a measured act)`);
    assert.ok(Object.isFrozen(row), `${version} row is frozen`);
  }
  assert.ok(Object.isFrozen(CODEX_QUALIFIED_VERSIONS), 'the table is frozen');
});

test('rows ascend by compareSemver and the floor is the first row', () => {
  const versions = Object.keys(CODEX_QUALIFIED_VERSIONS);
  const ascending = [...versions].sort((a, b) => compareSemver(a, b));
  assert.deepEqual(versions, ascending, 'the declared key order ascends, so a reader sees newest last');
  assert.equal(CODEX_QUALIFIED_FLOOR, versions[0], 'the floor is the FIRST row and is never lowered');
  for (const version of versions) {
    assert.ok(compareSemver(version, CODEX_QUALIFIED_FLOOR) >= 0, `${version} is not below the floor`);
  }
});

test('LATEST_QUALIFIED_CODEX_VERSION is the maximum of the table', () => {
  const versions = Object.keys(CODEX_QUALIFIED_VERSIONS);
  const max = [...versions].sort((a, b) => compareSemver(b, a))[0];
  assert.equal(LATEST_QUALIFIED_CODEX_VERSION, max);
  for (const version of versions) {
    assert.ok(compareSemver(LATEST_QUALIFIED_CODEX_VERSION, version) >= 0, `${version} is not newer than latest`);
  }
});

test('isQualifiedCodexVersion is exact membership, never a prefix or range match', () => {
  for (const version of Object.keys(CODEX_QUALIFIED_VERSIONS)) {
    assert.equal(isQualifiedCodexVersion(version), true, `${version} is in the table`);
  }
  assert.equal(isQualifiedCodexVersion('0.162.10'), false, 'a longer patch version is not a prefix match');
  assert.equal(isQualifiedCodexVersion('0.162'), false);
  assert.equal(isQualifiedCodexVersion('v0.162.1'), false, 'the table is keyed by the exact `codex --version` text');
  assert.equal(isQualifiedCodexVersion('0.163.0'), true, 'a qualified version below the newest row');
  assert.equal(isQualifiedCodexVersion(LATEST_QUALIFIED_CODEX_VERSION), true, 'the newest qualified version');
  assert.equal(isQualifiedCodexVersion('0.161.0'), false, 'below the floor nothing is ever qualified');
  for (const value of [null, undefined, '', 42, {}, []]) {
    assert.equal(isQualifiedCodexVersion(value), false, `${JSON.stringify(value)} is not a version`);
  }
});

test('the identity ids carry no version', () => {
  for (const id of [CODEX_CONTROL_ADAPTER, CODEX_COMPACTION_SCHEMA_RECEIPT, CODEX_PRE_TURN_COMPACTION_SCHEMA]) {
    assert.equal(typeof id, 'string');
    assert.ok(id.trim().length > 0);
    assert.equal(VERSION_SHAPE.test(id), false, `${id} must not bake in a Codex version`);
    assert.match(id, /-q\d+$/, `${id} ends in an adapter generation suffix (q1 today)`);
  }
  assert.equal(CODEX_CONTROL_ADAPTER, 'codex-app-server-q1');
  assert.equal(CODEX_COMPACTION_SCHEMA_RECEIPT, 'codex-model-info-comp-hash-nullable-q1');
  assert.equal(CODEX_PRE_TURN_COMPACTION_SCHEMA, 'codex-pre-turn-compaction-q1');
});

test('codexQualification reports the diagnostic status shape (no runtime reader)', () => {
  assert.deepEqual(codexQualification(LATEST_QUALIFIED_CODEX_VERSION), {
    state: 'qualified', latestQualified: LATEST_QUALIFIED_CODEX_VERSION, aboveLatest: false,
  });
  // 0.164.0 is the newest measured row; a version strictly newer than it is
  // reported as unmeasured-and-above-latest. Nothing acts on that verdict — the diagnostic prints
  // it, and an upgrade or a lead switch proceeds regardless.
  assert.deepEqual(codexQualification('0.164.0'), {
    state: 'qualified', latestQualified: LATEST_QUALIFIED_CODEX_VERSION, aboveLatest: false,
  });
  assert.deepEqual(codexQualification('0.165.0'), {
    state: 'unqualified', latestQualified: LATEST_QUALIFIED_CODEX_VERSION, aboveLatest: true,
  });
  assert.deepEqual(codexQualification('0.161.0'), {
    state: 'unqualified', latestQualified: LATEST_QUALIFIED_CODEX_VERSION, aboveLatest: false,
  });
  for (const value of [null, undefined, '', 0]) {
    assert.deepEqual(codexQualification(value), { state: 'unknown', latestQualified: LATEST_QUALIFIED_CODEX_VERSION });
  }
});
