'use strict';

// packages/shared/tests/macos-permissions-ledger.test.js — the grant-identity ledger.
// Every filesystem/process access is injected; temp dirs are mkdtemp'd under os.tmpdir().

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {
  LEDGER_SCHEMA,
  ledgerPath,
  parseDesignatedRequirement,
  currentIdentity,
  fingerprintOf,
  readLedger,
  diffLedger,
  nextLedger,
  writeLedger,
  dismissKey,
  declinedMap,
  declinedFor,
  withDecline,
  withoutDecline,
  declineCovers,
} = require('../macos-permissions-ledger');

const roots = [];
function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `perm-${label}-`));
  roots.push(dir);
  return dir;
}
after(() => { for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true }); });

// ---- identity helpers ---------------------------------------------------------------------

const DR = 'identifier "com.example.app" and anchor apple generic and certificate leaf[subject.OU] = "TEAM123"';

function codesignStub({ dr = DR, team = 'TEAM123', noise = '', throwDr = false, throwTeam = false } = {}) {
  return (cmd, args) => {
    if (cmd === 'codesign' && args[0] === '-d') {
      const text = `${noise}\n${dr == null ? '' : `designated => ${dr}`}\n`;
      if (throwDr) { const err = new Error('codesign exit 1'); err.stdout = ''; err.stderr = text; throw err; }
      return text;
    }
    if (cmd === 'codesign' && args[0] === '-dv') {
      const text = team == null ? '' : `TeamIdentifier=${team}\n`;
      if (throwTeam) { const err = new Error('codesign exit 1'); err.stdout = ''; err.stderr = text; throw err; }
      return text;
    }
    return '';
  };
}

const IDENTITY_A = { kind: 'path', clientId: 'client-a', path: '/opt/client-a', teamId: 'TEAM123', tier: 1, designatedRequirement: DR, fingerprint: 'fpaaaa0000000000' };
const IDENTITY_B = { ...IDENTITY_A, clientId: 'client-b', path: '/opt/client-b', fingerprint: 'fpbbbb0000000000' };

// ---- ledgerPath / fingerprintOf -----------------------------------------------------------

test('ledgerPath joins the data home with permissions-ledger.json', () => {
  assert.equal(ledgerPath('/Users/example/.memda'), path.join('/Users/example/.memda', 'permissions-ledger.json'));
});

test('fingerprintOf is 16 hex chars, stable, and sensitive to clientId and DR', () => {
  const fp = fingerprintOf('com.example.app', DR);
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.equal(fp, fingerprintOf('com.example.app', DR));
  assert.equal(fp, crypto.createHash('sha256').update(`com.example.app\n${DR}`).digest('hex').slice(0, 16));
  assert.notEqual(fp, fingerprintOf('com.example.other', DR));
  assert.notEqual(fp, fingerprintOf('com.example.app', `${DR} `));
  assert.equal(fingerprintOf('x', null), fingerprintOf('x', ''));
});

// ---- parseDesignatedRequirement -----------------------------------------------------------

test('parseDesignatedRequirement reads the requirement from stdout or stderr among noise', () => {
  assert.equal(parseDesignatedRequirement(`Executable=/x\n${`designated => ${DR}`}\n`, ''), DR);
  assert.equal(parseDesignatedRequirement('', `noise\n${`designated => ${DR}`}\nmore`), DR);
  assert.equal(parseDesignatedRequirement('nothing here', 'still nothing'), null);
  assert.equal(parseDesignatedRequirement(undefined, undefined), null);
  assert.equal(parseDesignatedRequirement('', ''), null);
});

// ---- currentIdentity --------------------------------------------------------------

test('currentIdentity (path) parses the DR out of 64 KB of noise', () => {
  const noise = 'n'.repeat(64 * 1024);
  const identity = currentIdentity({ platform: 'darwin', execPath: '/no/such/bin/app', execFileSync: codesignStub({ noise }) });
  assert.equal(identity.kind, 'path');
  assert.equal(identity.clientId, '/no/such/bin/app');
  assert.equal(identity.path, '/no/such/bin/app');
  assert.equal(identity.designatedRequirement, DR);
  assert.equal(identity.teamId, 'TEAM123');
  assert.equal(identity.tier, 1);
  assert.equal(identity.fingerprint, fingerprintOf('/no/such/bin/app', DR));
});

