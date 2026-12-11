'use strict';

// The owner-sent
// freshness reading, its coverage gaps and its service alert.
//
// Unit tier: the brain is the shared fixture (tests/helpers/temp-brain-db.js `cloneDb`, the same
// pattern tests/writing-pairs.test.js uses) and the alert store is a plain in-memory kv fake -- the
// same fake packages/agent/tests/service-alert-store.test.js uses. No live brain, no network.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cloneDb } = require('./helpers/temp-brain-db');
const {
  OWNER_SENT_SOURCES, DAY_MS, GAP_SAMPLE, MIN_ROWS,
  ownerSentFreshness, ownerSentFreshnessCached, freshnessGaps, reportStaleSources, sourceFreshness,
  parseStamp, TIME_COLUMNS,
} = require('../lib/source-freshness');
const writingPack = require('../memory/writing-pack');
const writingPairs = require('../memory/writing-pairs');
// The world-state note pass the daily voice-freshness job now calls.
const sourceNotes = require('../memory/source-freshness-notes');

// One fixed instant for every fixture: the ages below are then exact, never "about now".
const NOW = Date.parse('2026-11-15T12:00:00.000Z');
const FRESHNESS_FLAG = 'MEMDA_VOICE_FRESHNESS';
const MIN = 60000;

let dir;
let db;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-freshness-'));
});

