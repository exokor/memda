'use strict';

// The "Sweep meta-test". Drives the real sweep
// module (lib/restricted-host-sweep.js) against a hermetic fixture DB built
// with the real schema (via brain.initDb), never the live brain.
//
// CTM-launched shells inherit CTM_PROCESS_ROLE, which trips brain.js's
// sqlite-owner-guard against a brand-new temp DB. Clear it before requiring
// brain.js (see tests/rule-host-hygiene.test.js, tests/brain-write-lock-probes.test.js).
delete process.env.CTM_PROCESS_ROLE;

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const brain = require('../brain.js');
const Database = require('better-sqlite3');
const { sweepRestrictedHostText, listRestrictedHosts, resolveDataDir, SWEEP_PROVENANCE_TAG } = require('../lib/restricted-host-sweep');

const HOST = 'restricted-host.example.invalid'; // fixture convention, never a real hostname

let testDir;
let testDbPath;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-restricted-host-sweep-'));
  testDbPath = path.join(testDir, 'test-brain.db');
  // Build the real schema (knowledge/memories tables + all migrations)
  // through the real brain module, then close it — the sweep itself never
  // goes through brain.initDb() (it must not run migrations/WAL setup
  // against a report-only target), so tests exercise it exactly the way the
  // CLI does: a bare better-sqlite3 handle against a path it did not open.
  brain.initDb(testDbPath);
  brain.closeDb();
}