test('currentIdentity (path) parses a DR that codesign wrote to stderr on a thrown error', () => {
  const noise = 'n'.repeat(64 * 1024);
  const identity = currentIdentity({ platform: 'darwin', execPath: '/no/such/bin/app', execFileSync: codesignStub({ noise, throwDr: true, throwTeam: true }) });
  assert.equal(identity.designatedRequirement, DR);
  assert.equal(identity.teamId, 'TEAM123');
  assert.equal(identity.tier, 1);
});

test('currentIdentity (bundle) reads CFBundleIdentifier via plutil', () => {
  const calls = [];
  const execFileSync = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'plutil') return 'com.example.bundle\n';
    if (cmd === 'codesign' && args[0] === '-d') return `designated => ${DR}\n`;
    if (cmd === 'codesign' && args[0] === '-dv') return 'TeamIdentifier=TEAM123\n';
    return '';
  };
  const identity = currentIdentity({ platform: 'darwin', bundlePath: '/Applications/Foo.app', execFileSync });
  assert.equal(identity.kind, 'bundle');
  assert.equal(identity.clientId, 'com.example.bundle');
  assert.equal(identity.path, '/Applications/Foo.app');
  assert.ok(calls.some((c) => c[0] === 'plutil' && c[1] === '-extract' && c[2] === 'CFBundleIdentifier' && c[3] === 'raw' && c[4] === '/Applications/Foo.app/Contents/Info.plist'));
});

test('currentIdentity tiers: cdhash/no-DR is 3, plain DR without team is 2, non-darwin is null', () => {
  const cdhash = currentIdentity({ platform: 'darwin', execPath: '/x', execFileSync: codesignStub({ dr: 'cdhash H"abc"', team: null }) });
  assert.equal(cdhash.tier, 3);
  const noDr = currentIdentity({ platform: 'darwin', execPath: '/x', execFileSync: codesignStub({ dr: null, team: null }) });
  assert.equal(noDr.designatedRequirement, null);
  assert.equal(noDr.tier, 3);
  const plain = currentIdentity({ platform: 'darwin', execPath: '/x', execFileSync: codesignStub({ dr: 'identifier "com.x"', team: 'TEAM123' }) });
  assert.equal(plain.tier, 2);
  const anchoredNoTeam = currentIdentity({ platform: 'darwin', execPath: '/x', execFileSync: codesignStub({ dr: 'anchor apple generic', team: null }) });
  assert.equal(anchoredNoTeam.tier, 2);
  const nonDarwin = currentIdentity({ platform: 'linux', execPath: '/no/such/node' });
  assert.deepEqual(nonDarwin, {
    kind: 'path',
    clientId: '/no/such/node',
    path: '/no/such/node',
    teamId: null,
    tier: null,
    designatedRequirement: null,
    fingerprint: fingerprintOf('/no/such/node', ''),
  });
});

// ---- readLedger ---------------------------------------------------------------------------

test('readLedger returns null for a missing or corrupt file and the object otherwise', () => {
  const dir = tempDir('read');
  const file = path.join(dir, 'ledger.json');
  assert.equal(readLedger(file), null);
  fs.writeFileSync(file, '{ not json');
  assert.equal(readLedger(file), null);
  fs.writeFileSync(file, '[]');
  assert.equal(readLedger(file), null);
  fs.writeFileSync(file, JSON.stringify({ schema: 1, identity: IDENTITY_A, grants: {} }));
  assert.equal(readLedger(file).schema, 1);
});

// ---- diffLedger -------------------------------------------------------------------

function row(id, status) { return { id, status }; }

