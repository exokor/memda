'use strict';

// The outbound-only pool member: the uplink REMEMBERS the origin a proof PASSED for,
// outside the machine row, so a coordinator row that has lost its relay origin (`peer:{}`, `lanTls:null`,
// own relay off) can still be offered one — and re-prove it — on a later boot.
//
// Tier: unit. No server, no port, no db: the module is pure file I/O against a per-test temp data dir
// (`tempDataDir` — nothing is written in-tree). Generic names only.
//
//   A passing proof's origin is written; the write is atomic (tmp + rename, no tmp left behind)
//   A missing / corrupt / unreadable memory file yields no candidates and never throws
//   plus  the shape rules the dial list needs: https ORIGIN only, de-duped, newest first, capped at 4

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const memory = require('../lib/pool-uplink-origin-memory');
const { tempDataDir } = require('./helpers/lib-test-home');

// Generic fixtures only — no real host, IP or company anywhere.
const RELAY = 'https://c.r.example.test';
const RELAY_2 = 'https://d.r.example.test';
const RELAY_3 = 'https://e.r.example.test';
const RELAY_4 = 'https://f.r.example.test';
const RELAY_5 = 'https://g.r.example.test';
const COORD = 'coord';

// =============================================================================================
// A passing relay proof writes the origin; a read returns exactly it
// =============================================================================================

test('rememberOrigin writes the origin and readRememberedOrigins reads it back', (t) => {
  const dir = tempDataDir(t);
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [], 'a missing file remembers nothing');

  assert.equal(memory.rememberOrigin(COORD, RELAY, { dataDir: dir, now: 1_700 }), true, 'the write reports success');
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY]);

  const raw = JSON.parse(fs.readFileSync(memory.filePath(dir), 'utf8'));
  assert.equal(raw.version, memory.VERSION);
  assert.deepEqual(raw.coordinators[COORD], [{ url: RELAY, at: 1_700, provenAt: 1_700 }],
    'stored as v2 {url, at, provenAt}');
  // Atomic write: the tmp sibling the rename came from is gone.
  const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'no tmp file survives a successful atomic write');
});

test('a FAILING proof writes nothing — rememberOrigin is simply not called for a failure', (t) => {
  const dir = tempDataDir(t);
  // The proof path only calls rememberOrigin on a PASS; this pins the module's contract that an unset
  // (or non-https) url is a no-op, never a surprise row.
  assert.equal(memory.rememberOrigin(COORD, '', { dataDir: dir }), false, 'an empty url remembers nothing');
  assert.equal(memory.rememberOrigin(COORD, null, { dataDir: dir }), false, 'a null url remembers nothing');
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), []);
  assert.equal(fs.existsSync(memory.filePath(dir)), false, 'no file is created for a no-op');
});

// =============================================================================================
// A missing or corrupt file yields no candidates and no throw
// =============================================================================================

test('a corrupt memory file reads as empty and never throws', (t) => {
  const dir = tempDataDir(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(memory.filePath(dir), '{ this is not json');

  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [], 'corrupt ⇒ nothing remembered');
  // A corrupt file must not stop a later write from repairing it.
  assert.equal(memory.rememberOrigin(COORD, RELAY, { dataDir: dir }), true);
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY]);
});

test('a structurally wrong but parseable file reads as empty', (t) => {
  const dir = tempDataDir(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(memory.filePath(dir), JSON.stringify({ version: 1, coordinators: 'nope' }));
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), []);

  fs.writeFileSync(memory.filePath(dir), JSON.stringify([1, 2, 3]));
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), []);
});

test('an unwritable location swallows the fault (no throw) and reports false', (t) => {
  const dir = tempDataDir(t);
  // Point dataDir at an existing FILE: mkdirSync/writeFileSync must fail, and the module must swallow it.
  const fileAsDir = path.join(dir, 'not-a-dir');
  fs.writeFileSync(fileAsDir, 'x');
  assert.doesNotThrow(() => memory.rememberOrigin(COORD, RELAY, { dataDir: fileAsDir }));
  assert.equal(memory.rememberOrigin(COORD, RELAY, { dataDir: fileAsDir }), false, 'a write fault is reported as false');
});

// =============================================================================================
// shape rules — https origin only, de-duped, newest first, capped
// =============================================================================================

