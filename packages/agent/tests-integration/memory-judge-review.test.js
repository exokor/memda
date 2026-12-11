'use strict';

// The owner calibration CLI, bin/memory-judge-review.js, and the daemon route it writes through,
// http/knowledge-api.js `POST /api/memda/memory/judgments/owner`.
//
//   A non-TTY stdin exits 2 with ONE line and writes nothing (opens nothing). `--help` is the
//          one exception: usage on stdout, exit 0, still without a TTY.
//   Scripted TTY input hands the daemon ONE payload per labelled injection (skips an empty
//          answer, honours `q`); the daemon copies arm/rank/score/job_kind/session_id/prompt_id/
//          injected_at_ms from the MODEL rows, writes judge='owner' rows, and never touches a model
//          row (the table PK is (receipt_id, note_id, judge)).
//   Half (rounded up) of the picked injections come from the judge's "bad" stratum, the rest
//          from the clean one; fewer when a stratum is short.
//
// The CLI is a READ-ONLY process (`--brain <path>`, or the same discovery bin/memory-usage-report.js
// uses) — it never opens the brain read-write — so `write` is always an injected fake here. The
// daemon route is exercised directly against a hermetic temp brain. No live data dir, no port, no
// network, no model call. Every id here is invented.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain');
const review = require('../bin/memory-judge-review');
const judge = require('../memory/memory-judge');
const { handleKnowledgeApi } = require('../http/knowledge-api');
const { recordMemoryJudgments } = require('../loops/brain-custom-writes');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wmjr-'));
const OLD_MS = Date.parse('2026-11-18T00:00:00Z');
const NOTE_1 = 'knowledge:wjr-note-1';
const NOTE_2 = 'knowledge:wjr-note-2';

/** A fresh, hermetic brain for one describe block (the brain module is a per-process singleton). */
function freshBrain(label) {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, `${label}-`));
  cloneDb(dir);
  return dir;
}

function dropBrain(dir) {
  brain.closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
}

function insertNote(id, { subject = 'Deploy window', predicate = 'is', object = 'Tuesday 09:00 UTC' } = {}) {
  brain.getDb().prepare(`
    INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?, 'fact', ?, ?, ?, 0.9, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 'active', 'llm', NULL)
  `).run(id, subject, predicate, object);
}

const INSERT_MODEL = `INSERT OR REPLACE INTO memory_judgments
  (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
   job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
  VALUES (?, ?, 'model', ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, ?, ?, ?, '2026-11-18T00:00:00Z')`;

/** One judge-labelled injection: a per-injection row plus one row per note label. */
function addModelInjection(receiptId, noteLabels, {
  needed = 'yes', jobKind = 'recall', arm = 'inject', judgeModel = 'judge-wjr', atMs = OLD_MS,
} = {}) {
  const db = brain.getDb();
  db.prepare(INSERT_MODEL).run(receiptId, '', null, null, needed, arm, null, null, jobKind, judgeModel, 'sess-wjr', `prompt-${receiptId}`, atMs);
  noteLabels.forEach((label, index) => {
    db.prepare(INSERT_MODEL).run(
      receiptId, label.id, label.relevance, label.usage, null, arm, index + 1, 0.9 - index * 0.1,
      jobKind, judgeModel, 'sess-wjr', `prompt-${receiptId}`, atMs,
    );
  });
}

const INSERT_OWNER = `INSERT OR REPLACE INTO memory_judgments
  (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
   job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
  VALUES (?, ?, 'owner', ?, NULL, NULL, NULL, 'inject', ?, ?, 'recall', NULL, 1, 'sess-wjr', ?, ?, '2026-11-18T00:00:00Z')`;

function addOwnerRow(receiptId, noteId, relevance = 'relevant') {
  brain.getDb().prepare(INSERT_OWNER).run(receiptId, noteId, relevance, 1, 0.5, `prompt-${receiptId}`, OLD_MS);
}