test('diffLedger table: all four causes plus unknown/unavailable/granted produce no loss', () => {
  const prevA = { schema: 1, identity: IDENTITY_A, grants: { screen: { status: 'granted', verifiedAt: 't0' } }, legacyClients: [], updatedAt: 't0' };
  const cases = [
    { name: 'granted -> no loss', prev: prevA, identity: IDENTITY_A, rows: [row('screen', 'granted')], expected: [] },
    { name: 'unknown -> no loss', prev: prevA, identity: IDENTITY_A, rows: [row('screen', 'unknown')], expected: [] },
    { name: 'unavailable -> no loss', prev: prevA, identity: IDENTITY_A, rows: [row('screen', 'unavailable')], expected: [] },
    { name: 'prev granted + denied + same fp -> revoked_or_reset', prev: prevA, identity: IDENTITY_A, rows: [row('screen', 'denied')], expected: [{ permissionId: 'screen', cause: 'revoked_or_reset', fromFingerprint: IDENTITY_A.fingerprint, toFingerprint: IDENTITY_A.fingerprint }] },
    { name: 'prev granted + denied + fp changed -> identity_changed', prev: prevA, identity: IDENTITY_B, rows: [row('screen', 'denied')], expected: [{ permissionId: 'screen', cause: 'identity_changed', fromFingerprint: IDENTITY_A.fingerprint, toFingerprint: IDENTITY_B.fingerprint, legacyPaths: ['/opt/client-a'] }] },
    { name: 'prev granted + not_determined + fp changed -> identity_changed', prev: prevA, identity: IDENTITY_B, rows: [row('screen', 'not_determined')], expected: [{ permissionId: 'screen', cause: 'identity_changed', fromFingerprint: IDENTITY_A.fingerprint, toFingerprint: IDENTITY_B.fingerprint, legacyPaths: ['/opt/client-a'] }] },
    { name: 'no prev + bundle + denied -> cutover', prev: null, identity: { ...IDENTITY_B, kind: 'bundle' }, rows: [row('screen', 'denied')], expected: [{ permissionId: 'screen', cause: 'cutover', fromFingerprint: null, toFingerprint: IDENTITY_B.fingerprint }] },
    { name: 'no prev + path + denied -> never_granted', prev: null, identity: IDENTITY_B, rows: [row('screen', 'denied')], expected: [{ permissionId: 'screen', cause: 'never_granted', fromFingerprint: null, toFingerprint: IDENTITY_B.fingerprint }] },
    { name: 'prev without a grant + denied -> never_granted', prev: { ...prevA, grants: {} }, identity: IDENTITY_A, rows: [row('screen', 'denied')], expected: [{ permissionId: 'screen', cause: 'never_granted', fromFingerprint: IDENTITY_A.fingerprint, toFingerprint: IDENTITY_A.fingerprint }] },
    { name: 'prev granted + not_determined + same fp -> revoked_or_reset (TCC reset)', prev: prevA, identity: IDENTITY_A, rows: [row('screen', 'not_determined')], expected: [{ permissionId: 'screen', cause: 'revoked_or_reset', fromFingerprint: IDENTITY_A.fingerprint, toFingerprint: IDENTITY_A.fingerprint }] },
  ];
  for (const testCase of cases) {
    assert.deepEqual(diffLedger(testCase.prev, testCase.identity, testCase.rows), testCase.expected, testCase.name);
  }
});

// ---- nextLedger ---------------------------------------------------------------------------

test('nextLedger records only granted rows, keeps a lost record, and moves grants to previous on identity change', () => {
  const stamp = new Date('2026-01-02T03:04:05.000Z');
  const rows = [row('screen', 'granted'), row('fda', 'denied'), row('calendars', 'unknown')];
  const first = nextLedger(null, IDENTITY_A, rows, { now: stamp });
  assert.equal(first.schema, LEDGER_SCHEMA);
  assert.deepEqual(first.grants, { screen: { status: 'granted', verifiedAt: stamp.toISOString() } });
  assert.equal(first.updatedAt, stamp.toISOString());
  assert.deepEqual(first.legacyClients, []);

  // same identity, screen now lost -> keep the record and add lostAt; history survives
  const afterLoss = nextLedger(first, IDENTITY_A, [row('screen', 'denied')], { now: new Date('2026-02-02T00:00:00.000Z') });
  assert.deepEqual(afterLoss.grants.screen, { status: 'granted', verifiedAt: stamp.toISOString(), lostAt: '2026-02-02T00:00:00.000Z' });
  assert.equal('previous' in afterLoss, false);

  // a new identity carries the old grants under previous (one level only)
  const bumped = nextLedger(afterLoss, IDENTITY_B, [row('screen', 'granted')], { now: new Date('2026-03-02T00:00:00.000Z') });
  assert.deepEqual(bumped.grants, { screen: { status: 'granted', verifiedAt: '2026-03-02T00:00:00.000Z' } });
  assert.deepEqual(bumped.previous, { identity: IDENTITY_A, grants: afterLoss.grants });
  assert.ok(bumped.legacyClients.includes('client-a'));
  assert.equal('previous' in (bumped.previous || {}), false);

  // a third identity replaces previous (never nests)
  const bumpedAgain = nextLedger(bumped, { ...IDENTITY_A, clientId: 'client-c', fingerprint: 'fpcccc0000000000' }, [], { now: stamp });
  assert.deepEqual(Object.keys(bumpedAgain.previous), ['identity', 'grants']);
  assert.equal(bumpedAgain.previous.identity.clientId, 'client-b');
  assert.ok(bumpedAgain.legacyClients.includes('client-a'));
  assert.ok(bumpedAgain.legacyClients.includes('client-b'));
});

