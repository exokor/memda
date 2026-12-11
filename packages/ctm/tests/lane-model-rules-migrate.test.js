'use strict';

// @test-inputs: ../bin/lane-model-rules-migrate.js ../lib/program/staffing.js ../lib/program/owner-questions.js ../lib/storage/program-store.js ../lib/program/economy-wiring.js

// The one-time
// staffing-words → routing-rules migration.
//
//   A fixture whose `set_by` holds two distinct sayings yields exactly two proposals, each
//          quoting the words VERBATIM, and the per-lane-looking one offers the "one lane only" choice
//   NO rule and NO setting is written — with or without `--dry-run` (the `staffing_defaults`
//          row is byte-identical, and the only write the script makes is the ONE owner question)
//          plus the TL-default ask appears ONLY when the TL model equals the delegate default
//          plus a second run opens no second question (the owner-question dedupe)
//
// Tier: unit. Everything runs against a tmpdir better-sqlite3 fixture (the real program store and the
// real owner-question store) or against injected readers. Made-up ids and model names only; the live
// `~/.memda/data` store is never opened, and no port and no child process is used (`main` is driven in
// process through its own `io`/deps seam).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, test } = require('node:test');
const Database = require('better-sqlite3');

const migrate = require('../bin/lane-model-rules-migrate.js');
const { createProgramStore } = require('../lib/storage/program-store');
const { createOwnerQuestions } = require('../lib/program/owner-questions');

/** Local, comment-only strip: a `//`/`/* *\/` body becomes spaces. Enough to scan MY file for a write. */
function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length)).replace(/\/\/[^\n]*/g, '');
}

const SAID_GENERAL = 'try to use model-alpha as much as possible';
const SAID_LANE = 'create new lane with model-beta to do it';
const T0 = '2026-11-20T17:41:58.000Z';

const OPEN_DBS = [];
const TEMP_DIRS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

/** A `set_by` fixture shaped exactly like the live row: {role, harness, said, at}. */
function fixtureStaffing({ setBy, tlModel = 'model-alpha' } = {}) {
  return {
    v: 1,
    em: {},
    tl: tlModel ? { 'claude-code': { model: tlModel, effort: null } } : {},
    placement: { prefer_not: [] },
    set_by: setBy || [
      { role: 'tl', harness: 'claude-code', said: SAID_GENERAL, at: T0 },
      { role: 'tl', harness: 'claude-code', said: SAID_LANE, at: T0 },
    ],
  };
}

/** A tmpdir core.db carrying the real program schema plus a `settings` table. */
function openFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-model-rules-migrate-'));
  TEMP_DIRS.push(dir);
  const dbPath = path.join(dir, 'core.db');
  const db = new Database(dbPath);
  OPEN_DBS.push(db);
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  createProgramStore({ getCoreDb: () => db }).ensureOnce(db);
  return { db, dbPath };
}

function writeStaffing(db, staffing) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    .run('staffing_defaults', JSON.stringify(staffing));
}

function readStaffingRaw(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('staffing_defaults');
  return row ? row.value : null;
}

/** A recording `openQuestion` seam — the script's ONE write. */
function recorder(result = { ok: true, reused: false, question: { id: 'oq_fixture' } }) {
  const calls = [];
  const openQuestion = (args) => { calls.push(args); return Promise.resolve(result); };
  return { calls, openQuestion };
}

function io() {
  const out = [];
  const err = [];
  return { out, err, stdout: (text) => out.push(text), stderr: (text) => err.push(text) };
}