after(() => {
  try { if (db) db.close(); } catch { /* expected: a fixture handle that was already released */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** One fresh fixture brain per test (cloneDb re-points the brain singleton at the copy). */
function freshBrain(name) {
  db = cloneDb(dir, { name });
  return db;
}

function insertOwnerRow({ id, source, memory_type, timestamp }) {
  db.prepare(
    `INSERT INTO memories
       (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, source, id, null, memory_type, 'outbound', `fixture ${id}`, null,
    new Date(timestamp).toISOString(), Math.round(timestamp),
  );
}

/** `count` rows `stepMs` apart, the newest at `newestMs`. */
function seedSeries({ prefix, source, memory_type, count, stepMs, newestMs }) {
  for (let i = 0; i < count; i += 1) {
    insertOwnerRow({ id: `${prefix}:${i}`, source, memory_type, timestamp: newestMs - i * stepMs });
  }
}

// The fixture: 100 slack rows 5 min apart ending 60 days before `newestBase`, 30 email rows
// 7 days apart with the newest 10 days before `newestBase`, and 5 imessage rows -- all three states in
// one brain. The pure-function tests pass NOW as `nowMs`; the pack path reads the real clock, so it
// seeds from `Date.now()` and never rots.
function seedAcFixture(name, newestBase = NOW) {
  freshBrain(name);
  seedSeries({
    prefix: 'slack', source: 'slack', memory_type: 'message_sent',
    count: 100, stepMs: 5 * MIN, newestMs: newestBase - 60 * DAY_MS,
  });
  seedSeries({
    prefix: 'email', source: 'email', memory_type: 'email_sent',
    count: 30, stepMs: 7 * DAY_MS, newestMs: newestBase - 10 * DAY_MS,
  });
  seedSeries({
    prefix: 'imessage', source: 'imessage', memory_type: 'message_sent',
    count: 5, stepMs: 3 * MIN, newestMs: newestBase - MIN,
  });
}

/** The same fixture for the pack path, whose `nowMs` is the real clock (the pack reads no time arg). */
function seedClockFixture(name) {
  seedAcFixture(name, Date.now());
}

function sourceOf(freshness, source) {
  return freshness.find((entry) => entry.source === source);
}

/** A `{getKv, setKv}` brain-kv fake -- the same contract lib/service-alert-store.js takes. */
function kvFake(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    getKv: (key) => store.get(key),
    setKv: (key, value) => { store.set(key, value); },
    _raw: store,
    alerts() {
      const raw = store.get('service_alerts');
      return raw ? JSON.parse(raw) : [];
    },
  };
}

/** The flag OFF for exactly one call, restored after (the pattern writing-pack-quality.test.js uses). */
async function withFreshnessFlagAsync(value, fn) {
  const saved = process.env[FRESHNESS_FLAG];
  if (value === undefined) delete process.env[FRESHNESS_FLAG]; else process.env[FRESHNESS_FLAG] = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env[FRESHNESS_FLAG]; else process.env[FRESHNESS_FLAG] = saved;
  }
}

describe('ownerSentFreshness', () => {
  test('the fixture reads stale (slack), fresh (email) and unknown (imessage) from one brain', () => {
    seedAcFixture('three-states.db');

    const freshness = ownerSentFreshness(db, { nowMs: NOW });
    assert.deepEqual(freshness.map((entry) => entry.source), ['slack', 'email', 'imessage'],
      'one entry per owner-sent source, in OWNER_SENT_SOURCES order');

    // 100 rows 5 min apart: p99 gap = 5 min, so the DAY_MS floor is the threshold.
    const slack = sourceOf(freshness, 'slack');
    assert.equal(slack.memory_type, 'message_sent');
    assert.equal(slack.rows_sampled, 100);
    assert.equal(slack.newest_at, new Date(NOW - 60 * DAY_MS).toISOString());
    assert.equal(slack.threshold_ms, DAY_MS);
    assert.equal(slack.age_ms, 60 * DAY_MS);
    assert.equal(slack.state, 'stale');

    // 30 rows 7 days apart: 2 * p99(7d) = 14 days, and the newest row is 10 days old.
    const email = sourceOf(freshness, 'email');
    assert.equal(email.memory_type, 'email_sent');
    assert.equal(email.rows_sampled, 30);
    assert.equal(email.threshold_ms, 14 * DAY_MS);
    assert.equal(email.age_ms, 10 * DAY_MS);
    assert.equal(email.state, 'fresh');

    // 5 rows: below MIN_ROWS, so the source is 'unknown' -- never stale, never fresh.
    const imessage = sourceOf(freshness, 'imessage');
    assert.equal(imessage.rows_sampled, 5);
    assert.equal(imessage.newest_at, null);
    assert.equal(imessage.threshold_ms, null);
    assert.equal(imessage.age_ms, null);
    assert.equal(imessage.state, 'unknown');

    assert.equal(MIN_ROWS, 20);
    assert.equal(GAP_SAMPLE, 500);
    assert.ok(Object.isFrozen(OWNER_SENT_SOURCES) && Object.isFrozen(OWNER_SENT_SOURCES[0]));
  });

  test('exactly MIN_ROWS rows is measurable; one fewer is unknown', () => {
    freshBrain('min-rows.db');
    seedSeries({
      prefix: 'imessage', source: 'imessage', memory_type: 'message_sent',
      count: MIN_ROWS, stepMs: 30 * MIN, newestMs: NOW - 30 * MIN,
    });
    assert.equal(sourceOf(ownerSentFreshness(db, { nowMs: NOW }), 'imessage').state, 'fresh');

    freshBrain('min-rows-below.db');
    seedSeries({
      prefix: 'imessage', source: 'imessage', memory_type: 'message_sent',
      count: MIN_ROWS - 1, stepMs: 30 * MIN, newestMs: NOW - 30 * MIN,
    });
    assert.equal(sourceOf(ownerSentFreshness(db, { nowMs: NOW }), 'imessage').state, 'unknown');
  });

  test('only owner-SENT rows count -- an inbound row of the same source never refreshes it', () => {
    freshBrain('inbound-only.db');
    // 30 INBOUND slack rows, newest 1 minute ago: none of them is owner-sent data.
    for (let i = 0; i < 30; i += 1) {
      db.prepare(
        `INSERT INTO memories
           (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(`in:${i}`, 'slack', `in:${i}`, null, 'message_received', 'inbound', 'inbound fixture', null,
        new Date(NOW - i * MIN).toISOString(), NOW - i * MIN);
    }
    const slack = sourceOf(ownerSentFreshness(db, { nowMs: NOW }), 'slack');
    assert.equal(slack.state, 'unknown', 'inbound rows are not the freshness signal');
    assert.equal(slack.rows_sampled, 0);
  });

  test('a db that cannot answer is unknown with the error named, never a throw', () => {
    const broken = { prepare() { throw new Error('no such table: memories'); } };
    const freshness = ownerSentFreshness(broken, { nowMs: NOW });
    assert.equal(freshness.length, 3);
    for (const entry of freshness) {
      assert.equal(entry.state, 'unknown');
      assert.match(entry.error, /no such table/);
    }
    assert.deepEqual(ownerSentFreshness(null, { nowMs: NOW }).map((entry) => entry.state),
      ['unknown', 'unknown', 'unknown']);
  });

  test('the cache is bypassable, so a seeded row is read on the next call (test seam)', () => {
    freshBrain('cache.db');
    seedSeries({
      prefix: 'slack', source: 'slack', memory_type: 'message_sent',
      count: 25, stepMs: 5 * MIN, newestMs: NOW - 60 * DAY_MS,
    });
    const cached = ownerSentFreshnessCached(db, { nowMs: NOW });
    assert.equal(sourceOf(cached, 'slack').state, 'stale');

    insertOwnerRow({ id: 'slack:fresh', source: 'slack', memory_type: 'message_sent', timestamp: NOW - MIN });
    assert.equal(sourceOf(ownerSentFreshnessCached(db, { nowMs: NOW }), 'slack').state, 'stale',
      'inside the cache window the reading is the memoized one');
    assert.equal(sourceOf(ownerSentFreshnessCached(db, { nowMs: NOW, useCache: false }), 'slack').state, 'fresh',
      'useCache:false reads the brain again');
  });
});

describe('freshnessGaps', () => {
  test('only the stale source contributes an owner_sent_stale gap, naming it and its bound', () => {
    seedAcFixture('gaps.db');
    const gaps = freshnessGaps(ownerSentFreshness(db, { nowMs: NOW }));

    assert.equal(gaps.length, 1, 'email is fresh and imessage unknown: neither is a gap');
    assert.equal(gaps[0].code, 'owner_sent_stale');
    assert.match(gaps[0].detail, /^slack sent messages last arrived /);
    assert.match(gaps[0].detail, /usual 24 h arrival gap$/);
    assert.match(gaps[0].next, /reconnect or re-run/);
    assert.deepEqual(freshnessGaps([]), []);
    assert.deepEqual(freshnessGaps(undefined), []);
  });
});

describe('the pack and the check carry the reading', () => {
  test('memda_writing_pack carries coverage.sources and the stale gap; MEMDA_VOICE_FRESHNESS=0 carries neither', async () => {
    seedClockFixture('pack.db');
    const args = { surface: 'slack_thread', genre: 'update', k: 2 };

    // The module function the MCP dispatch uses (writing-pack.execute is what mcp-server.js calls).
    const pack = await writingPack.execute('memda_writing_pack', args);
    const slack = sourceOf(pack.coverage.sources, 'slack');
    assert.equal(slack.state, 'stale');
    assert.equal(slack.threshold_ms, DAY_MS);
    assert.equal(sourceOf(pack.coverage.sources, 'email').state, 'fresh');
    const gap = pack.coverage.gaps.find((entry) => entry.code === 'owner_sent_stale');
    assert.ok(gap, 'the stale source is a coverage gap');
    assert.match(gap.detail, /^slack sent messages last arrived /);
    assert.equal(pack.coverage.complete, false, 'a pack drawn from stale data is not complete');

    // Flag off: the coverage object is the earlier one, byte for byte.
    const off = await withFreshnessFlagAsync('0', () => writingPack.execute('memda_writing_pack', args));
    assert.equal(Object.prototype.hasOwnProperty.call(off.coverage, 'sources'), false);
    assert.equal(off.coverage.gaps.some((entry) => entry.code === 'owner_sent_stale'), false);
    assert.deepEqual(Object.keys(off.coverage).sort(),
      ['complete', 'filtered', 'gaps'].sort(), 'no other coverage key appears');
  });

  test('memda_writing_check copies the same coverage (it inherits the pack’s)', async () => {
    seedClockFixture('check.db');
    const checked = await writingPack.execute('memda_writing_check', { surface: 'slack_thread', draft: 'The launch is on track.' });
    assert.equal(sourceOf(checked.coverage.sources, 'slack').state, 'stale');
    assert.ok(checked.coverage.gaps.some((entry) => entry.code === 'owner_sent_stale'));
  });
});

describe('reportStaleSources', () => {
  test('one voice alert per stale source, no duplicate on a second run, cleared by a fresh row', async () => {
    seedAcFixture('alerts.db');
    const kv = kvFake();

    const freshness = ownerSentFreshness(db, { nowMs: NOW });
    const first = await reportStaleSources(kv, freshness);
    assert.deepEqual(first.alerted, ['slack']);
    assert.deepEqual(first.cleared, ['email']);
    const voiceAlerts = () => kv.alerts().filter((alert) => alert.service === 'voice');
    assert.equal(voiceAlerts().length, 1);
    assert.equal(voiceAlerts()[0].type, 'owner_sent_stale:slack');
    assert.equal(voiceAlerts()[0].severity, 'warning');
    assert.match(voiceAlerts()[0].message, /^slack sent messages last arrived /);

    // A rerun replaces the same service+type alert instead of stacking a second one.
    const second = await reportStaleSources(kv, ownerSentFreshness(db, { nowMs: NOW }));
    assert.deepEqual(second.alerted, ['slack']);
    assert.equal(voiceAlerts().length, 1, 'still exactly one voice alert');

    // A fresh slack row arrives: the next run clears the alert.
    insertOwnerRow({ id: 'slack:fresh', source: 'slack', memory_type: 'message_sent', timestamp: NOW - MIN });
    const third = await reportStaleSources(kv, ownerSentFreshness(db, { nowMs: NOW }));
    assert.deepEqual(third.alerted, []);
    assert.equal(voiceAlerts().length, 0, 'a fresh source clears its own alert');
    assert.equal(kv.alerts().length, 0);
  });

  test('an unknown source neither raises nor clears anything', async () => {
    freshBrain('unknown-only.db');
    seedSeries({
      prefix: 'imessage', source: 'imessage', memory_type: 'message_sent',
      count: 5, stepMs: MIN, newestMs: NOW,
    });
    const kv = kvFake();
    const result = await reportStaleSources(kv, ownerSentFreshness(db, { nowMs: NOW }));
    assert.deepEqual(result, { alerted: [], cleared: [] });
    assert.equal(kv.alerts().length, 0);
  });

  test('the injected store seams are what the run calls', async () => {
    const adds = [];
    const clears = [];
    const freshness = [
      { source: 'slack', state: 'stale', newest_at: '2026-09-16T12:00:00.000Z', threshold_ms: DAY_MS },
      { source: 'email', state: 'fresh' },
      { source: 'imessage', state: 'unknown' },
    ];
    const result = await reportStaleSources({}, freshness, {
      addServiceAlert: async (kv, alert) => { adds.push(alert); },
      clearServiceAlerts: async (kv, match) => { clears.push(match); },
    });
    assert.deepEqual(adds, [{
      service: 'voice',
      type: 'owner_sent_stale:slack',
      severity: 'warning',
      message: 'slack sent messages last arrived 2026-09-16T12:00:00.000Z; owner-voice data is older than its usual 24 h arrival gap',
    }]);
    assert.deepEqual(result, { alerted: ['slack'], cleared: ['email'] });
    assert.equal(clears.length, 1);
    assert.equal(clears[0]({ service: 'voice', type: 'owner_sent_stale:email' }), true);
    assert.equal(clears[0]({ service: 'voice', type: 'owner_sent_stale:slack' }), false);
  });
});

describe('the daily job', () => {
  const logs = [];
  const log = { log: (...args) => logs.push(args.join(' ')), error: (...args) => logs.push(args.join(' ')) };

  test('the descriptor is a daily home job, and the flag claims no home slot when it is off', async () => {
    const block = writingPairs.voiceFreshnessJobDescriptor({ runIfHome: () => 'unused', log });
    assert.equal(block.name, 'voice-freshness');
    assert.equal(block.placement, 'home');
    assert.equal(block.intervalMs, DAY_MS);
    assert.equal(block.networkClass, 'local');
    assert.equal(block.startDelayMs, 20 * 60 * 1000);
    assert.ok(!('llm' === block.networkClass), 'a freshness probe never claims an LLM lane');

    const homeCalls = [];
    const off = writingPairs.voiceFreshnessJobDescriptor({
      runIfHome: (...args) => { homeCalls.push(args); return 'ran'; },
      log,
      deps: { openDb: () => { throw new Error('must not read'); } },
    });
    assert.deepEqual(await withFreshnessFlagAsync('0', () => off.run()), { skipped: 'flag_off' });
    assert.equal(homeCalls.length, 0, 'an off flag claims no home slot');
  });

  test('a stale source is alerted once, logged, and reported as stale_sources', async () => {
    const reported = [];
    const stale = [
      { source: 'slack', memory_type: 'message_sent', state: 'stale', newest_at: '2026-09-16T12:00:00.000Z', threshold_ms: DAY_MS },
      { source: 'email', memory_type: 'email_sent', state: 'fresh', newest_at: '2026-11-14T12:00:00.000Z', threshold_ms: DAY_MS },
      { source: 'imessage', memory_type: 'message_sent', state: 'unknown' },
    ];
    logs.length = 0;
    const block = writingPairs.voiceFreshnessJobDescriptor({
      runIfHome: (name, fn) => fn(),
      log,
      deps: {
        openDb: () => ({}),
        freshness: () => stale,
        kvStore: () => ({ getKv: () => null, setKv: () => {} }),
        reportStaleSources: async (kv, freshness) => {
          reported.push(freshness);
          return { alerted: ['slack'], cleared: ['email'] };
        },
      },
    });
    const result = await block.run();
    assert.deepEqual(result, { alerted: ['slack'], cleared: ['email'], stale_sources: ['slack'] });
    assert.equal(reported.length, 1);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Owner-sent source stale: slack/);
  });

  test('no brain on this host is reported, never an alert', async () => {
    logs.length = 0;
    const block = writingPairs.voiceFreshnessJobDescriptor({
      runIfHome: (name, fn) => fn(),
      log,
      deps: { openDb: () => null, freshness: () => { throw new Error('must not read'); } },
    });
    assert.deepEqual(await block.run(), { alerted: [], cleared: [], stale_sources: [] });
    assert.match(logs[0], /no brain database/);
  });
});