test('shape: only an https ORIGIN is remembered (http, a path, a query, junk are all refused)', (t) => {
  const dir = tempDataDir(t);
  for (const bad of ['http://c.r.example.test', `${RELAY}/path`, `${RELAY}?x=1`, 'not a url', 'ftp://c.r.example.test', '']) {
    assert.equal(memory.rememberOrigin(COORD, bad, { dataDir: dir }), false, `refused: ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), []);
  // A trailing slash is normalized to the origin form, never stored raw.
  assert.equal(memory.rememberOrigin(COORD, `${RELAY}/`, { dataDir: dir }), true);
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY]);
});

test('shape: newest first, de-duplicated, capped at ORIGINS_MAX', (t) => {
  const dir = tempDataDir(t);
  for (const [i, url] of [RELAY, RELAY_2, RELAY_3, RELAY_4, RELAY_5].entries()) {
    memory.rememberOrigin(COORD, url, { dataDir: dir, now: 1_000 + i });
  }
  const remembered = memory.readRememberedOrigins(COORD, { dataDir: dir });
  assert.equal(remembered.length, memory.ORIGINS_MAX, 'capped at ORIGINS_MAX');
  assert.deepEqual(remembered, [RELAY_5, RELAY_4, RELAY_3, RELAY_2], 'newest first, oldest evicted');

  // Re-remembering an existing origin moves it to the front without duplicating it.
  memory.rememberOrigin(COORD, RELAY_3, { dataDir: dir, now: 2_000 });
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY_3, RELAY_5, RELAY_4, RELAY_2]);
});

test('shape: two coordinators never share a row', (t) => {
  const dir = tempDataDir(t);
  memory.rememberOrigin('coord-a', RELAY, { dataDir: dir });
  memory.rememberOrigin('coord-b', RELAY_2, { dataDir: dir });
  assert.deepEqual(memory.readRememberedOrigins('coord-a', { dataDir: dir }), [RELAY]);
  assert.deepEqual(memory.readRememberedOrigins('coord-b', { dataDir: dir }), [RELAY_2]);
  assert.deepEqual(memory.readRememberedOrigins('coord-c', { dataDir: dir }), [], 'an unknown coordinator is empty');
  assert.deepEqual(memory.readRememberedOrigins('', { dataDir: dir }), [], 'an empty id is empty');
});

// =============================================================================================
// v2 entries, alias unions, forgetOrigin and rekeyRememberedOrigins
// =============================================================================================

test('a v1 file ({url, at}) reads with provenAt = at', (t) => {
  const dir = tempDataDir(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(memory.filePath(dir), JSON.stringify({ version: 1, coordinators: { [COORD]: [{ url: RELAY, at: 1_700 }] } }));

  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY], 'a v1 entry still reads');
  assert.deepEqual(memory.readRememberedEntries(COORD, { dataDir: dir }), [{ url: RELAY, provenAt: 1_700 }],
    'provenAt defaults to at for a v1 entry');
});

test('a write upgrades the file to v2 with provenAt on every entry', (t) => {
  const dir = tempDataDir(t);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(memory.filePath(dir), JSON.stringify({ version: 1, coordinators: { [COORD]: [{ url: RELAY, at: 1_700 }] } }));

  assert.equal(memory.rememberOrigin(COORD, RELAY_2, { dataDir: dir, now: 2_000 }), true);
  const raw = JSON.parse(fs.readFileSync(memory.filePath(dir), 'utf8'));
  assert.equal(raw.version, 2, 'the file is upgraded to v2 on write');
  assert.deepEqual(raw.coordinators[COORD], [
    { url: RELAY_2, at: 2_000, provenAt: 2_000 },
    { url: RELAY, at: 1_700, provenAt: 1_700 },
  ], 'newest first, every entry carrying provenAt');
});

test('readRememberedOrigins unions the id with its aliases, newest provenAt first', (t) => {
  const dir = tempDataDir(t);
  const ALIAS_A = 'coord-a-prior';
  const ALIAS_B = 'coord-b-prior';
  memory.rememberOrigin(ALIAS_A, RELAY, { dataDir: dir, now: 1_000 });
  memory.rememberOrigin(ALIAS_B, RELAY_2, { dataDir: dir, now: 3_000 });
  memory.rememberOrigin(COORD, RELAY_3, { dataDir: dir, now: 2_000 });

  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir, aliases: [ALIAS_A, ALIAS_B] }),
    [RELAY_2, RELAY_3, RELAY], 'all three ids unioned, newest provenAt first');
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY_3], 'without aliases only the id itself');
});

test('forgetOrigin sets foreignAt so the origin is never offered again; rememberOrigin clears it', (t) => {
  const dir = tempDataDir(t);
  memory.rememberOrigin(COORD, RELAY, { dataDir: dir, now: 1_000 });

  assert.equal(memory.forgetOrigin(COORD, RELAY, { dataDir: dir, now: 2_000 }), true);
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [], 'a forgotten origin is not offered');
  assert.deepEqual(memory.readRememberedEntries(COORD, { dataDir: dir }), [], 'nor listed as an entry');
  const raw = JSON.parse(fs.readFileSync(memory.filePath(dir), 'utf8'));
  assert.equal(raw.coordinators[COORD][0].foreignAt, 2_000, 'kept on disk for audit');

  // Re-proving it (rememberOrigin) revives it — the marker is cleared.
  assert.equal(memory.rememberOrigin(COORD, RELAY, { dataDir: dir, now: 3_000 }), true);
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY], 'revived');
  const raw2 = JSON.parse(fs.readFileSync(memory.filePath(dir), 'utf8'));
  assert.equal('foreignAt' in raw2.coordinators[COORD][0], false, 'a re-remember clears foreignAt');
});

test('forgetOrigin on an unknown url is a no-op (no write, no throw)', (t) => {
  const dir = tempDataDir(t);
  assert.equal(memory.forgetOrigin(COORD, RELAY, { dataDir: dir }), false);
  assert.equal(fs.existsSync(memory.filePath(dir)), false, 'nothing is created for a no-op');
});

test('rekeyRememberedOrigins merges from into to (to first) and deletes from', (t) => {
  const dir = tempDataDir(t);
  const ALIAS_A = 'coord-old';
  memory.rememberOrigin(ALIAS_A, RELAY, { dataDir: dir, now: 1_000 });
  memory.rememberOrigin(COORD, RELAY_2, { dataDir: dir, now: 2_000 });

  assert.equal(memory.rekeyRememberedOrigins(ALIAS_A, COORD, { dataDir: dir }), true);
  assert.deepEqual(memory.readRememberedOrigins(ALIAS_A, { dataDir: dir }), [], 'the old id is gone');
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY_2, RELAY], 'to first, then from');
  const raw = JSON.parse(fs.readFileSync(memory.filePath(dir), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(raw.coordinators, ALIAS_A), false, 'the from key is deleted');
});

test('rekeyRememberedOrigins dedupes a url held by both ids, and is a no-op for an absent from', (t) => {
  const dir = tempDataDir(t);
  const ALIAS_A = 'coord-old';
  memory.rememberOrigin(COORD, RELAY, { dataDir: dir, now: 2_000 });
  memory.rememberOrigin(ALIAS_A, RELAY, { dataDir: dir, now: 1_000 });

  memory.rekeyRememberedOrigins(ALIAS_A, COORD, { dataDir: dir });
  assert.deepEqual(memory.readRememberedOrigins(COORD, { dataDir: dir }), [RELAY], 'the shared url appears once');
  assert.equal(memory.rekeyRememberedOrigins('missing-id', COORD, { dataDir: dir }), false, 'nothing to move');
  assert.equal(memory.rekeyRememberedOrigins(COORD, COORD, { dataDir: dir }), false, 'same id is a no-op');
});

// =============================================================================================
// the production data dir — the module resolves getDataDir() when no seam is passed
// =============================================================================================

test('no dataDir seam: getDataDir() is used (CTM_DATA_DIR override honored)', (t) => {
  const dir = tempDataDir(t);
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    assert.equal(memory.rememberOrigin(COORD, RELAY, { now: 42 }), true);
    assert.deepEqual(memory.readRememberedOrigins(COORD), [RELAY]);
    assert.equal(fs.existsSync(path.join(dir, memory.FILE_NAME)), true);
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
  }
});