/** A fake CTM client: `getInjectionTurn` answers from a map, else the client's own refusal shape. */
function ctmStub(turns) {
  return {
    getInjectionTurn: async ({ receiptId }) => turns[receiptId] || { error: 'turn_not_found' },
  };
}

function turnFor() {
  return {
    prompt_text: 'What time is the deploy window?',
    reply_text: 'The deploy window is Tuesday 09:00 UTC.',
    next_prompt_text: '',
  };
}

/** A scripted terminal: the lines the owner types, as a stream the CLI reads. */
function scriptedInput(lines) {
  return Readable.from([`${lines.join('\n')}\n`]);
}

function outputSink() {
  const chunks = [];
  return { chunks, write(chunk) { chunks.push(String(chunk)); }, text() { return chunks.join(''); } };
}

/** Write a JSON import file under the test tmp root and return its path. */
function writeImportFile(name, body) {
  const file = path.join(TMP_ROOT, name);
  fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  return file;
}

/** A poster that records every payload the CLI hands the daemon (never a network call). */
function capturePoster() {
  const posted = [];
  return { posted, write: async (payload) => { posted.push(payload); return { written: payload.notes.length + 1 }; } };
}

/** Just the judge's rows — the ones an owner write must leave byte-identical. */
function dumpModelRows() {
  return JSON.stringify(brain.getDb()
    .prepare("SELECT * FROM memory_judgments WHERE judge = 'model' ORDER BY receipt_id, note_id")
    .all());
}