describe('lane-model-rules-migrate — proposals', () => {
  test('two distinct sayings yield exactly two proposals, each quoting the words verbatim', () => {
    const { proposals, tl_ask: tlAsk } = migrate.buildProposals({ staffing: fixtureStaffing(), delegateDefault: () => null });
    assert.equal(proposals.length, 2, 'exactly two proposals');
    assert.ok(proposals[0].text.includes(SAID_GENERAL), 'proposal 1 quotes the words verbatim');
    assert.ok(proposals[1].text.includes(SAID_LANE), 'proposal 2 quotes the words verbatim');
    assert.equal(proposals[0].said, SAID_GENERAL);
    assert.equal(proposals[1].said, SAID_LANE);
    // No delegate default was injectable, so no TL ask.
    assert.equal(tlAsk, null);
  });

  test('the per-lane-looking words offer the "one lane only" choice, inside the one question', () => {
    const { proposals } = migrate.buildProposals({ staffing: fixtureStaffing(), delegateDefault: () => null });
    const laneProposal = proposals.find((p) => p.said === SAID_LANE);
    assert.ok(laneProposal, 'the "create new lane …" proposal exists');
    assert.ok(laneProposal.text.includes(migrate.CHOICE_ONE_LANE_ONLY), 'it offers the one-lane-only choice');
    assert.ok(laneProposal.text.includes(migrate.CHOICE_KEEP_GLOBAL), 'and the keep-as-a-global-rule choice');
    assert.ok(laneProposal.text.includes(migrate.CHOICE_REMOVE), 'and the remove choice');
    // The shown call is the GLOBAL one — no cue list is allowed to decide scope for the owner.
    assert.deepEqual(laneProposal.set_call, { action: 'set', text: SAID_LANE, scope: 'global' });
    assert.match(laneProposal.text, /memda_routing_rule \{/, 'the exact memda_routing_rule set call is shown');
  });

  test('distinctness is whitespace/case-only; the verbatim text of the first occurrence is kept', () => {
    const staffing = fixtureStaffing({
      setBy: [
        { role: 'tl', harness: 'claude-code', said: SAID_GENERAL, at: T0 },
        { role: 'tl', harness: 'codex-cli', said: `  ${SAID_GENERAL.toUpperCase()}  `, at: T0 },
        { role: 'tl', harness: 'claude-code', said: SAID_LANE, at: T0 },
      ],
    });
    const { proposals } = migrate.buildProposals({ staffing, delegateDefault: () => null });
    assert.equal(proposals.length, 2, 'the two spellings of one saying collapse to one proposal');
    assert.equal(proposals[0].said, SAID_GENERAL, 'the first occurrence supplies the verbatim text');
  });

  test('a blank saying is skipped and a set_by-less staffing yields nothing to do', () => {
    const { proposals } = migrate.buildProposals({
      staffing: fixtureStaffing({ setBy: [{ role: 'tl', harness: 'claude-code', said: '   ', at: T0 }], tlModel: null }),
      delegateDefault: () => null,
    });
    assert.equal(proposals.length, 0);
  });
});

describe('lane-model-rules-migrate — the TL-default ask', () => {
  test('appears ONLY when the TL model equals the delegate default', () => {
    const staffing = fixtureStaffing({ tlModel: 'model-alpha' });
    const equal = migrate.buildProposals({ staffing, delegateDefault: () => ({ model: 'model-alpha' }) });
    assert.ok(equal.tl_ask, 'the ask is present when they are equal');
    assert.deepEqual(equal.tl_ask.harnesses, ['claude-code']);
    assert.match(equal.tl_ask.text, /which model should the TL default be/);

    const different = migrate.buildProposals({ staffing, delegateDefault: () => ({ model: 'model-zeta' }) });
    assert.equal(different.tl_ask, null, 'no ask when they differ');
  });

  test('appears only when tl model == delegate default (unset TL, native delegate, and no reader)', () => {
    const unset = migrate.buildProposals({ staffing: fixtureStaffing({ tlModel: null }), delegateDefault: () => ({ model: 'model-alpha' }) });
    assert.equal(unset.tl_ask, null, 'an unset TL entry asks nothing');

    const native = migrate.buildProposals({ staffing: fixtureStaffing(), delegateDefault: () => ({ model: 'model-alpha', route: null, lane: 'native' }) });
    assert.ok(native.tl_ask, 'a native delegate row still names its model, so the ask applies');

    const noReader = migrate.buildProposals({ staffing: fixtureStaffing(), delegateDefault: null });
    assert.equal(noReader.tl_ask, null, 'no delegate reader means no ask');
  });
});

describe('lane-model-rules-migrate — nothing is written', () => {
  test('a real run writes NO setting and makes exactly ONE write (the owner question)', async () => {
    const { db, dbPath } = openFixtureDb();
    writeStaffing(db, fixtureStaffing());
    const before = readStaffingRaw(db);
    const { calls, openQuestion } = recorder();
    const streams = io();

    const code = await migrate.main(['--json', '--session', 'sess-em-fixture', '--db', dbPath], {
      ...streams, openQuestion,
    });

    assert.equal(code, 0, `exit 0 (stderr: ${streams.err.join('')})`);
    assert.equal(readStaffingRaw(db), before, 'staffing_defaults is byte-identical');
    assert.equal(calls.length, 1, 'exactly one write: the owner question');
    assert.deepEqual(
      Object.keys(calls[0]).sort(),
      ['ask', 'askerSessionId', 'howToAnswer', 'programId', 'question'],
      'the only write is the owner-question open — never a rule, never a setting',
    );
    const report = JSON.parse(streams.out.join(''));
    assert.equal(report.opened, 1);
    assert.ok(report.question.includes(SAID_GENERAL) && report.question.includes(SAID_LANE), 'the one question lists every proposal');
  });

  test('--dry-run opens nothing at all and still writes no setting', async () => {
    const { db, dbPath } = openFixtureDb();
    writeStaffing(db, fixtureStaffing());
    const before = readStaffingRaw(db);
    const { calls, openQuestion } = recorder();
    const streams = io();

    const code = await migrate.main(['--json', '--dry-run', '--db', dbPath], { ...streams, openQuestion });

    assert.equal(code, 0, `exit 0 (stderr: ${streams.err.join('')})`);
    assert.equal(calls.length, 0, 'the dry run opens nothing');
    assert.equal(readStaffingRaw(db), before, 'staffing_defaults is byte-identical');
    const report = JSON.parse(streams.out.join(''));
    assert.equal(report.dry_run, true);
    assert.equal(report.would_open, true);
  });

  test('the script source holds no setting writer, no rule writer, and no SQL write at all', () => {
    // The script sits in THIS package's bin/ (the require above), not in the repository's root bin dir.
    const source = withoutComments(fs.readFileSync(require.resolve('../bin/lane-model-rules-migrate.js'), 'utf8'));
    assert.ok(!/setSetting\s*\(/.test(source), 'no setSetting call');
    assert.ok(!/setStaffing\s*\(/.test(source), 'no setStaffing call');
    assert.ok(!/\broutingRuleSet\s*\(|routing_rule_set\s*\(/.test(source), 'no routing-rule writer call');
    assert.ok(!/\b(INSERT\s+INTO|UPDATE\s+\w+|DELETE\s+FROM)\b/i.test(source), 'the script holds no SQL write statement');
  });
});

describe('lane-model-rules-migrate — idempotence', () => {
  test('a second run opens no second question (the owner-question dedupe)', async () => {
    const { db, dbPath } = openFixtureDb();
    writeStaffing(db, fixtureStaffing());
    const store = createProgramStore({ getCoreDb: () => db });
    const ownerQuestions = createOwnerQuestions({ store: store.mutate, db });
    const openQuestion = (args) => ownerQuestions.open(args);

    const first = io();
    const firstCode = await migrate.main(['--json', '--session', 'sess-em-fixture', '--db', dbPath], { ...first, openQuestion });
    assert.equal(firstCode, 0, `first run exit 0 (stderr: ${first.err.join('')})`);
    const second = io();
    const secondCode = await migrate.main(['--json', '--session', 'sess-em-fixture', '--db', dbPath], { ...second, openQuestion });
    assert.equal(secondCode, 0, `second run exit 0 (stderr: ${second.err.join('')})`);

    const open = db.prepare("SELECT id, question_text FROM owner_questions WHERE state = 'open'").all();
    assert.equal(open.length, 1, 'exactly one open owner question after two runs');
    const firstReport = JSON.parse(first.out.join(''));
    const secondReport = JSON.parse(second.out.join(''));
    assert.equal(firstReport.opened, 1);
    assert.equal(secondReport.opened, 0, 'the second run opened nothing');
    assert.equal(secondReport.reused, 1, 'the second run reused the open question');
    assert.equal(secondReport.question_id, open[0].id);
    assert.equal(secondReport.question, firstReport.question, 'the question text is a pure function of the stored words');
  });

  test('a store with no staffing words and no TL ask reports nothing to do', async () => {
    const { db, dbPath } = openFixtureDb();
    writeStaffing(db, fixtureStaffing({ setBy: [], tlModel: null }));
    const { calls, openQuestion } = recorder();
    const streams = io();
    const code = await migrate.main(['--json', '--session', 'sess-em-fixture', '--db', dbPath], { ...streams, openQuestion });
    assert.equal(code, 0);
    assert.equal(calls.length, 0);
    const report = JSON.parse(streams.out.join(''));
    assert.equal(report.nothing_to_do, true);
  });
});

describe('lane-model-rules-migrate — CLI surface', () => {
  test('parseArgs rejects an unknown argument and reads the flags', () => {
    assert.equal(migrate.parseArgs(['--bogus']).error, 'unknown argument: --bogus');
    const parsed = migrate.parseArgs(['--db', '/tmp/x.db', '--session', 's1', '--program', 'p1', '--dry-run', '--json']);
    assert.deepEqual(parsed, { db: '/tmp/x.db', session: 's1', program: 'p1', dryRun: true, json: true, help: false });
  });

  test('a run without --session refuses when it would have to open a question', async () => {
    const { db, dbPath } = openFixtureDb();
    writeStaffing(db, fixtureStaffing());
    const { calls, openQuestion } = recorder();
    const streams = io();
    const code = await migrate.main(['--json', '--db', dbPath], { ...streams, openQuestion });
    assert.equal(code, 1);
    assert.equal(calls.length, 0, 'nothing is opened without an asker session');
    assert.equal(JSON.parse(streams.out.join('')).code, 'asker_session_required');
  });
});