// Source freshness:
// a STOPPED data source becomes a visible world-state note. Generic and data-driven: the source set
// comes from `memories` (no hand-written list for this owner), the stale rule reuses the learned
// reader plus "older than 3 days", and the note crosses an INJECTED writer -- the same store
// `memda_fact` uses in production (brain/running-facts.js), a fake here.
describe('source freshness world-state notes', () => {
  const NOTES_FLAG = 'MEMDA_SOURCE_FRESHNESS_NOTES';

  /**
   * A `{write, resolve}` fact-writer fake modelling the store's own invariant: at most ONE active note
   * per `(source, memory_type)` (running-facts.js one-active-row-per-key). A second write while
   * still stale refreshes that note rather than stacking a copy.
   */
  function noteWriterFake() {
    const byKey = new Map();
    const calls = { writes: [], resolves: [] };
    return {
      calls,
      notes: () => [...byKey.values()],
      async write({ source, memory_type, text }) {
        calls.writes.push({ source, memory_type, text });
        const key = `${source}\u0000${memory_type}`;
        const prev = byKey.get(key);
        const note = {
          id: prev ? prev.id : `note:${byKey.size + 1}`,
          source,
          memory_type,
          text,
          revision: prev ? prev.revision + 1 : 1,
        };
        byKey.set(key, note);
        return { ok: true, id: note.id, noop: !!prev };
      },
      async resolve({ source, memory_type }) {
        calls.resolves.push({ source, memory_type });
        return { resolved: byKey.delete(`${source}\u0000${memory_type}`) };
      },
    };
  }

  async function withNotesFlag(value, fn) {
    const saved = process.env[NOTES_FLAG];
    if (value === undefined) delete process.env[NOTES_FLAG]; else process.env[NOTES_FLAG] = value;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete process.env[NOTES_FLAG]; else process.env[NOTES_FLAG] = saved;
    }
  }

  /** The `YYYY-MM-DD` the note text carries for a newest row at `ms`. */
  function ymd(ms) {
    return new Date(ms).toISOString().slice(0, 10);
  }

  /**
   * One row with BOTH stamps explicit: `timestamp` is the row's own message/event time, `ingested_at`
   * is when it ENTERED the brain (arrival is measured on `ingested_at`). The module-level
   * `insertOwnerRow` above is left untouched so the earlier tests stay byte-identical.
   */
  function insertRow({ id, source, memory_type, timestamp, ingested_at = timestamp }) {
    db.prepare(
      `INSERT INTO memories
         (id, source, source_id, source_channel, memory_type, direction, content, metadata, timestamp, occurred_at_ms, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, source, id, null, memory_type, 'outbound', `fixture ${id}`, null,
      new Date(timestamp).toISOString(), Math.round(timestamp), new Date(ingested_at).toISOString(),
    );
  }

  /** `count` rows `stepMs` apart with the newest at `newestMs`, each row's arrival also stamped. */
  function seedSeriesAt({ prefix, source, memory_type, count, stepMs, newestMs, ingestSkewMs = 0 }) {
    for (let i = 0; i < count; i += 1) {
      const ts = newestMs - i * stepMs;
      insertRow({ id: `${prefix}:${i}`, source, memory_type, timestamp: ts, ingested_at: ts + ingestSkewMs });
    }
  }

  /** `count` daily rows with the newest `ageDays` before NOW, plus the declared producer seam. */
  function seedDailySource(name, { source = 'email', memory_type = 'email_sent', count = 25, ageDays = 4, ingestSkewMs = 0 } = {}) {
    freshBrain(name);
    seedSeriesAt({ prefix: source, source, memory_type, count, stepMs: DAY_MS, newestMs: NOW - ageDays * DAY_MS, ingestSkewMs });
  }

  test('a 4-day-old daily source with a declared enabled producer yields exactly one note naming source, date and job', async () => {
    seedDailySource('notes-producer.db');
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({
      db,
      nowMs: NOW,
      writer,
      producerFor: (source) => (source === 'email'
        ? { name: 'system-gws-workspace', enabled: true, reason: 'no_accounts' }
        : null),
    });
    assert.equal(result.noted.length, 1, 'exactly one note');
    const note = result.noted[0];
    assert.equal(note.source, 'email');
    assert.equal(note.memory_type, 'email_sent');
    assert.equal(note.job, 'system-gws-workspace');
    assert.equal(note.text, `email not ingested since ${ymd(NOW - 4 * DAY_MS)}: system-gws-workspace no_accounts`);
    assert.equal(writer.notes().length, 1, 'the note landed in the writer');
  });

  test('the data-derived source set notes a stale source and invents no producer', async () => {
    seedDailySource('notes-no-producer.db', { count: 22, ageDays: 5 });
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW, writer });
    assert.equal(result.noted.length, 1);
    assert.equal(result.noted[0].job, null, 'no producer is declared, so none is named');
    assert.equal(result.noted[0].text, `email not ingested since ${ymd(NOW - 5 * DAY_MS)}`);
    // the data-derived set is the brain's own sources, never a hand-written list
    assert.deepEqual(sourceNotes.dataDerivedSources(db, { nowMs: NOW }), [{ source: 'email', memory_type: 'email_sent' }]);
  });

  test('a 1-day-old source writes no note', async () => {
    seedDailySource('notes-fresh.db', { ageDays: 1 });
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({
      db, nowMs: NOW, writer, producerFor: () => ({ name: 'system-gws-workspace', enabled: true }),
    });
    assert.deepEqual(result.noted, []);
    assert.equal(writer.notes().length, 0);
  });

  test('a source with fewer than MIN_ROWS rows writes no note', async () => {
    seedDailySource('notes-below-min-rows.db', { count: MIN_ROWS - 1, ageDays: 30 });
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({
      db, nowMs: NOW, writer, sources: [{ source: 'email', memory_type: 'email_sent' }],
    });
    assert.deepEqual(result.noted, [], 'an unmeasurable source is never a note');
    assert.deepEqual(sourceNotes.dataDerivedSources(db, { nowMs: NOW }), [], 'the data-derived set never even lists it');
  });

  test('two stale runs leave one note; a fresh run resolves it', async () => {
    seedDailySource('notes-rerun.db');
    const writer = noteWriterFake();
    const sources = [{ source: 'email', memory_type: 'email_sent' }];
    const run = () => sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW, writer, sources });

    assert.equal((await run()).noted.length, 1);
    const second = await run();
    assert.equal(second.noted.length, 1);
    assert.equal(writer.notes().length, 1, 'one note, not two');
    assert.equal(writer.notes()[0].revision, 2, 'the second run refreshed the same note');

    // A fresh row arrives: the next run resolves the note instead of leaving it stranded.
    insertRow({ id: 'email:fresh', source: 'email', memory_type: 'email_sent', timestamp: NOW - MIN });
    const third = await run();
    assert.equal(third.noted.length, 0);
    assert.deepEqual(third.resolved, [{ source: 'email', memory_type: 'email_sent' }]);
    assert.equal(writer.notes().length, 0, 'the note is retired when the source is fresh again');
  });

  test('a declared-but-disabled producer suppresses the source entirely', async () => {
    seedDailySource('notes-disabled-producer.db');
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({
      db, nowMs: NOW, writer, producerFor: () => ({ name: 'system-gws-workspace', enabled: false }),
    });
    assert.deepEqual(result.noted, []);
    assert.equal(writer.calls.writes.length, 0);
    assert.equal(writer.calls.resolves.length, 0, 'a disabled producer is skipped, not resolved');
  });

  test('the note is keyed by the (source, memory_type) pair: one stale type writes one note beside its fresh sibling', async () => {
    freshBrain('notes-pair.db');
    // Same source, two types: `email_sent` stopped 6 days ago, `email_received` arrived yesterday.
    seedSeriesAt({ prefix: 'sent', source: 'email', memory_type: 'email_sent', count: 25, stepMs: DAY_MS, newestMs: NOW - 6 * DAY_MS });
    seedSeriesAt({ prefix: 'recv', source: 'email', memory_type: 'email_received', count: 25, stepMs: DAY_MS, newestMs: NOW - 1 * DAY_MS });
    const writer = noteWriterFake();
    const run = () => sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW, writer });

    const first = await run();
    assert.deepEqual(first.noted.map((n) => `${n.source}/${n.memory_type}`), ['email/email_sent'],
      'only the stale type is noted — the two types must not share a key');
    assert.equal(writer.notes().length, 1);
    assert.equal(writer.notes()[0].memory_type, 'email_sent');

    const second = await run();
    assert.equal(second.noted.length, 1);
    assert.equal(writer.notes().length, 1, 'one active note for the stale type after a second run');
    assert.equal(writer.notes()[0].memory_type, 'email_sent');
    assert.deepEqual(second.resolved, [], 'the fresh sibling resolves no note of its own');
  });

  test('arrival is measured on ingested_at, not the row\'s own message time', async () => {
    freshBrain('notes-ingest.db');
    // A calendar feed: every row's own time is 30 days in the FUTURE, but the rows arrived 5 days ago.
    // Measuring `timestamp` would read this source as eternally fresh; arrival is what stopped.
    seedSeriesAt({
      prefix: 'cal', source: 'calendar', memory_type: 'calendar_event',
      count: 25, stepMs: DAY_MS, newestMs: NOW + 30 * DAY_MS, ingestSkewMs: -35 * DAY_MS,
    });
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW, writer });
    assert.equal(result.noted.length, 1, 'the source is stale by arrival although every row is in the future');
    assert.equal(result.noted[0].memory_type, 'calendar_event');
    // the default column is untouched: the same source read on `timestamp` is still fresh
    assert.equal(sourceFreshness(db, { source: 'calendar', memory_type: 'calendar_event' }, NOW).state, 'fresh');
  });

  test('a one-off import (newest row 60 days old) is not a live source and writes no note', async () => {
    seedDailySource('notes-one-off-import.db', { count: 30, ageDays: 60 });
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW, writer });
    assert.deepEqual(result.noted, [], 'a backfill that never ran on a cadence is not "not ingested"');
    assert.deepEqual(sourceNotes.dataDerivedSources(db, { nowMs: NOW }), []);
  });

  test('a source that stopped 10 days ago is live, and is noted', async () => {
    seedDailySource('notes-stopped.db', { count: 25, ageDays: 10 });
    const writer = noteWriterFake();
    const result = await sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW, writer });
    assert.equal(result.noted.length, 1);
    assert.equal(result.noted[0].source, 'email');
    assert.equal(result.noted[0].text, `email not ingested since ${ymd(NOW - 10 * DAY_MS)}`);
  });

  test('leaving the live window never resolves an existing note', async () => {
    seedDailySource('notes-stale-stays.db', { count: 25, ageDays: 10 });
    const writer = noteWriterFake();
    assert.equal((await sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW, writer })).noted.length, 1);
    // 40 days later the source is outside the 30-day window: absent from the set, so it is left alone.
    const later = await sourceNotes.runSourceFreshnessNotes({ db, nowMs: NOW + 40 * DAY_MS, writer });
    assert.deepEqual(later, { noted: [], resolved: [] });
    assert.equal(writer.notes().length, 1, 'the note stands until the source is fresh again');
  });

  test('the flag defaults ON and refuses the pass when off', async () => {
    assert.equal(sourceNotes.sourceNotesEnabled(), true);
    const off = await withNotesFlag('0', () => sourceNotes.runSourceFreshnessNotes({ db: {}, nowMs: NOW }));
    assert.deepEqual(off, { skipped: 'flag_off', noted: [], resolved: [] });
  });

  test('the stale rule, the live window, the pair key and the sentence are pure and exact', () => {
    assert.equal(sourceNotes.STALE_NOTE_MS, 3 * DAY_MS);
    assert.equal(sourceNotes.LIVE_LOOKBACK_MS, 30 * DAY_MS);
    assert.equal(sourceNotes.INGEST_COLUMN, 'ingested_at');
    // the pair key, and the column whitelist that keeps caller input out of the SQL
    assert.equal(sourceNotes.noteKey('email', 'email_sent'), 'email/email_sent');
    assert.equal(sourceNotes.noteKey('email', 'email_received'), 'email/email_received');
    assert.notEqual(sourceNotes.noteKey('email', 'email_sent'), sourceNotes.noteKey('email', 'email_received'));
    assert.deepEqual([...TIME_COLUMNS], ['timestamp', 'ingested_at']);
    // a zone-less SQLite `datetime('now')` stamp is read as UTC, not as the process's local time
    assert.equal(parseStamp('2026-11-11 12:00:00'), Date.parse('2026-11-11T12:00:00.000Z'));
    assert.equal(parseStamp('2026-11-11T12:00:00.000Z'), Date.parse('2026-11-11T12:00:00.000Z'));
    assert.equal(sourceNotes.isNoteWorthy({ state: 'stale', age_ms: 3 * DAY_MS }), false, 'exactly 3 days is not yet past 3 days');
    assert.equal(sourceNotes.isNoteWorthy({ state: 'stale', age_ms: 4 * DAY_MS }), true);
    assert.equal(sourceNotes.isNoteWorthy({ state: 'fresh', age_ms: 30 * DAY_MS }), false);
    assert.equal(sourceNotes.isNoteWorthy({ state: 'unknown', age_ms: null }), false);
    assert.equal(sourceNotes.noteText({ source: 'email', newest_at: '2026-11-11T12:00:00.000Z' }),
      'email not ingested since 2026-11-11');
    assert.equal(sourceNotes.noteText({ source: 'email', newest_at: '2026-11-11T12:00:00.000Z', job: 'job-a' }),
      'email not ingested since 2026-11-11: job-a');
    assert.equal(sourceNotes.noteText({ source: 'email', newest_at: '2026-11-11T12:00:00.000Z', job: 'job-a', reason: 'no_accounts' }),
      'email not ingested since 2026-11-11: job-a no_accounts');
  });

  test('the default writer registers the source kind once and writes through the injected store', async () => {
    sourceNotes._resetSourceKindForTest();
    const calls = [];
    const store = new Map();
    const facts = {
      getFactSubject: () => null,
      registerFactSubject: (def) => { calls.push({ register: def.kind, aspects: Object.keys(def.aspects) }); return def; },
      setFact: async (_ctx, input) => {
        calls.push({ set: input });
        const existed = store.has(input.subject.name);
        store.set(input.subject.name, input.state);
        return { ok: true, id: `f:${input.subject.name}`, revision: existed ? 2 : 1, lifecycle: 'active', noop: existed };
      },
      resolveFact: async (_ctx, input) => ({ ok: store.delete(input.subject.name), id: 'f' }),
    };
    const writer = sourceNotes.defaultWriter({ facts, nowMs: NOW });
    const text = 'email not ingested since 2026-11-11: system-gws-workspace no_accounts';
    const written = await writer.write({ source: 'email', memory_type: 'email_sent', text });
    assert.equal(written.ok, true);
    assert.equal(calls.filter((c) => c.register).length, 1, 'the source kind is registered exactly once');
    assert.equal(calls[0].register, 'source');
    const set = calls.find((c) => c.set).set;
    assert.equal(set.subject.kind, 'source');
    assert.equal(set.subject.name, 'email/email_sent', 'the subject is keyed by the (source, memory_type) pair');
    assert.equal(set.aspect, 'ingestion');
    assert.equal(set.state, 'stale');
    assert.equal(set.origin, 'reported');
    assert.equal(set.guidance, text);
    assert.ok(Array.isArray(set.evidence) && set.evidence.length > 0, 'a reported fact carries evidence');

    const resolved = await writer.resolve({ source: 'email', memory_type: 'email_sent' });
    assert.equal(resolved.resolved, true);
  });

  test('the default writer reports a store refusal instead of throwing', async () => {
    sourceNotes._resetSourceKindForTest();
    const facts = {
      getFactSubject: () => ({ kind: 'source' }),
      registerFactSubject: () => {},
      setFact: async () => ({ ok: false, code: 'guidance_too_long' }),
      resolveFact: async () => ({ ok: false, code: 'no_active_fact' }),
    };
    const writer = sourceNotes.defaultWriter({ facts, nowMs: NOW });
    assert.deepEqual(await writer.write({ source: 'email', memory_type: 'email_sent', text: 'x' }), { ok: false, id: null, noop: false, code: 'guidance_too_long' });
    assert.deepEqual(await writer.resolve({ source: 'email', memory_type: 'email_sent' }), { resolved: false, code: 'no_active_fact' });
  });

  test('the daily job calls the notes pass with its own db, and the pass is not in its result shape', async () => {
    const fakeDb = {};
    const captured = [];
    const block = writingPairs.voiceFreshnessJobDescriptor({
      runIfHome: (name, fn) => fn(),
      log: { log: () => {}, error: () => {} },
      deps: {
        openDb: () => fakeDb,
        freshness: () => [],
        jobFreshness: () => [],
        kvStore: () => ({ getKv: () => null, setKv: () => {} }),
        reportStaleSources: async () => ({ alerted: [], cleared: [] }),
        runSourceNotes: async (opts) => { captured.push(opts); return { noted: [], resolved: [] }; },
      },
    });
    const result = await block.run();
    assert.deepEqual(result, { alerted: [], cleared: [], stale_sources: [] }, 'the notes pass adds no result key');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].db, fakeDb, 'the job hands the notes pass the db it opened');
    assert.equal(typeof captured[0].nowMs, 'number');
  });

  test('a notes-pass fault is logged, never fatal to the freshness alert', async () => {
    const logs = [];
    const log = { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
    const block = writingPairs.voiceFreshnessJobDescriptor({
      runIfHome: (name, fn) => fn(),
      log,
      deps: {
        openDb: () => ({}),
        freshness: () => [{ source: 'slack', memory_type: 'message_sent', state: 'stale', newest_at: '2026-09-16T12:00:00.000Z', threshold_ms: DAY_MS }],
        jobFreshness: () => [],
        kvStore: () => ({ getKv: () => null, setKv: () => {} }),
        reportStaleSources: async () => ({ alerted: ['slack'], cleared: [] }),
        runSourceNotes: async () => { throw new Error('writer blew up'); },
      },
    });
    const result = await block.run();
    assert.deepEqual(result, { alerted: ['slack'], cleared: [], stale_sources: ['slack'] });
    assert.ok(logs.some((line) => /source notes error: writer blew up/.test(line)), 'the fault is reported');
  });
});

// ------------------------------------------------------------------------------------------------
// The whole-message layer finally has a caller. The weekly `writing-pairs-build` job runs ONE
// message-layer pass after its sentence surfaces. The pass is its own module
// (memory/writing-message-job.js); the job calls it and adds a `message` key. Everything below drives
// the pass through its own `deps` seam, with invented fixtures and a fake LLM seam -- no live brain,
// no network.
//
// The switch is the ONE 0.10 memory/writing-pack-message.js defines, and this file never restates
// that number. Where a test needs a gate it injects `deps.longShareMin` with a FIXTURE LINE strictly
// between the two fixture shares below -- the reasoning ("any threshold between 0.03 and
// 0.41 gives the same split today"): the split the pass must produce is then the split the production
// switch produces. The production value itself (the pack's own exported constant) is what the
// tests below assert, so the export it required cannot silently disappear.

describe('weekly message-layer pass', () => {
  const { runMessageLayerPass } = require('../memory/writing-message-job');
  const { readMessageServeVerdict } = require('../memory/writing-message-read');
  const { PAIR_SURFACES } = require('../lib/exemplar-text');

  const LONG_EMAIL = { long_share: 0.87, n: 60 }; // invented: far above the fixture line
  const SHORT_CHAT = { long_share: 0.03, n: 120 }; // invented: far below it
  const FIXTURE_LINE = 0.5; // the fixture line, never the production switch
  const line = (surface) => (surface === 'email' ? { ...LONG_EMAIL }
    : surface === 'chat' ? { ...SHORT_CHAT } : null);

  function capture() {
    const lines = [];
    return { lines, log: { log: (value) => lines.push(value), error: (value) => lines.push(value) } };
  }

  /** Release the clone this block opened (the file's `freshBrain` keeps only the newest handle). */
  function closeBrain() {
    try { if (db) db.close(); } catch { /* expected: a clone that was already released */ }
  }

  /**
   * A fake eval that decided: one pooled arm clears its ci95 low bound. `n` must reach the message
   * eval's own `MIN_HELDOUT` (memory/writing-eval.js, 10) — `decideMessageServe` refuses below that
   * floor, so a smaller n here would be a refusal, not a decision.
   */
  const decidedEval = (arm = 'A3', n = 10) => async ({ surface }) => ({
    surface, n, pooled: { deltas: { [arm]: { mean: 1.25, ci95: [0.31, 2.4], n } } },
  });

  test('only a long-form surface is built, evaluated and stored; the short one never reaches the model', async () => {
    const calls = [];
    const built = [];
    const evaluated = [];
    const stored = [];
    const complete = async (messages) => {
      calls.push(String(messages[0].content));
      return 'fixture reply';
    };
    const deps = {
      longShareMin: FIXTURE_LINE,
      messagePairsOn: () => true,
      structureProfile: ({ surface }) => line(surface),
      buildMessagePairs: async ({ surface, complete: seam }) => {
        built.push(surface);
        await seam([{ role: 'user', content: `build ${surface}` }]);
        return { written: 2, skipped: {}, gap: null };
      },
      runMessageEval: async ({ surface, complete: seam }) => {
        evaluated.push(surface);
        await seam([{ role: 'user', content: `eval ${surface}` }]);
        return { surface, n: 4, pooled: { deltas: { A2: { mean: 1.5, ci95: [0.4, 2.6], n: 4 } } } };
      },
      decideMessageServe: (result) => ({
        serve_message_pairs: true, serve_structure: false, arm: 'A2', delta: 1.5, ci95_low: 0.4, n: result.n,
      }),
      storeMessageServeRecord: async ({ surface, record }) => { stored.push([surface, record.arm]); },
    };

    const { lines, log } = capture();
    const out = await runMessageLayerPass({ brainDb: {}, complete, log, deps });

    assert.deepEqual(built, ['email'], 'the build runs for the long-form surface only');
    assert.deepEqual(evaluated, ['email'], 'the eval runs where the build ran, and only there');
    assert.deepEqual(stored, [['email', 'A2']], 'a decided eval is stored');
    assert.deepEqual(calls, ['build email', 'eval email'], 'the fake seam saw no other surface');
    assert.equal(out.email.built, 2);
    assert.equal(out.email.eval, 'A2');
    assert.equal(out.email.decision.serve_message_pairs, true);
    assert.deepEqual(out.chat, { long_share: 0.03, skipped: 'not_long_form' });
    assert.equal(out.text.skipped, 'not_long_form', 'a null profile is never long-form');
    assert.deepEqual(Object.keys(out).sort(), [...PAIR_SURFACES].sort(), 'one record per PAIR surface');
    assert.equal(lines.length, PAIR_SURFACES.length, 'one failure line per surface, always');
    assert.equal(
      lines.find((value) => value.includes(' email ')),
      '[memda] Writing message layer: email long_share=0.87 built=2 eval=A2 serve=pairs',
    );
    assert.equal(
      lines.find((value) => value.includes(' chat ')),
      '[memda] Writing message layer: chat long_share=0.03 built=0 eval=not_long_form serve=none',
    );
  });

  test('a decided eval stores a record the pack reads back through the kv write door', async () => {
    freshBrain('message-layer-serve');
    const deps = {
      longShareMin: FIXTURE_LINE,
      messagePairsOn: () => true,
      structureProfile: ({ surface }) => (surface === 'email' ? { ...LONG_EMAIL } : null),
      buildMessagePairs: async () => ({ written: 3, skipped: {}, gap: null }),
      runMessageEval: decidedEval('A3'),
    };

    const { log } = capture();
    const out = await runMessageLayerPass({ brainDb: db, complete: async () => '', log, deps });

    assert.equal(out.email.eval, 'A3', 'the eval decided A3');
    const verdict = readMessageServeVerdict({ surface: 'email', brainDb: db });
    assert.ok(verdict, 'the record round-trips through the kv write door');
    assert.equal(verdict.arm, 'A3');
    assert.equal(verdict.serve_structure, true);
    assert.equal(verdict.serve_message_pairs, false);
    assert.equal(verdict.n, 10);
    assert.equal(readMessageServeVerdict({ surface: 'chat', brainDb: db }), null, 'no record for a surface that never ran');
    closeBrain();
  });

  test('an eval with no held-out item decides nothing and stores nothing', async () => {
    freshBrain('message-layer-insufficient');
    const deps = {
      longShareMin: FIXTURE_LINE,
      messagePairsOn: () => true,
      structureProfile: ({ surface }) => (surface === 'email' ? { ...LONG_EMAIL } : null),
      buildMessagePairs: async () => ({ written: 3, skipped: {}, gap: null }),
      runMessageEval: async ({ surface }) => ({ surface, n: 0, pooled: { deltas: {} } }),
    };

    const { lines, log } = capture();
    const out = await runMessageLayerPass({ brainDb: db, complete: async () => '', log, deps });

    assert.equal(out.email.built, 3, 'the build still ran -- it is what feeds next week');
    assert.equal(out.email.eval, 'insufficient');
    assert.equal(out.email.decision, undefined, 'nothing was decided');
    assert.equal(readMessageServeVerdict({ surface: 'email', brainDb: db }), null, 'the pack keeps reporting unverified');
    assert.match(
      lines.find((value) => value.includes(' email ')),
      /eval=insufficient serve=none$/,
    );
    closeBrain();
  });

  test('message pairs off means no build, no eval and no model call for any surface', async () => {
    const calls = [];
    const deps = {
      messagePairsOn: () => false,
      structureProfile: () => ({ ...LONG_EMAIL }), // long-form, and still untouched
      buildMessagePairs: async () => { calls.push('build'); return { written: 1 }; },
      runMessageEval: async () => { calls.push('eval'); return { n: 4 }; },
      storeMessageServeRecord: async () => { calls.push('store'); },
    };

    const { lines, log } = capture();
    const out = await runMessageLayerPass({
      brainDb: {}, complete: async () => { calls.push('complete'); return ''; }, log, deps,
    });

    assert.deepEqual(calls, [], 'the flag gates the build, the eval and the model alike');
    for (const surface of PAIR_SURFACES) {
      assert.equal(out[surface].skipped, 'flag_off');
      assert.equal(out[surface].long_share, 0.87, 'the measured share is still reported');
    }
    assert.equal(lines.length, PAIR_SURFACES.length);
    assert.ok(lines.every((value) => /eval=flag_off serve=none$/.test(value)));
  });

  test('a throw on one surface is recorded, the next surface still runs, and the pass never throws', async () => {
    const evaluated = [];
    const deps = {
      longShareMin: FIXTURE_LINE,
      messagePairsOn: () => true,
      structureProfile: ({ surface }) => (surface === 'chat' ? null : { long_share: 0.9 }),
      buildMessagePairs: async ({ surface }) => {
        if (surface === 'email') {
          const err = new Error('x'.repeat(300));
          err.code = 'SQLITE_WRITE_LOCK_BUSY';
          throw err;
        }
        return { written: 1, skipped: {}, gap: null };
      },
      runMessageEval: async ({ surface }) => { evaluated.push(surface); return { surface, n: 2, pooled: { deltas: {} } }; },
      decideMessageServe: () => ({
        serve_message_pairs: false, serve_structure: false, arm: null, delta: null, ci95_low: null, n: 2,
      }),
      storeMessageServeRecord: async () => {},
    };

    const { lines, log } = capture();
    const out = await runMessageLayerPass({ brainDb: {}, complete: async () => '', log, deps });

    assert.equal(out.email.error.code, 'SQLITE_WRITE_LOCK_BUSY');
    assert.equal(out.email.error.message.length, 200, 'the reported message is bounded');
    assert.deepEqual(evaluated, ['text', 'document'], 'the surfaces after the throw still ran');
    assert.equal(out.text.eval, 'none', 'an arm-less decision is still a decision');
    assert.equal(lines.length, PAIR_SURFACES.length, 'the failed surface logs its own line');
    assert.match(
      lines.find((value) => value.includes(' email ')),
      /eval=error serve=none error=SQLITE_WRITE_LOCK_BUSY$/,
    );
  });

  test('a throw in the profile read or the store is isolated the same way', async () => {
    const deps = {
      longShareMin: FIXTURE_LINE,
      messagePairsOn: () => true,
      structureProfile: ({ surface }) => {
        if (surface === 'chat') throw new Error('profile read failed');
        return { long_share: 0.9 };
      },
      buildMessagePairs: async () => ({ written: 1, skipped: {}, gap: null }),
      runMessageEval: async ({ surface }) => ({ surface, n: 2, pooled: { deltas: {} } }),
      decideMessageServe: () => ({
        serve_message_pairs: false, serve_structure: false, arm: null, delta: null, ci95_low: null, n: 2,
      }),
      storeMessageServeRecord: async ({ surface }) => {
        if (surface === 'email') throw new Error('kv write failed');
      },
    };

    const { log } = capture();
    const out = await runMessageLayerPass({ brainDb: {}, complete: async () => '', log, deps });

    assert.equal(out.chat.error.code, 'Error');
    assert.equal(out.chat.error.message, 'profile read failed');
    assert.equal(out.email.error.message, 'kv write failed', 'a failed store is reported, never fatal');
    assert.equal(out.text.built, 1, 'the pass finished the remaining surfaces');
    assert.equal(out.document.built, 1);
  });

  test('the job descriptor returns the sentence keys unchanged plus one `message` key', async () => {
    const captured = [];
    const seam = async () => 'fixture reply';
    const deps = {
      writingPairsEnabled: () => true,
      buildPairs: async ({ surface }) => ({ written: 1, skipped: {}, gap: null, surface }),
      readLastRun: () => null,
      trainScorer: async () => ({ ok: false, code: 'too_few_pairs' }),
      learnProfile: async () => ({ ok: false, code: 'too_few_pairs' }),
      profileDue: () => false,
      complete: seam,
      runMessageLayer: async (args) => {
        captured.push(args);
        return { email: { long_share: 0.87, built: 1, eval: 'A2' } };
      },
    };
    const logged = [];
    const job = writingPairs.writingPairsJobDescriptor({
      runIfHome: (name, fn) => fn(),
      deps,
      log: { log: (value) => logged.push(value), error: (value) => logged.push(value) },
    });

    const result = await job.run();

    assert.deepEqual(
      Object.keys(result).sort(),
      ['message', 'profiles', 'scorers', 'surfaces'],
      'the sentence keys, plus one',
    );
    assert.deepEqual(result.message, { email: { long_share: 0.87, built: 1, eval: 'A2' } });
    assert.equal(result.surfaces.email.written, 1, 'the sentence result is unchanged');
    assert.equal(captured.length, 1, 'one message-layer pass per run');
    assert.equal(captured[0].complete, seam, "the pass gets the job's own model seam");
    assert.equal(captured[0].deps, deps, 'the pass gets the job deps, so its own seams stay injectable');
    assert.equal(typeof captured[0].log.log, 'function');
  });

  test('a long-form switch that did not arrive is reported per surface, never silently short-form', async () => {
    const built = [];
    const deps = {
      longShareMin: null, // an unreadable switch (the pack's export is present; this drives the guard)
      messagePairsOn: () => true,
      structureProfile: () => ({ ...LONG_EMAIL }),
      buildMessagePairs: async () => { built.push('build'); return { written: 1 }; },
    };

    const { lines, log } = capture();
    const out = await runMessageLayerPass({ brainDb: {}, complete: async () => '', log, deps });

    assert.deepEqual(built, [], 'a corpus is never built against a gate that could not be read');
    for (const surface of PAIR_SURFACES) {
      assert.equal(out[surface].error.code, 'long_share_min_missing');
      assert.equal(out[surface].skipped, undefined, 'not reported as a corpus that is merely short');
    }
    assert.equal(lines.length, PAIR_SURFACES.length);
  });

  test('with no gate injected the pass reads the pack\'s OWN exported switch', async () => {
    const pack = require('../memory/writing-pack-message');
    assert.equal(typeof pack.LONG_SHARE_MIN, 'number', 'the pack exports the ONE long-form switch');

    const built = [];
    const deps = {
      messagePairsOn: () => true,
      structureProfile: ({ surface }) => line(surface), // 0.87 email / 0.03 chat, against the real switch
      buildMessagePairs: async ({ surface }) => { built.push(surface); return { written: 1 }; },
      runMessageEval: async () => ({ n: 2, pooled: { deltas: {} } }), // n > 0, so the pass decides
      decideMessageServe: () => ({ arm: null, serve_message_pairs: false, serve_structure: true }),
      storeMessageServeRecord: async () => {},
    };
    const { lines, log } = capture();
    const out = await runMessageLayerPass({ brainDb: {}, complete: async () => '', log, deps });

    assert.deepEqual(built, ['email'], 'only the surface the real switch calls long-form is built');
    assert.equal(out.email.error, undefined, 'the gate was read, not reported missing');
    assert.equal(out.chat.skipped, 'not_long_form');
    assert.equal(lines.length, PAIR_SURFACES.length);
  });

  test('the pass is one function on its own module, so the job keeps no layer logic', () => {
    const mod = require('../memory/writing-message-job');
    assert.deepEqual(Object.keys(mod), ['runMessageLayerPass']);
    assert.equal(typeof mod.runMessageLayerPass, 'function');
  });

  test('memory-jobs wires runMessageLayer at BOTH sites, and an unwired job reports not_wired without throwing', async () => {
    const memoryJobs = require('../memory/memory-jobs');
    const messageJob = require('../memory/writing-message-job');
    const origDescriptor = writingPairs.writingPairsJobDescriptor;
    const origWorker = writingPairs.runWritingPairsWorkerJob;
    const descriptorOpts = [];
    const workerOpts = [];
    writingPairs.writingPairsJobDescriptor = (opts) => {
      descriptorOpts.push(opts);
      return { name: 'writing-pairs-build', run: () => ({}) };
    };
    writingPairs.runWritingPairsWorkerJob = (opts) => {
      workerOpts.push(opts);
      return { skipped: 'flag_off' };
    };
    try {
      memoryJobs.registerMemoryJobs({
        scheduler: { register: () => {} },
        runIfHome: () => null,
        config: { intervals: {} },
        telemetry: { track: () => {}, trackError: () => {} },
        brain: {},
        // Skips the flag-gated neighbours, so this test exercises only the writing-pairs registration.
        env: { MEMDA_MEMORY_JUDGE: '0', MEMDA_CLAIM_LOOP: '0', MEMDA_RUNNING_FACTS: '0' },
      });
      await memoryJobs.runMemoryWorkerJob('writing-pairs-build', { runIfHome: () => null });
    } finally {
      writingPairs.writingPairsJobDescriptor = origDescriptor;
      writingPairs.runWritingPairsWorkerJob = origWorker;
    }

    assert.equal(descriptorOpts.length, 1, 'the registration builds the descriptor once');
    assert.equal(workerOpts.length, 1, 'the worker entry runs it once');
    for (const opts of [descriptorOpts[0], workerOpts[0]]) {
      assert.equal(opts.deps.runMessageLayer, messageJob.runMessageLayerPass, 'the ONE module export is injected');
    }

    // The not-wired path: a caller that injects no pass reports the gap in one line, never throws.
    const { lines, log } = capture();
    const job = writingPairs.writingPairsJobDescriptor({
      runIfHome: (name, fn) => fn(),
      deps: {
        writingPairsEnabled: () => true,
        buildPairs: async ({ surface }) => ({ written: 1, skipped: {}, gap: null, surface }),
        readLastRun: () => null,
        trainScorer: async () => ({ ok: false, code: 'too_few_pairs' }),
        learnProfile: async () => ({ ok: false, code: 'too_few_pairs' }),
        profileDue: () => false,
      },
      log,
    });
    const result = await job.run();
    assert.deepEqual(result.message, { skipped: 'not_wired' });
    assert.ok(lines.some((entry) => /Writing message layer: not wired/.test(entry)), 'the gap is logged');
  });
});