function ownerRowsFor(receiptId) {
  return brain.getDb()
    .prepare("SELECT * FROM memory_judgments WHERE judge = 'owner' AND receipt_id = ? ORDER BY note_id")
    .all(receiptId);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('a non-TTY stdin exits 2 and writes nothing', () => {
  let dataDir;
  before(() => { dataDir = freshBrain('nontty'); });
  after(() => { dropBrain(dataDir); });

  it('refuses with one line, before opening anything', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const code = await review.main(['--n', '2'], {
      isTTY: false, input: Readable.from([]), output: out, brain, write: poster.write,
    });
    assert.equal(code, 2);
    const lines = out.text().trimEnd().split('\n');
    assert.equal(lines.length, 1, 'exactly one line');
    assert.match(lines[0], /not a TTY/);
    assert.equal(poster.posted.length, 0, 'nothing was posted');
  });

  it('still refuses even when the flags are malformed (the TTY check runs first)', async () => {
    const out = outputSink();
    const code = await review.main(['--nope'], { isTTY: false, input: Readable.from([]), output: out, brain });
    assert.equal(code, 2);
    assert.match(out.text(), /not a TTY/);
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE judge = 'owner'").get().n, 0);
  });

  it('--help prints usage and exits 0 without a TTY (it reads and writes nothing)', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const code = await review.main(['--help'], {
      isTTY: false, input: Readable.from([]), output: out, brain, write: poster.write,
    });
    assert.equal(code, 0);
    assert.match(out.text(), /usage: node packages\/agent\/bin\/memory-judge-review\.js/);
    assert.match(out.text(), /--export/, '--help lists --export');
    assert.match(out.text(), /--import/, '--help lists --import');
    assert.equal(poster.posted.length, 0);
  });

  // The refusal message no longer points the owner at `! node` (no TTY there); it names the
  // non-interactive modes the /memory-review skill drives.
  it('the non-TTY message names --export / --import and never says "! node"', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const code = await review.main([], {
      isTTY: false, input: Readable.from([]), output: out, brain, write: poster.write,
    });
    assert.equal(code, 2);
    const text = out.text();
    assert.equal(text.includes('! node'), false, 'the message must not recommend `! node`');
    assert.equal(text.includes('!'), false, 'the message must not recommend the `!` prefix at all');
    assert.match(text, /--export/);
    assert.match(text, /--import/);
    assert.match(text, /not a TTY/);
    assert.equal(poster.posted.length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────

describe('scripted TTY input posts one payload per labelled injection and never touches a model row', () => {
  let dataDir;
  before(() => {
    dataDir = freshBrain('scripted');
    insertNote(NOTE_1, { subject: 'Deploy window', predicate: 'is', object: 'Tuesday 09:00 UTC' });
    insertNote(NOTE_2, { subject: 'Rollback owner', predicate: 'is', object: 'the release captain' });
    // Two notes on `wjr-a` (one of them "bad", so it is picked from the bad stratum); one note each
    // on the clean receipts, so --n 4 picks exactly [wjr-a, wjr-b, wjr-c].
    addModelInjection('wjr-a', [
      { id: NOTE_1, relevance: 'irrelevant', usage: 'ignored' },
      { id: NOTE_2, relevance: 'partial', usage: 'ignored' },
    ], { jobKind: 'recall' });
    addModelInjection('wjr-b', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
    addModelInjection('wjr-c', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
    addModelInjection('wjr-d', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
  });
  after(() => { dropBrain(dataDir); });

  it('labels one injection (re-prompting on a bad key), skips an empty answer and honours q', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const turns = { 'wjr-a': turnFor(), 'wjr-b': turnFor(), 'wjr-c': turnFor() };
    const modelsBefore = dumpModelRows();
    const code = await review.main(['--n', '4'], {
      isTTY: true,
      input: scriptedInput([
        'zz',    // wjr-a note 1: not a key -> re-prompt
        'i g',   // wjr-a note 1: irrelevant/ignored
        'p u',   // wjr-a note 2: partial/used
        'y',     // wjr-a needed
        '',      // wjr-b: empty -> skip this injection
        'q',     // wjr-c: quit
      ]),
      output: out,
      brain,
      ctm: ctmStub(turns),
      write: poster.write,
    });
    assert.equal(code, 0);

    const text = out.text();
    assert.match(text, /receipt=wjr-a/);
    assert.match(text, /relevance key \(r\/p\/i\/s\)/, 'the bad key re-prompted');
    assert.match(text, /skipping wjr-b \(empty answer\)/);
    assert.match(text, /receipt=wjr-c/);
    assert.match(text, /wrote 3 owner row\(s\) across 1 injection\(s\)/);

    // The model's verdict is the COMPARISON, shown only after the owner has labelled the
    // injection — never the anchor that would bias the κ these labels measure.
    const headerAt = text.indexOf('receipt=wjr-a');
    const labelPromptAt = text.indexOf('did this prompt need');
    const judgeAt = text.indexOf('judge said:');
    assert.ok(headerAt >= 0 && labelPromptAt >= 0 && judgeAt >= 0, 'the card, the label prompt and the judge line all appear');
    const beforeLabel = text.slice(headerAt, labelPromptAt);
    assert.equal(/relevance=|usage=|MODEL verdict/.test(beforeLabel), false, 'no model verdict before the owner labels');
    assert.ok(judgeAt > labelPromptAt, 'the judge verdict is printed after the owner labelled');
    assert.match(text, /judge said: note knowledge:wjr-note-1: relevance=irrelevant usage=ignored/);
    // A skipped injection never prints the model verdict at all.
    assert.equal(text.slice(text.indexOf('skipping wjr-b')).includes('judge said'), false, 'a skipped injection prints no verdict');

    // Exactly the one labelled injection was posted, and the payload is LABELS only (the daemon owns
    // every shared column): no arm/rank/score/judge field can travel from here.
    assert.equal(poster.posted.length, 1, 'only wjr-a was labelled');
    const payload = poster.posted[0];
    assert.deepEqual(Object.keys(payload).sort(), ['needed', 'notes', 'receipt_id']);
    assert.equal(payload.receipt_id, 'wjr-a');
    assert.equal(payload.needed, 'yes');
    assert.deepEqual(payload.notes, [
      { note_id: NOTE_1, relevance: 'irrelevant', usage: 'ignored' },
      { note_id: NOTE_2, relevance: 'partial', usage: 'used' },
    ]);

    // The judge's rows are byte-identical: the CLI wrote nothing at all.
    assert.equal(dumpModelRows(), modelsBefore);
  });
});

// ── skips on unreadable evidence ─────────────────────────────────────────────────────────────────

describe('an injection with unreadable evidence is skipped and said aloud', () => {
  let dataDir;
  before(() => {
    dataDir = freshBrain('skips');
    insertNote(NOTE_1);
    // wjr-turn: the judge's turn is gone; wjr-note: one shown note is not in the local brain.
    addModelInjection('wjr-turn', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
    addModelInjection('wjr-note', [{ id: 'knowledge:wjr-absent', relevance: 'relevant', usage: 'used' }]);
  });
  after(() => { dropBrain(dataDir); });

  it('says so for each and posts nothing', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const code = await review.main(['--n', '4'], {
      isTTY: true,
      input: scriptedInput(['q']),
      output: out,
      brain,
      ctm: ctmStub({}), // every turn is a refusal
      write: poster.write,
    });
    assert.equal(code, 0);
    assert.match(out.text(), /skipping wjr-note: note knowledge:wjr-absent is not in the local brain/);
    assert.match(out.text(), /skipping wjr-turn: turn unavailable \(turn_not_found\)/);
    assert.equal(poster.posted.length, 0);
  });
});

// ── --export ─────────────────────────────────────────────────────────────────────────────────────

describe('--export prints one blind JSON object without a TTY and writes nothing', () => {
  let dataDir;
  before(() => {
    dataDir = freshBrain('export');
    insertNote(NOTE_1, { subject: 'Deploy window', predicate: 'is', object: 'Tuesday 09:00 UTC' });
    insertNote(NOTE_2, { subject: 'Rollback owner', predicate: 'is', object: 'the release captain' });
    addModelInjection('wjr-x-a', [
      { id: NOTE_1, relevance: 'irrelevant', usage: 'ignored' },
      { id: NOTE_2, relevance: 'partial', usage: 'used' },
    ]);
    // An unreadable note and an unreadable turn both belong in `skipped`, never in `items`.
    addModelInjection('wjr-x-note', [{ id: 'knowledge:wjr-x-absent', relevance: 'relevant', usage: 'used' }]);
    addModelInjection('wjr-x-turn', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
  });
  after(() => { dropBrain(dataDir); });

  it('carries prompt / reply / note text and no model verdict, and skips unreadable evidence', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const code = await review.main(['--export', '--n', '4'], {
      isTTY: false,
      input: Readable.from([]),
      output: out,
      brain,
      ctm: ctmStub({ 'wjr-x-a': turnFor(), 'wjr-x-note': turnFor() }), // wjr-x-turn is unavailable
      write: poster.write,
    });
    assert.equal(code, 0);

    const payload = JSON.parse(out.text());
    assert.deepEqual(Object.keys(payload).sort(), ['items', 'skipped']);
    assert.equal(payload.items.length, 1);
    const item = payload.items[0];
    assert.equal(item.index, 1);
    assert.equal(item.receipt_id, 'wjr-x-a');
    assert.equal(item.prompt, 'What time is the deploy window?');
    assert.equal(item.reply, 'The deploy window is Tuesday 09:00 UTC.');
    assert.deepEqual(item.notes.map((note) => note.note_id), [NOTE_1, NOTE_2]);
    assert.match(item.notes[0].text, /Deploy window/);
    assert.match(item.notes[1].text, /Rollback owner/);

    // BLIND: the model's verdict (relevance / usage / needed) must not leak into the export.
    for (const word of ['relevance', 'usage', 'needed']) {
      assert.equal(out.text().includes(word), false, `export must not contain "${word}"`);
    }
    assert.deepEqual(payload.skipped.map((s) => s.receipt_id).sort(), ['wjr-x-note', 'wjr-x-turn']);
    assert.equal(poster.posted.length, 0, 'export never posts');
  });

  it('prints {"items":[],"skipped":[]} and exits 0 when nothing matches', async () => {
    const out = outputSink();
    const code = await review.main(['--export', '--since', '2099-01-01'], {
      isTTY: false, input: Readable.from([]), output: out, brain,
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out.text()), { items: [], skipped: [] });
  });
});

// ── --import ─────────────────────────────────────────────────────────────────────────────────────

describe('--import: validate everything, then post one payload per entry', () => {
  let dataDir;
  before(() => {
    dataDir = freshBrain('import');
    insertNote(NOTE_1, { subject: 'Deploy window', predicate: 'is', object: 'Tuesday 09:00 UTC' });
    insertNote(NOTE_2, { subject: 'Rollback owner', predicate: 'is', object: 'the release captain' });
    addModelInjection('wjr-i-a', [
      { id: NOTE_1, relevance: 'irrelevant', usage: 'ignored' },
      { id: NOTE_2, relevance: 'partial', usage: 'used' },
    ]);
    addModelInjection('wjr-i-b', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
    addModelInjection('wjr-i-owned', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
    addOwnerRow('wjr-i-owned', NOTE_1, 'relevant');
  });
  after(() => { dropBrain(dataDir); });

  const VALID = {
    labels: [
      {
        receipt_id: 'wjr-i-a',
        needed: 'yes',
        notes: [
          { note_id: NOTE_1, relevance: 'stale_or_wrong', usage: 'contradicted' },
          { note_id: NOTE_2, relevance: 'partial', usage: 'used' },
        ],
      },
      { receipt_id: 'wjr-i-b', needed: 'unclear', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] },
    ],
  };

  it('posts one payload per entry from a file, without a TTY', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const file = writeImportFile('valid.json', VALID);
    const code = await review.main(['--import', file], {
      isTTY: false, input: Readable.from([]), output: out, brain, write: poster.write,
    });
    assert.equal(code, 0);
    assert.equal(poster.posted.length, 2, 'one write per entry');
    assert.deepEqual(poster.posted[0], {
      receipt_id: 'wjr-i-a',
      needed: 'yes',
      notes: [
        { note_id: NOTE_1, relevance: 'stale_or_wrong', usage: 'contradicted' },
        { note_id: NOTE_2, relevance: 'partial', usage: 'used' },
      ],
    });
    assert.deepEqual(Object.keys(poster.posted[1]).sort(), ['needed', 'notes', 'receipt_id'], 'the interactive payload shape');
    assert.match(out.text(), /wrote 5 owner row\(s\) across 2 injection\(s\)/);
  });

  it('--import - reads the labels from stdin', async () => {
    const out = outputSink();
    const poster = capturePoster();
    const code = await review.main(['--import', '-'], {
      isTTY: false, input: Readable.from([JSON.stringify(VALID)]), output: out, brain, write: poster.write,
    });
    assert.equal(code, 0);
    assert.equal(poster.posted.length, 2);
  });

  const INVALID = [
    ['an enum value outside the labels', { labels: [{ receipt_id: 'wjr-i-b', needed: 'maybe', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] }] }],
    ['an unknown receipt', { labels: [{ receipt_id: 'wjr-i-never', needed: 'yes', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] }] }],
    ['a foreign note_id', { labels: [{ receipt_id: 'wjr-i-b', needed: 'yes', notes: [{ note_id: 'knowledge:nope', relevance: 'relevant', usage: 'used' }] }] }],
    ['a receipt whose notes are not all labelled', { labels: [{ receipt_id: 'wjr-i-a', needed: 'yes', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] }] }],
    ['a duplicate receipt', { labels: [
      { receipt_id: 'wjr-i-b', needed: 'yes', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] },
      { receipt_id: 'wjr-i-b', needed: 'no', notes: [{ note_id: NOTE_1, relevance: 'partial', usage: 'ignored' }] },
    ] }],
    ['a receipt that already has an owner row', { labels: [{ receipt_id: 'wjr-i-owned', needed: 'yes', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] }] }],
  ];

  for (const [name, body] of INVALID) {
    it(`rejects ${name} with exit 2 and writes nothing`, async () => {
      const out = outputSink();
      const err = outputSink();
      const poster = capturePoster();
      const file = writeImportFile(`bad-${name.replace(/[^a-z]+/gi, '-')}.json`, body);
      const code = await review.main(['--import', file], {
        isTTY: false, input: Readable.from([]), output: out, err, brain, write: poster.write,
      });
      assert.equal(code, 2);
      assert.equal(poster.posted.length, 0, 'nothing is posted on a bad import');
      assert.match(err.text(), /memory-judge-review:/, 'names the first bad entry on stderr');
    });
  }

  it('--export and --import together exit 2', async () => {
    const out = outputSink();
    const err = outputSink();
    const poster = capturePoster();
    const code = await review.main(['--export', '--import', writeImportFile('inert.json', VALID)], {
      isTTY: true, input: Readable.from([]), output: out, err, brain, write: poster.write,
    });
    assert.equal(code, 2);
    assert.equal(poster.posted.length, 0);
  });
});