test('nextLedger de-duplicates legacyClients', () => {
  const ledger = nextLedger({ schema: 1, identity: IDENTITY_A, grants: {}, legacyClients: ['x', 'y'] }, IDENTITY_B, [], { legacyClients: ['y', 'client-a', 'x'] });
  assert.deepEqual([...ledger.legacyClients].sort(), ['client-a', 'x', 'y']);
});

test('nextLedger keeps a record but adds no lostAt for unknown/unavailable on the same identity', () => {
  const prev = { schema: 1, identity: IDENTITY_A, grants: { screen: { status: 'granted', verifiedAt: 't0' } }, legacyClients: [] };
  const ledger = nextLedger(prev, IDENTITY_A, [row('screen', 'unknown')]);
  assert.deepEqual(ledger.grants.screen, { status: 'granted', verifiedAt: 't0' });
});

// ---- writeLedger ------------------------------------------------------------------

test('writeLedger writes mode 0600 and leaves valid JSON', () => {
  const dir = tempDir('write');
  const file = path.join(dir, 'permissions-ledger.json');
  const obj = nextLedger(null, IDENTITY_A, [row('screen', 'granted')], { now: new Date(0) });
  writeLedger(file, obj);
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.deepEqual(readLedger(file), obj);
  assert.equal(fs.readFileSync(file, 'utf8').endsWith('\n'), true);
});

test('writeLedger: a crash before rename leaves the previous file intact and parseable', () => {
  const dir = tempDir('crash');
  const file = path.join(dir, 'permissions-ledger.json');
  const first = nextLedger(null, IDENTITY_A, [row('screen', 'granted')], { now: new Date(0) });
  writeLedger(file, first);
  const throwingFs = Object.assign({}, fs, { renameSync() { throw new Error('simulated crash before rename'); } });
  const second = nextLedger(null, IDENTITY_B, [row('screen', 'denied')], { now: new Date(1) });
  assert.throws(() => writeLedger(file, second, { fs: throwingFs }), /simulated crash before rename/);
  assert.deepEqual(readLedger(file), first);
});

// ---- dismissKey -------------------------------------------------------------------

// ---- the per-Mac DECLINE map ------------------------------------------

test('a decline records the row id, the time and the need kinds it was made against', () => {
  const stamp = new Date('2026-12-05T01:02:03.000Z');
  const ledger = withDecline({ schema: 1, identity: IDENTITY_A, grants: {} }, 'fda', ['imessage'], stamp);
  assert.deepEqual(declinedFor(ledger, 'fda'), { at: stamp.toISOString(), needKinds: ['imessage'] });
  assert.equal(declinedFor(ledger, 'screen'), null, 'a row the owner never declined has no entry');
  assert.equal(ledger.schema, 1, 'the decline rides the ledger, it never replaces it');
  assert.deepEqual(ledger.identity, IDENTITY_A);
  // Pure: the input object is untouched, and a second decline adds to the same map.
  const input = { schema: 1, identity: IDENTITY_A, grants: {} };
  const before = JSON.stringify(input);
  withDecline(input, 'fda', ['imessage'], stamp);
  assert.equal(JSON.stringify(input), before, 'withDecline never mutates its input');
  const both = withDecline(ledger, 'screen', ['imessage', 'network_sessions'], stamp);
  assert.deepEqual(Object.keys(both.declined).sort(), ['fda', 'screen']);
  // Idempotent: declining the same row again replaces its entry (never duplicates it).
  const again = withDecline(both, 'fda', ['imessage', 'network_sessions'], stamp);
  assert.deepEqual(declinedFor(again, 'fda').needKinds, ['imessage', 'network_sessions']);
});

test('the decline survives the ledger write/read round-trip and a re-probe', () => {
  const dir = tempDir('decline');
  const file = path.join(dir, 'permissions-ledger.json');
  const written = withDecline(nextLedger(null, IDENTITY_A, [row('fda', 'denied')], { now: new Date(0) }), 'fda', ['imessage'], new Date(0));
  writeLedger(file, written);
  const read = readLedger(file);
  assert.deepEqual(declinedFor(read, 'fda'), { at: new Date(0).toISOString(), needKinds: ['imessage'] });
  // A re-probe writes the ledger again — the decline must still be there (it is the owner's, not the probe's).
  const reprobed = nextLedger(read, IDENTITY_A, [row('fda', 'denied')], { now: new Date('2026-12-06T00:00:00.000Z') });
  assert.deepEqual(declinedFor(reprobed, 'fda'), { at: new Date(0).toISOString(), needKinds: ['imessage'] });
  writeLedger(file, reprobed);
  assert.deepEqual(declinedFor(readLedger(file), 'fda'), { at: new Date(0).toISOString(), needKinds: ['imessage'] });
  // ... and a fresh ledger with no decline field still reads as (and keeps) an empty map.
  assert.deepEqual(declinedMap({ schema: 1, identity: IDENTITY_A, grants: {} }), {});
  assert.deepEqual(nextLedger(null, IDENTITY_A, []).declined, {});
});