function teardownTestDb() {
  if (testDir && fs.existsSync(testDir)) {
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

function rawDb() {
  return new Database(testDbPath);
}

const nowIso = () => new Date().toISOString();

function insertRawKnowledge(db, { id, category = 'rule', subject = 'user', predicate = 'x', object = 'y', metadataJson = null }) {
  db.prepare(`
    INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, metadata_json)
    VALUES (?, ?, ?, ?, ?, 0.9, ?, ?, ?)
  `).run(id, category, subject, predicate, object, nowIso(), nowIso(), metadataJson);
}

function insertRawMemory(db, { id, subject = null, content = 'x', contentRaw = null, metadata = null }) {
  db.prepare(`
    INSERT INTO memories (id, source, memory_type, subject, content, content_raw, metadata, timestamp)
    VALUES (?, 'test', 'note', ?, ?, ?, ?, ?)
  `).run(id, subject, content, contentRaw, metadata, nowIso());
}

function getKnowledge(db, id) {
  return db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id);
}

function getMemory(db, id) {
  return db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
}

describe('restricted-host-sweep', () => {
  beforeEach(() => setupTestDb());
  afterEach(() => teardownTestDb());

  it('hygiene sources resolve the data dir, never a literal .memda/data path', () => {
    const files = [
      path.join(__dirname, '..', 'lib', 'restricted-host-sweep.js'),
      path.join(__dirname, '..', 'bin', 'restricted-host-sweep.js'),
    ];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(source, /\.memda\/data\b/, `${path.basename(file)} must not contain a literal .memda/data path`);
    }
    // The registry function itself must delegate, not reimplement.
    assert.equal(typeof resolveDataDir, 'function');
    assert.equal(resolveDataDir(), brain.dataDirForNewDb());
  });

  // The registry's CONTENT is the plugin host's to decide: this tree registers restricted hosts
  // from a bundled private plugin, the public export ships no such plugin (empty). Pinning a
  // length would pass here and fail there; pinning delegation holds in both.
  it('registry: listRestrictedHosts is the plugin-host registry, never a reimplementation', () => {
    const hosts = listRestrictedHosts();
    assert.ok(Array.isArray(hosts));
    assert.deepEqual(hosts, require('@memda/shared/plugin-host').listRestrictedHosts());
  });

  it('sweep meta-test: all 5 column shapes + stale-allow + already-redacted, dryRun mutates nothing (byte-identical)', async () => {
    const db = rawDb();
    try {
      insertRawKnowledge(db, { id: 'k-subject', category: 'rule', subject: HOST, predicate: 'is denylisted for', object: 'CTM development' });
      insertRawKnowledge(db, { id: 'k-predicate', category: 'fact', subject: 'ctm', predicate: `reaches out to ${HOST} sometimes`, object: 'unrelated' });
      insertRawKnowledge(db, { id: 'k-object', category: 'incident', subject: 'ctm', predicate: 'logged a call to', object: `https://${HOST}/api once` });
      insertRawKnowledge(db, { id: 'k-metadata', category: 'fact', subject: 'ctm', predicate: 'notes', object: 'nothing host-bearing here', metadataJson: JSON.stringify({ note: `saw ${HOST} in a trace` }) });
      insertRawKnowledge(db, { id: 'k-stale-allow', category: 'rule', subject: 'ctm', predicate: 'learned durable rule', object: `Allowed: Network(${HOST})` });
      insertRawKnowledge(db, {
        id: 'k-already-redacted',
        category: 'rule',
        subject: 'user',
        predicate: 'does-not-authorize-network-access-to',
        object: '[restricted host] for CTM/Memda local coding sessions',
        metadataJson: JSON.stringify({ restricted_hosts: [HOST] }),
      });
      insertRawMemory(db, { id: 'm-content', content: `pinged ${HOST} directly`, metadata: null });
      insertRawMemory(db, { id: 'm-content-raw', content: 'ok', contentRaw: `raw payload mentioned ${HOST}` });
      insertRawMemory(db, { id: 'm-clean', content: 'nothing to see here' });
    } finally {
      db.close();
    }

    const before = fs.readFileSync(testDbPath);
    const result = await sweepRestrictedHostText({ dbPath: testDbPath, hosts: [HOST], dryRun: true });
    const after = fs.readFileSync(testDbPath);
    assert.deepEqual(before, after, 'dryRun must not mutate the database file at all');

    assert.equal(result.scanned, 9);
    assert.equal(result.knowledgeRedacted, 4, 'k-subject, k-predicate, k-object, k-metadata');
    assert.equal(result.staleAllowCorrected, 1, 'k-stale-allow');
    assert.equal(result.memoriesRedacted, 2, 'm-content, m-content-raw');
    assert.ok(!result.knowledgeIds.includes('k-already-redacted'), 'already-redacted row must be a no-op');
    assert.ok(!result.memoryIds.includes('m-clean'));
  });

  it('apply: redacts all TEXT-column occurrences, corrects the stale-allow row with provenance, leaves already-redacted rows untouched, and is idempotent on a second run', async () => {
    const db = rawDb();
    try {
      insertRawKnowledge(db, { id: 'k-subject', category: 'rule', subject: HOST, predicate: 'is denylisted for', object: 'CTM development' });
      insertRawKnowledge(db, { id: 'k-object', category: 'incident', subject: 'ctm', predicate: 'logged a call to', object: `https://${HOST}/api once` });
      insertRawKnowledge(db, { id: 'k-stale-allow', category: 'rule', subject: 'ctm', predicate: 'learned durable rule', object: `Allowed: Network(${HOST})` });
      insertRawKnowledge(db, {
        id: 'k-already-redacted',
        category: 'rule',
        subject: 'user',
        predicate: 'does-not-authorize-network-access-to',
        object: '[restricted host] for CTM/Memda local coding sessions',
        metadataJson: JSON.stringify({ restricted_hosts: [HOST] }),
      });
      insertRawMemory(db, { id: 'm-content', content: `pinged ${HOST} directly` });
    } finally {
      db.close();
    }

    const alreadyRedactedBefore = (() => {
      const d = rawDb();
      try { return getKnowledge(d, 'k-already-redacted'); } finally { d.close(); }
    })();

    const first = await sweepRestrictedHostText({ dbPath: testDbPath, hosts: [HOST], dryRun: false });
    assert.equal(first.knowledgeRedacted, 2);
    assert.equal(first.staleAllowCorrected, 1);
    assert.equal(first.memoriesRedacted, 1);

    const d1 = rawDb();
    let staleRow;
    let alreadyRedactedAfterFirst;
    let subjectRow;
    let objectRow;
    let memRow;
    try {
      staleRow = getKnowledge(d1, 'k-stale-allow');
      alreadyRedactedAfterFirst = getKnowledge(d1, 'k-already-redacted');
      subjectRow = getKnowledge(d1, 'k-subject');
      objectRow = getKnowledge(d1, 'k-object');
      memRow = getMemory(d1, 'm-content');
    } finally {
      d1.close();
    }

    // Zero TEXT-column (subject/predicate/object/content/content_raw)
    // occurrences after apply — metadata_json/metadata's restricted_hosts
    // array is the one sanctioned place the raw host still lives.
    for (const row of [staleRow, alreadyRedactedAfterFirst, subjectRow, objectRow]) {
      const text = `${row.subject || ''} ${row.predicate || ''} ${row.object || ''}`;
      assert.equal(text.toLowerCase().includes(HOST.toLowerCase()), false, `row ${row.id} TEXT columns must be host-free`);
    }
    assert.equal(memRow.content.includes(HOST), false);
    assert.deepEqual(JSON.parse(subjectRow.metadata_json).restricted_hosts, [HOST]);
    assert.deepEqual(JSON.parse(objectRow.metadata_json).restricted_hosts, [HOST]);
    assert.deepEqual(JSON.parse(memRow.metadata).restricted_hosts, [HOST]);

    // Stale-allow correction: content rewritten, provenance stamped.
    assert.match(staleRow.object, /\[restricted host\]/);
    assert.doesNotMatch(staleRow.object, /Allowed/i);
    const staleMeta = JSON.parse(staleRow.metadata_json);
    assert.equal(staleMeta.corrected_by, SWEEP_PROVENANCE_TAG);
    assert.equal(staleMeta.previous_assertion, 'allow');
    assert.ok(staleMeta.corrected_at);
    assert.deepEqual(staleMeta.restricted_hosts, [HOST]);

    // Already-redacted row untouched byte-for-byte.
    assert.deepEqual(alreadyRedactedAfterFirst, alreadyRedactedBefore);

    // Idempotence: second apply is a no-op.
    const beforeSecond = fs.readFileSync(testDbPath);
    const second = await sweepRestrictedHostText({ dbPath: testDbPath, hosts: [HOST], dryRun: false });
    const afterSecond = fs.readFileSync(testDbPath);
    assert.equal(second.knowledgeRedacted, 0);
    assert.equal(second.staleAllowCorrected, 0);
    assert.equal(second.memoriesRedacted, 0);
    assert.deepEqual(beforeSecond, afterSecond, 'second apply must be byte-identical to the first apply result');
  });

  it('ambiguous stale-allow pattern is skipped, not guessed at', async () => {
    const OTHER_HOST = 'other-host.example.invalid';
    const db = rawDb();
    try {
      insertRawKnowledge(db, {
        id: 'k-ambiguous',
        category: 'rule',
        subject: 'ctm',
        predicate: 'learned durable rule',
        object: `Allowed: Network(${HOST}) and also mentions ${OTHER_HOST}`,
      });
    } finally {
      db.close();
    }

    const result = await sweepRestrictedHostText({ dbPath: testDbPath, hosts: [HOST, OTHER_HOST], dryRun: true });
    assert.equal(result.staleAllowCorrected, 0);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].id, 'k-ambiguous');
    assert.match(result.skipped[0].reason, /ambiguous/i);
  });

  it('sweeping the SAME file the live process already has open writes through brain.ensureDb(), not a second raw connection', async () => {
    // setupTestDb() already opened-then-closed brain at testDbPath for the other tests in this
    // file (by design — the sweep normally targets a db it did NOT open). This test is the one
    // exception: it keeps brain's OWN connection open and points the sweep at that same path.
    brain.initDb(testDbPath);
    try {
      insertRawKnowledge(brain.getDb(), {
        id: 'k-live-brain-db',
        category: 'rule',
        subject: 'ctm',
        predicate: 'learned durable rule',
        object: `Allowed: Network(${HOST})`,
      });
      let ensureDbCalls = 0;
      const originalEnsureDb = brain.ensureDb;
      brain.ensureDb = (...args) => {
        ensureDbCalls += 1;
        return originalEnsureDb.apply(brain, args);
      };
      let result;
      try {
        result = await sweepRestrictedHostText({ dbPath: testDbPath, hosts: [HOST], dryRun: false });
      } finally {
        brain.ensureDb = originalEnsureDb;
      }
      assert.equal(result.staleAllowCorrected, 1);
      assert.ok(
        ensureDbCalls >= 1,
        'sweeping the live open db must call brain.ensureDb() — a second raw better-sqlite3 ' +
        'handle on the SAME file the daemon already owns is the hazard this fix closes'
      );
      // Prove the write actually landed, read back through brain's OWN handle (not a second,
      // possibly out-of-sync connection).
      const row = getKnowledge(brain.getDb(), 'k-live-brain-db');
      assert.doesNotMatch(row.object, new RegExp(HOST));
    } finally {
      brain.closeDb();
    }
  });
});
