// @test-inputs: ../lib/landing/never-block.js

'use strict';
// A QUARANTINE/LEDGER-ONLY commit is never the revert culprit.
//
// The rule: `never_block.js#decide`'s step-2 fast revert must not name a commit whose only change is a
// ledger write — a ONE-MEMBER range hands `fast` the single member outright, and `loadAttributedBacks`
// is vacuously true when no unit is load-attributed, so a reviewed ledger write could be backed out while
// main stayed red. These cases pin the ledger predicate (`isLedgerPath`), the positive-evidence rule
// (`ledgerOnlyCulprit`), and `decide`'s own decision shape. The module is PURE — no
// repository, no clock, no process — so this file is a table test like `tests/landing-never-block.test.js`.
//
// Kept in its own file (not extended into `landing-never-block.test.js`) because that file is already at
// the 1500-line `file-size` cap; the test-file count has headroom (`lint/test-file-count-baseline.json`).

const { test, describe } = require('node:test');
const assert = require('node:assert');

const never = require('../lib/landing/never-block');
const failureIdentity = require('../lib/landing/failure-identity');
// The project directories, resolved — never spelled (`tools/layout-literal-lint.js`).
const { projectDirs, NAME_TO_PROJECT } = require('../../../tools/lib-repo-layout');

const CTM_DIR = projectDirs().ctm;
const MEMDA_DIR = projectDirs()[NAME_TO_PROJECT.get('memda')];

function testUnit(file, cases = [], over = {}) {
  return {
    kind: 'test',
    identityKey: failureIdentity.identityKey({ kind: 'test', phase: '', key: file }),
    phase: '',
    file,
    cases,
    paths: [file],
    ...over,
  };
}

function membersOf(...ids) {
  return ids.map((id) => ({ id, jobId: id, tip: `tip-${id}` }));
}

function touchers(pairs) {
  const map = new Map();
  for (const [file, ids] of pairs) map.set(file, new Set(ids));
  return map;
}

function input(over = {}) {
  return {
    units: [],
    unattributable: [],
    skipped: null,
    members: [],
    pathTouchers: new Map(),
    regenerateOwner: () => null,
    counts: { lastHour: 0, lastDay: 0 },
    caps: never.CODE_RED_DEFAULTS,
    ...over,
  };
}

describe('a ledger-only culprit is never reverted', () => {
  const CODE = `${CTM_DIR}/tests/split-file-rebase.test.js`;
  const LEDGER = 'tools/export/quarantine/oss/quarantine.json';

  test('isLedgerPath names the isolated set and nothing else', () => {
    for (const file of [
      LEDGER,
      'tests/quarantine.json',
      `${CTM_DIR}/lint/oss-isolation-baseline.json`,
      `${CTM_DIR}/lint/file-size.config.json`,
      `${MEMDA_DIR}/lint/source-pins.json`,
      'tests/dynamic-requires.json',
      '.private-data-baseline.json',
      `${CTM_DIR}/lint/route-golden.json`,
      `${CTM_DIR}/lint/oversight-metrics.json`,
    ]) assert.strictEqual(never.isLedgerPath(file), true, file);
    for (const file of [
      CODE, `${CTM_DIR}/tests/flaky.test.js`, `${CTM_DIR}/lib/x.js`, 'docs/x.html', '', null, undefined,
    ]) assert.strictEqual(never.isLedgerPath(file), false, String(file));
  });

  test('ledgerOnlyCulprit is POSITIVE evidence only — an empty path set is never ledger-only', () => {
    const all = new Map([[LEDGER, new Set(['m'])]]);
    assert.strictEqual(never.ledgerOnlyCulprit('m', all), true);
    // A member git recorded no path for keeps ordinary behaviour (the guard must not withhold on absence).
    assert.strictEqual(never.ledgerOnlyCulprit('m', new Map()), false);
    // Mixed code + ledger is a code culprit: one code path is enough.
    const mixed = new Map([[LEDGER, new Set(['m'])], [CODE, new Set(['m'])]]);
    assert.strictEqual(never.ledgerOnlyCulprit('m', mixed), false);
    assert.deepStrictEqual(never.memberTouchedPaths('m', mixed).sort(), [CODE, LEDGER].sort());
  });

  test('the incident: a one-member range whose commit touched only the ledger quarantines, never reverts', () => {
    const units = [testUnit(CODE, ['a case'])];
    const member = { id: 'abc123def456', jobId: 'j', tip: 'T'.repeat(40) };
    // Pre-change this was `revert single_member` (a single-member range hands step 2 the member outright,
    // and `loadAttributedBacks` is vacuously true with no loadAttributed unit) — the incident's exact shape.
    const incident = never.decide(input({
      units, members: [member], pathTouchers: touchers([[LEDGER, ['abc123def456']]]),
    }));
    assert.strictEqual(incident.action, 'quarantine', JSON.stringify(incident));
    assert.strictEqual(incident.reason, 'untouched');
    // ...and the SAME range with a commit that touched the failing file reverts (the control).
    const control = never.decide(input({
      units, members: [member], pathTouchers: touchers([[CODE, ['abc123def456']]]),
    }));
    assert.strictEqual(control.action, 'revert', JSON.stringify(control));
    assert.strictEqual(control.reason, 'single_member');
    assert.strictEqual(control.culpritMemberId, 'abc123def456');
  });
});