// ── stratification ───────────────────────────────────────────────────────────────────────────────

describe('the pick is stratified: half (rounded up) from the bad stratum', () => {
  let dataDir;
  before(() => {
    dataDir = freshBrain('strata');
    insertNote(NOTE_1);
    for (let index = 0; index < 6; index += 1) {
      addModelInjection(`wjr6b-${index}`, [{ id: NOTE_1, relevance: index % 2 ? 'stale_or_wrong' : 'irrelevant', usage: 'used' }]);
    }
    for (let index = 0; index < 6; index += 1) {
      addModelInjection(`wjr6c-${index}`, [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
    }
    // Already labelled by the owner: never a candidate again.
    addModelInjection('wjr6o-0', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
    addOwnerRow('wjr6o-0', NOTE_1, 'relevant');
  });
  after(() => { dropBrain(dataDir); });

  it('classifies the strata and picks two of each for --n 4', () => {
    const strata = review.candidateStrata(brain.getDb(), { sinceMs: 0 });
    const bad = strata.bad.filter((id) => id.startsWith('wjr6b-'));
    const clean = strata.clean.filter((id) => id.startsWith('wjr6c-'));
    assert.equal(bad.length, 6);
    assert.equal(clean.length, 6);
    assert.equal([...strata.bad, ...strata.clean].includes('wjr6o-0'), false, 'an owner-labelled injection is excluded');

    const picked = review.selectCandidates({ bad, clean }, 4);
    assert.equal(picked.length, 4);
    assert.equal(picked.filter((id) => id.startsWith('wjr6b-')).length, 2);
    assert.equal(picked.filter((id) => id.startsWith('wjr6c-')).length, 2);
    // The bad half comes first, and its choice is the first bad receipts in id order.
    assert.deepEqual(picked.slice(0, 2), ['wjr6b-0', 'wjr6b-1']);
  });

  it('takes fewer when a stratum is short', () => {
    assert.deepEqual(review.selectCandidates({ bad: ['b1'], clean: ['c1', 'c2', 'c3'] }, 4), ['b1', 'c1', 'c2']);
    assert.deepEqual(review.selectCandidates({ bad: [], clean: ['c1', 'c2', 'c3'] }, 4), ['c1', 'c2']);
    assert.deepEqual(review.selectCandidates({ bad: ['b1', 'b2'], clean: [] }, 3), ['b1', 'b2']);
  });
});

// ── the read-only open ───────────────────────────────────────────────────────────────────────────

describe('the CLI opens the brain read-only', () => {
  let dataDir;
  before(() => {
    dataDir = freshBrain('readonly');
    insertNote(NOTE_1);
    addModelInjection('wjr-ro', [{ id: NOTE_1, relevance: 'relevant', usage: 'used' }]);
  });
  after(() => { dropBrain(dataDir); });

  it('--brain <path> opens read-only: a write through the handle is refused', () => {
    const handle = review.openReadBrain({ brainPath: path.join(dataDir, 'brain.db') });
    try {
      assert.equal(handle.getDb().readonly, true, 'the handle is a readonly connection');
      assert.throws(() => handle.getDb()
        .prepare("INSERT INTO memory_judgments (receipt_id, note_id, judge) VALUES ('x','y','owner')")
        .run(), /readonly/i);
    } finally {
      handle.close();
    }
  });
});

// ── the daemon route ─────────────────────────────────────────────────────────────────────────────

/** A fake res for jsonResponse(); `done` resolves when the handler ends the response. */
function fakeRes() {
  const out = {};
  let settle;
  const done = new Promise((resolve) => { settle = resolve; });
  return {
    out,
    done,
    writeHead(status, headers) { out.status = status; out.headers = headers; },
    end(body) { out.body = body; settle(); },
    json() { return JSON.parse(out.body); },
  };
}

/** A fake POST request carrying `body` as JSON; the guards are injected, so no real socket is built. */
function fakePost(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.method = 'POST';
  return req;
}

/** Drive the daemon route with the two loopback/proof guards stubbed open (or shut). */
async function callOwnerRoute(body, deps = {}) {
  const res = fakeRes();
  const url = new URL(`http://localhost${review.DAEMON_ROUTE}`);
  const handled = handleKnowledgeApi(fakePost(body), res, url, {
    brain,
    readBrain: () => { throw new Error('the owner route reads the brain directly'); },
    respondWithApiRead: () => { throw new Error('the owner route is not an api-read route'); },
    writeBrain: (method, args = []) => {
      assert.equal(method, 'recordMemoryJudgments', 'the owner route writes through the judge\'s one op');
      return Promise.resolve(recordMemoryJudgments(args[0]));
    },
    isLoopbackRequest: deps.isLoopbackRequest || (() => true),
    hasInternalCallerProof: deps.hasInternalCallerProof || (() => true),
    apiToken: 'test-token',
  });
  assert.equal(handled, true, 'the route is handled');
  await res.done;
  return res;
}

describe(`POST ${review.DAEMON_ROUTE} (the daemon write)`, () => {
  let dataDir;
  before(() => {
    dataDir = freshBrain('route');
    insertNote(NOTE_1, { subject: 'Deploy window', predicate: 'is', object: 'Tuesday 09:00 UTC' });
    insertNote(NOTE_2, { subject: 'Rollback owner', predicate: 'is', object: 'the release captain' });
    addModelInjection('hjr-a', [
      { id: NOTE_1, relevance: 'irrelevant', usage: 'ignored' },
      { id: NOTE_2, relevance: 'partial', usage: 'used' },
    ], { jobKind: 'recall', judgeModel: 'judge-route', arm: 'inject' });
  });
  after(() => { dropBrain(dataDir); });

  it('writes judge=owner rows, copying the shared columns, and leaves the model rows byte-identical', async () => {
    const modelsBefore = dumpModelRows();
    const res = await callOwnerRoute({
      receipt_id: 'hjr-a',
      needed: 'yes',
      notes: [
        { note_id: NOTE_1, relevance: 'stale_or_wrong', usage: 'contradicted' },
        { note_id: NOTE_2, relevance: 'partial', usage: 'used' },
      ],
    });
    assert.equal(res.out.status, 200);
    assert.deepEqual(res.json(), { written: 3 }, 'two note rows + one per-injection row');

    const rows = ownerRowsFor('hjr-a');
    assert.equal(rows.length, 3);
    const injection = rows.find((row) => row.note_id === '');
    assert.equal(injection.needed, 'yes');
    assert.equal(injection.relevance, null);
    assert.equal(injection.judge_model, null);
    const byId = new Map(rows.filter((row) => row.note_id !== '').map((row) => [row.note_id, row]));
    assert.deepEqual([byId.get(NOTE_1).relevance, byId.get(NOTE_1).usage], ['stale_or_wrong', 'contradicted']);
    assert.deepEqual([byId.get(NOTE_2).relevance, byId.get(NOTE_2).usage], ['partial', 'used']);
    // Shared columns copied from the daemon's own model rows, never from the request.
    for (const row of rows) {
      assert.equal(row.arm, 'inject');
      assert.equal(row.job_kind, 'recall');
      assert.equal(row.session_id, 'sess-wjr');
      assert.equal(row.prompt_id, 'prompt-hjr-a');
      assert.equal(row.injected_at_ms, OLD_MS);
      assert.equal(row.rubric_version, judge.RUBRIC_VERSION);
    }
    assert.equal(byId.get(NOTE_1).rank, 1);
    assert.equal(byId.get(NOTE_2).rank, 2);
    // The judge's rows are byte-identical: the write only ever added judge='owner' rows.
    assert.equal(dumpModelRows(), modelsBefore);
  });

  it('rejects judge="model" from the caller (400, nothing written)', async () => {
    const before = brain.getDb().prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE judge = 'owner'").get().n;
    const res = await callOwnerRoute({
      receipt_id: 'hjr-a', judge: 'model', needed: 'yes',
      notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }],
    });
    assert.equal(res.out.status, 400);
    assert.match(res.json().error, /judge must not be set/);
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE judge = 'owner'").get().n, before);
  });

  it('rejects an unknown receipt (400)', async () => {
    const res = await callOwnerRoute({
      receipt_id: 'hjr-never-judged', needed: 'yes',
      notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }],
    });
    assert.equal(res.out.status, 400);
    assert.match(res.json().error, /unknown receipt/);
  });

  it('rejects an invalid label (400)', async () => {
    const res = await callOwnerRoute({
      receipt_id: 'hjr-a', needed: 'maybe',
      notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }],
    });
    assert.equal(res.out.status, 400);
    assert.match(res.json().error, /needed must be one of/);

    const badRelevance = await callOwnerRoute({
      receipt_id: 'hjr-a', needed: 'yes',
      notes: [{ note_id: NOTE_1, relevance: 'sortof', usage: 'used' }],
    });
    assert.equal(badRelevance.out.status, 400);
    assert.match(badRelevance.json().error, /relevance must be one of/);

    const unknownNote = await callOwnerRoute({
      receipt_id: 'hjr-a', needed: 'yes',
      notes: [{ note_id: 'knowledge:not-shown', relevance: 'relevant', usage: 'used' }],
    });
    assert.equal(unknownNote.out.status, 400);
    assert.match(unknownNote.json().error, /not a shown note/);
  });

  it('refuses a non-loopback caller or a missing proof (403, nothing written)', async () => {
    const before = brain.getDb().prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE judge = 'owner'").get().n;
    const notLoopback = await callOwnerRoute(
      { receipt_id: 'hjr-a', needed: 'yes', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] },
      { isLoopbackRequest: () => false },
    );
    assert.equal(notLoopback.out.status, 403);
    const noProof = await callOwnerRoute(
      { receipt_id: 'hjr-a', needed: 'yes', notes: [{ note_id: NOTE_1, relevance: 'relevant', usage: 'used' }] },
      { hasInternalCallerProof: () => false },
    );
    assert.equal(noProof.out.status, 403);
    assert.equal(brain.getDb().prepare("SELECT COUNT(*) AS n FROM memory_judgments WHERE judge = 'owner'").get().n, before);
  });
});

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});