test('withoutDecline removes just that row and is a safe no-op otherwise', () => {
  const ledger = withDecline(withDecline(nextLedger(null, IDENTITY_A, []), 'fda', ['imessage']), 'screen', []);
  const cleared = withoutDecline(ledger, 'fda');
  assert.equal(declinedFor(cleared, 'fda'), null);
  assert.deepEqual(declinedFor(cleared, 'screen'), { at: declinedFor(ledger, 'screen').at, needKinds: [] });
  assert.deepEqual(withoutDecline(ledger, 'nope').declined, ledger.declined, 'an unknown row changes nothing');
  assert.equal(withoutDecline(null, 'fda'), null, 'no ledger: nothing to clear');
  // The owner's own evidence for the OTHER row is untouched, and the input object is not mutated.
  assert.deepEqual(Object.keys(ledger.declined).sort(), ['fda', 'screen']);
});

test('declineCovers is true only while every CURRENT need kind was declined', () => {
  const entry = { at: 't0', needKinds: ['imessage'] };
  assert.equal(declineCovers(entry, ['imessage']), true);
  assert.equal(declineCovers(entry, []), true, 'a row with no evidence is covered (nothing new)');
  assert.equal(declineCovers(entry, ['imessage', 'network_sessions']), false, 'a NEW need kind is new evidence');
  assert.equal(declineCovers(entry, ['network_sessions']), false);
  assert.equal(declineCovers(null, ['imessage']), false, 'no decline covers nothing');
  assert.equal(declineCovers({}, ['imessage']), false);
  assert.equal(declineCovers({ needKinds: 'nope' }, []), false);
});

test('probe (unlisted shapes): a corrupt `declined` field never throws and reads as no decline', () => {
  for (const bad of ['nope', 42, [], null, undefined, { fda: 'x' }, { fda: [] }, { fda: null }]) {
    assert.deepEqual(declinedMap({ schema: 1, declined: bad }), {}, JSON.stringify(bad));
    assert.equal(declinedFor({ schema: 1, declined: bad }, 'fda'), null, JSON.stringify(bad));
    // A decline written over a corrupt map starts clean rather than inheriting the garbage.
    assert.deepEqual(withDecline({ schema: 1, declined: bad }, 'fda', ['imessage']).declined.fda.needKinds, ['imessage']);
  }
  // Bounded, never a throw: a hostile map with a huge/odd key set is normalised, not trusted.
  const hostile = { schema: 1, declined: { '': { at: 't', needKinds: ['x'] }, fda: { at: 7, needKinds: [1, 'imessage', 'imessage', null] } } };
  assert.deepEqual(declinedMap(hostile), { fda: { at: '', needKinds: ['imessage'] } });
  assert.equal(withDecline(null, '', ['imessage']).declined.fda, undefined, 'an empty row id is a no-op');
  assert.match(withDecline(undefined, 'fda').declined.fda.at, /^\d{4}-\d{2}-\d{2}T/, 'no base ledger still yields a bounded, stamped entry');
  assert.deepEqual(declinedMap('not a ledger'), {});
});

test('dismissKey is stable for a fingerprint and differs when the fingerprint changes', () => {
  const base = { permissionId: 'screen', cause: 'revoked_or_reset', fromFingerprint: 'aaaa', toFingerprint: 'aaaa' };
  assert.equal(dismissKey(base), 'perm-loss:screen:aaaa');
  assert.equal(dismissKey({ ...base }), 'perm-loss:screen:aaaa');
  assert.notEqual(dismissKey({ ...base, toFingerprint: 'bbbb' }), dismissKey(base));
  assert.equal(dismissKey({ permissionId: 'fda', fromFingerprint: null, toFingerprint: null }), 'perm-loss:fda:none');
  assert.equal(dismissKey({ permissionId: 'fda', fromFingerprint: 'zz' }), 'perm-loss:fda:zz');
});
