'use strict';

// The turn-level judge's PURE helpers — grouping, pooling, the two cards and
// the need answer parser. NO database, no CTM, no provider: everything here is a pure function of its
// arguments, so it lives in the unit tier. The flow cases live in
// tests-integration/memory-judge.test.js over the fixture brain and the fake seams.

const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const judge = require('../memory/memory-judge');
// The AGENTIC judge for DELIVERED (inject-arm) notes — the batch seam, the
// read-only tool set and the run-scoped sink suppression. The run-level routing lives in
// tests/memory-judge-in-context.test.js (the same fake-brain/fake-CTM pattern).
const agentic = require('../memory/memory-judge-agentic');
const modelRoles = require('../llm/model-roles');
// The ONE delivered-text renderer and
// the ONE row -> projection seam. The judge card text must be the delivered record of the SAME projection
// the agent received — never a second, longer rendering of the stored row.
const { deliveredNoteText } = require('../context/agent-memory-briefing');
const { noteProjectionForRow } = require('../brain/agent-memory-recall');

const sha256hex = (text) => crypto.createHash('sha256').update(text).digest('hex');

// A fixture prompt id and note ids, all invented. The precomputed pool order below is
// sha256(prompt_id + '\0' + note_id) hex ascending, computed independently of the module.
const PROMPT = 'p-fixed';
const NOTE_IDS = ['n1', 'n2', 'n3', 'n4', 'n5'];
const POOL_ORDER = ['n2', 'n3', 'n5', 'n1', 'n4'];

describe('constants: RUBRIC_VERSION 4 and POOL_DEPTH 10', () => {
  it('bumps the rubric to 4 (the card grades the delivered text) and pins the pool depth', () => {
    assert.equal(judge.RUBRIC_VERSION, 4, 'a card/rubric change bumps the version');
    assert.equal(judge.POOL_DEPTH, 10, 'the pooled card depth = memory-replay freeze.js POOL_DEPTH');
  });

  it('NEED_RUBRIC is the rubric text byte for byte (sha256 pinned)', () => {
    // A change to NEED_RUBRIC MUST change this hash (and RUBRIC_VERSION above) — the retest guard.
    assert.equal(typeof judge.NEED_RUBRIC, 'string');
    assert.equal(sha256hex(judge.NEED_RUBRIC), 'aace712590f6be3cdf126a7cc0e2325a4605250653a4fca04ca5c67962981ac7');
    // The rubric's wording: earlier sessions only, the current session excluded.
    assert.ok(judge.NEED_RUBRIC.includes('context from EARLIER sessions'));
    assert.ok(judge.NEED_RUBRIC.includes('CURRENT session'));
    assert.ok(judge.NEED_RUBRIC.endsWith('{"needed":"yes|no|unclear"}'), 'the output contract closes the text');
  });
});

describe('groupTurns groups ledger rows by turn', () => {
  it('keys by session_id + NUL + prompt_id and skips rows without a prompt_id', () => {
    const rows = [
      { session_id: 's1', prompt_id: 'a', receipt_id: 'r1' },
      { session_id: 's1', prompt_id: 'a', receipt_id: 'r2' },
      { session_id: 's1', prompt_id: 'b', receipt_id: 'r3' },
      { session_id: 's2', prompt_id: 'a', receipt_id: 'r4' },
      { session_id: 's2', prompt_id: '', receipt_id: 'r5' },
    ];
    const groups = judge.groupTurns(rows);
    assert.equal(groups instanceof Map, true);
    assert.equal(groups.size, 3, 'two turns in s1, one in s2; the empty prompt_id is not grouped');
    assert.deepEqual(groups.get('s1\u0000a').map((row) => row.receipt_id), ['r1', 'r2']);
    assert.deepEqual(groups.get('s1\u0000b').map((row) => row.receipt_id), ['r3']);
    assert.deepEqual(groups.get('s2\u0000a').map((row) => row.receipt_id), ['r4']);
  });

  it('is empty for no rows', () => {
    assert.equal(judge.groupTurns([]).size, 0);
    assert.equal(judge.groupTurns(undefined).size, 0);
  });
});

describe('poolTurnNotes pools a turn\'s notes', () => {
  it('unions every receipt\'s note_ids, deduped, in sha256(prompt_id + NUL + id) asc order', () => {
    const turnRows = [
      { note_ids: ['n1', 'n2', 'n3'] },
      { note_ids: ['n3', 'n4', 'n5'] },
    ];
    assert.deepEqual(judge.poolTurnNotes(turnRows, PROMPT), POOL_ORDER, 'deduped and hash-ordered');
  });

  it('caps the pool at POOL_DEPTH', () => {
    const many = Array.from({ length: 12 }, (_, index) => `note-${String(index).padStart(2, '0')}`);
    const pooled = judge.poolTurnNotes([{ note_ids: many }], 'p-cap');
    assert.equal(pooled.length, judge.POOL_DEPTH);
    // The cap keeps the FIRST POOL_DEPTH ids in hash order.
    const expected = [...many].sort((a, b) => {
      const ka = sha256hex(`p-cap\u0000${a}`); const kb = sha256hex(`p-cap\u0000${b}`);
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    }).slice(0, judge.POOL_DEPTH);
    assert.deepEqual(pooled, expected);
  });

  it('is empty for an empty turn and ignores blank ids', () => {
    assert.deepEqual(judge.poolTurnNotes([], PROMPT), []);
    assert.deepEqual(judge.poolTurnNotes([{ note_ids: ['', null, undefined] }], PROMPT), []);
  });
});

describe('buildTurnCard is arm-blind and shows no rank or score', () => {
  it('renders PROMPT / NOTES (id + text) / REPLY / NEXT PROMPT', () => {
    const card = judge.buildTurnCard({
      prompt: 'What time is the deploy window?',
      reply: 'Tuesday 09:00 UTC.',
      nextPrompt: '',
      notes: [{ id: 'n1', text: 'deploy window is Tuesday 09:00 UTC' }],
    });
    assert.equal(card, [
      'PROMPT:',
      'What time is the deploy window?',
      '',
      'NOTES:',
      '- id=n1',
      '  deploy window is Tuesday 09:00 UTC',
      '',
      'REPLY:',
      'Tuesday 09:00 UTC.',
      '',
      'NEXT PROMPT:',
      '(none)',
    ].join('\n'));
    assert.equal(card.includes('rank='), false, 'the pooled card never shows a rank');
    assert.equal(card.includes('score='), false, 'the pooled card never shows a score');
    assert.equal(card.includes('\t'), false, 'no tabs (the tab lint reads source, this is the rendered card)');
  });

  it('shows (none) for an empty note list and clips the text bounds like buildCard', () => {
    const card = judge.buildTurnCard({ prompt: '', reply: '', nextPrompt: '', notes: [] });
    assert.ok(card.includes('NOTES:\n(none)'));
    assert.ok(card.includes('PROMPT:\n(empty)'));
    assert.ok(card.includes('REPLY:\n(empty)'));
    const long = 'x'.repeat(judge.BOUNDS.prompt + 50);
    const clipped = judge.buildTurnCard({ prompt: long, reply: '', nextPrompt: '', notes: [] });
    assert.equal(clipped.includes('x'.repeat(judge.BOUNDS.prompt + 1)), false, 'the prompt is clipped to BOUNDS.prompt');
  });
});

describe('buildNeedCard builds the card', () => {
  it('omits the RECENT CONTEXT section when the tail is empty', () => {
    const card = judge.buildNeedCard({ contextTail: '', prompt: 'P', reply: 'R', nextPrompt: '' });
    assert.equal(card, ['PROMPT:', 'P', '', 'REPLY:', 'R', '', 'NEXT PROMPT:', '(none)'].join('\n'));
  });

  it('leads with RECENT CONTEXT when a tail is present', () => {
    const card = judge.buildNeedCard({ contextTail: 'T', prompt: 'P', reply: 'R', nextPrompt: 'N' });
    assert.equal(card, [
      "RECENT CONTEXT (end of the agent's current session, before the prompt):",
      'T',
      '',
      'PROMPT:',
      'P',
      '',
      'REPLY:',
      'R',
      '',
      'NEXT PROMPT:',
      'N',
    ].join('\n'));
  });

  it('treats a missing contextTail as empty', () => {
    const card = judge.buildNeedCard({ prompt: 'P', reply: 'R', nextPrompt: '' });
    assert.equal(card.startsWith('RECENT CONTEXT'), false);
  });
});

describe('parseNeedAnswer is strict', () => {
  it('accepts exactly one of NEEDED_LABELS as the whole answer, fenced, or as the outermost object', () => {
    for (const label of judge.NEEDED_LABELS) {
      assert.deepEqual(judge.parseNeedAnswer(`{"needed":"${label}"}`), { ok: true, needed: label });
    }
    assert.deepEqual(judge.parseNeedAnswer('```json\n{"needed":"no"}\n```'), { ok: true, needed: 'no' });
    // The outermost {..} is accepted even when surrounded by prose.
    assert.deepEqual(judge.parseNeedAnswer('I think: {"needed":"unclear"} — done'), { ok: true, needed: 'unclear' });
  });

  it('rejects a bad label as bad_needed and non-JSON as parse_error', () => {
    assert.deepEqual(judge.parseNeedAnswer('{"needed":"maybe"}'), { ok: false, reason: 'bad_needed' });
    assert.deepEqual(judge.parseNeedAnswer('{"needed":1}'), { ok: false, reason: 'bad_needed' });
    assert.deepEqual(judge.parseNeedAnswer('not json at all'), { ok: false, reason: 'parse_error' });
    assert.deepEqual(judge.parseNeedAnswer(''), { ok: false, reason: 'parse_error' });
    assert.deepEqual(judge.parseNeedAnswer('[1,2,3]'), { ok: false, reason: 'parse_error' });
  });

  it('reads the reply text from a {content} object too', () => {
    assert.deepEqual(judge.parseNeedAnswer({ content: '{"needed":"yes"}' }), { ok: true, needed: 'yes' });
  });
});

describe('the judge card grades the DELIVERED text', () => {
  // A native derived-document row exactly as the importer writes one (adapters/memory-file-knowledge.js):
  // `object` + a summary in `metadata.source_summary`, and the FULL file note body in `metadata.body`.
  // The delivered record carries the SUMMARY (cut to MAX_SUMMARY 240), never the 1,800-char body. The
  // OLD row-text renderer (`noteTextFromRow`, BOUNDS.note = 2000) instead pastes `metadata.body` in
  // whole — so the tail marker distinguishes the delivered text from the row text.
  const TAIL = 'END-OF-BODY-MARKER';
  const BODY = 'x'.repeat(1800 - TAIL.length) + TAIL; // exactly 1,800 chars, ending in the marker
  const nativeRow = {
    id: 'note-native-derived',
    status: 'active',
    extraction_method: 'memory-file',
    subject: 'owner',
    predicate: 'notes',
    object: 'row object text',
    // The importer stores the backing memory id here; the live brief renders it as the record's
    // `sources:` line, so the judge's projection must show the SAME id (not the file path key).
    source_memory_ids: JSON.stringify(['mem-native-1']),
    metadata_json: JSON.stringify({
      type: 'project',
      source_id: 'file:notes/derived.md',
      source_summary: 'a derived summary',
      body: BODY,
    }),
  };

  it('renders the row\'s delivered record (the SAME projection), never the row text with the body tail', () => {
    const projection = noteProjectionForRow(nativeRow);
    assert.ok(projection, 'the native row projects (a derived document)');
    const delivered = deliveredNoteText(projection);
    // The card text is the delivered record — the same renderer, the same projection the agent received.
    assert.equal(judge.noteTextForJudge(nativeRow), delivered);
    // A derived document's body is never rendered, so its record is
    // PARTIAL and carries the one `full note:` pointer line, immediately before its scope line.
    assert.equal(delivered, '- [note-native-derived r1] project (derived document): a derived summary\n  full note: memda_memory_read id=note-native-derived\n  scope: unknown; sources: mem-native-1');
    // The pointer is pinned EXPLICITLY (not only through the whole-string literal above),
    // so the judge-text pin removed from memory-section-study.test.js stays covered here.
    assert.ok(delivered.includes('full note: memda_memory_read id='), 'the judge grades the pointer line');
    // The 1,800-char body's tail is NOT in the card text — the body is not part of the delivered record.
    assert.equal(delivered.includes(TAIL), false, 'the delivered record never carries the body tail');
    assert.equal(judge.noteTextForJudge(nativeRow).includes(TAIL), false);
    // …and the OLD row-text renderer DOES paste the whole 1,800-char body — the regression this guards.
    assert.equal(
      judge.noteTextFromRow(nativeRow).includes(TAIL), true,
      'the old row renderer shows the whole body (the regression this guards against)',
    );
  });

  it('renders a canonical agent row through the SAME delivered projection', () => {
    const canonRow = {
      id: 'note-agent-1',
      status: 'active',
      extraction_method: 'agent',
      valid_from: '2026-11-01T00:00:00Z',
      metadata_json: JSON.stringify({
        agent_memory: { type: 'note', summary: 'a canonical agent note', body: 'the whole assertion', why: 'because it matters' },
      }),
    };
    const delivered = deliveredNoteText(noteProjectionForRow(canonRow));
    assert.equal(judge.noteTextForJudge(canonRow), delivered);
    // A canonical note is delivered as its owner assertion (the whole body), never as `summary`.
    assert.equal(delivered, '- [note-agent-1 r1] note (owner assertion):\n  the whole assertion\n  scope: unknown; sources: none');
  });

  it('falls back to the row text when a row cannot be projected (fail-safe, nothing new recorded)', () => {
    // No `agent_memory` envelope and not a memory-file row: there is no projection to deliver, so the
    // card keeps the row's own text rather than going empty.
    const unprojectable = {
      id: 'note-unprojectable',
      subject: 'the subject', predicate: 'is', object: 'the object', metadata_json: JSON.stringify({}),
    };
    assert.equal(noteProjectionForRow(unprojectable), null);
    assert.equal(judge.noteTextForJudge(unprojectable), judge.noteTextFromRow(unprojectable));
    assert.equal(judge.noteTextForJudge(unprojectable).length > 0, true);
  });
});

// The THREE offline readers of a stored row — the
// freezer's `readNoteTexts` (the text a new frozen set labels), the same module's `cardTextById` (the
// `--export-cards` re-export path over a set's OWN `corpus.jsonl` rows) and the replay CLI's
// `noteTextForId` (the arm table's note seam) — render the SAME delivered text the live judge grades,
// through the ONE renderer `memory-judge.js#noteTextForJudge`, never the old row text (`noteTextFromRow`).
// Still PURE: row objects and the freeze writer's own row mapping, no database, no process, so it stays
// in the unit tier with the rest of this file.
describe('the offline freeze/replay readers grade the delivered text', () => {
  const freeze = require('../eval/memory-replay/freeze');
  const replayCli = require('../bin/memory-retrieval-replay');
  const freezeBin = require('../bin/memory-retrieval-freeze');

  // The same invented native derived-document row the describe above uses: the FULL file note body
  // lives in `metadata.body`, while the DELIVERED record carries only the summary. The old row renderer
  // (`noteTextFromRow`, BOUNDS.note = 2000) pastes the whole 1,800-char body, so the tail marker tells the
  // delivered text apart from the row text.
  const TAIL = 'ZZ-END-OF-BODY';
  const BODY = 'x'.repeat(1800 - TAIL.length) + TAIL;
  const NATIVE_ID = 'note-native-derived';
  const nativeRow = () => ({
    id: NATIVE_ID, status: 'active', extraction_method: 'memory-file',
    subject: 'owner', predicate: 'notes', object: 'row object text',
    first_seen: '2026-11-26T00:00:00Z',
    source_memory_ids: JSON.stringify(['mem-1']),
    metadata_json: JSON.stringify({
      type: 'project', source_id: 'file:notes/derived.md', source_summary: 'a derived summary', body: BODY,
    }),
  });
  /** A brain whose only row is `row` — these readers touch nothing but `getKnowledge`. */
  const fakeBrain = (row) => ({ getKnowledge: (id) => (row && String(id) === row.id ? row : null) });

  it('readNoteTexts returns the delivered record, never the row text', () => {
    const row = nativeRow();
    const notes = freeze.readNoteTexts(fakeBrain(row), [NATIVE_ID]);
    assert.equal(notes.length, 1, 'the row is pooled and shown');
    assert.equal(notes[0].text, judge.noteTextForJudge(row), 'the frozen label text is the delivered record');
    assert.notEqual(notes[0].text, judge.noteTextFromRow(row), 'never the old row text');
    assert.equal(notes[0].text.includes(TAIL), false, 'the delivered record never carries the 1,800-char body tail');
  });

  it('the replay CLI renders each brain row through the judge\'s delivered text, null for a missing row', () => {
    const row = nativeRow();
    assert.equal(replayCli.noteTextForId(fakeBrain(row), NATIVE_ID), judge.noteTextForJudge(row));
    assert.notEqual(replayCli.noteTextForId(fakeBrain(row), NATIVE_ID), judge.noteTextFromRow(row));
    assert.equal(replayCli.noteTextForId(fakeBrain(row), NATIVE_ID).includes(TAIL), false);
    assert.equal(replayCli.noteTextForId(fakeBrain(row), 'note-absent'), null, 'an absent row is a missing note');
    // An unreadable store is a missing note, never a crash (the inline closure's contract, now a named seam).
    assert.equal(replayCli.noteTextForId({ getKnowledge: () => { throw new Error('unreadable store'); } }, NATIVE_ID), null);
  });

  it('a row the projection cannot build keeps its row text (never null), for every reader', () => {
    const plain = { id: 'note-plain', subject: 'the subject', predicate: 'is', object: 'the object', metadata_json: JSON.stringify({}) };
    const notes = freeze.readNoteTexts(fakeBrain(plain), [plain.id]);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].text, judge.noteTextFromRow(plain), 'the fail-safe keeps the row text');
    assert.equal(notes[0].text.length > 0, true, 'a caller never gets a null or empty note it used to get text for');
    // An absent row is skipped exactly as before: a string is never replaced by a null-text note.
    assert.deepEqual(freeze.readNoteTexts(fakeBrain(plain), ['note-absent']), []);
    // The re-export path falls back the same way …
    assert.equal(freeze.cardTextById([plain]).get(plain.id), judge.noteTextFromRow(plain));
    // … and so does the CLI seam.
    assert.equal(replayCli.noteTextForId(fakeBrain(plain), plain.id), judge.noteTextFromRow(plain));
  });

  it('the re-export path renders the same delivered text as the first export, over the writer\'s own corpus row', () => {
    const row = nativeRow();
    // The freeze writer's own corpus-row builder (`bin/memory-retrieval-freeze.js#corpusRowsFor`): the
    // `SELECT *` row plus `created_at_ms`. The db handle is STUBBED — this is the stored row SHAPE, not a
    // database — and the row is round-tripped through JSON exactly as `corpus.jsonl` writes and reads it.
    const db = { prepare: () => ({ all: () => [row] }) };
    const corpusRows = JSON.parse(JSON.stringify(freezeBin.corpusRowsFor({ getDb: () => db }, [NATIVE_ID])));
    assert.equal(corpusRows.length, 1, 'the writer returns the row it stored');
    // The first export's card text, what a labeller is shown.
    const firstExport = freeze.readNoteTexts(fakeBrain(row), [NATIVE_ID]);
    assert.equal(firstExport.length, 1);
    assert.equal(firstExport[0].text, judge.noteTextForJudge(row), 'the first export showed the delivered record');
    assert.equal(firstExport[0].text.includes(TAIL), false, 'delivered text, never the row text');
    // The re-export re-renders the set's OWN stored row and lands on the same text, so a set
    // frozen after this change labels and scores on the text the agent received, with no fallback drift.
    assert.equal(freeze.cardTextById(corpusRows).get(NATIVE_ID), firstExport[0].text);
    assert.equal(freeze.cardTextById(corpusRows).get(NATIVE_ID), judge.noteTextForJudge(row));
  });
});

// ── The agentic judge — batch seam, read-only tools, sink suppression ────────────────────────
// The loop itself is a seam (`runAgentLoop`), so nothing here reaches a network, a model or a DB: the
// pinned model is mocked, the loop is a function, and the only filesystem use is an owned temp root.

/** A brain that can resolve the pinned judge model, and nothing else. */
function pinnedBrain() {
  const row = { id: 'prov-pin', type: 'openai', api_key: 'invented', base_url: 'http://127.0.0.1:1/v1' };
  return { getModelProviderWithKey: () => row, getModelProvider: () => row };
}

/** One loop result whose last fenced block holds exactly these labels. */
function loopResult(labels) {
  return {
    success: true,
    output: `read the notes\n\n\`\`\`json\n${labels.map((l) => JSON.stringify(l)).join('\n')}\n\`\`\``,
    usage: { input: 11, output: 7 },
    runMetrics: { turns: 3 },
  };
}

const ONE_ITEM = [{ item: '1', prompt: 'p', note: 'n', reply: 'r', next_prompt: '' }];

describe('judgeBatch: the loop is read-only and offline, and its temp dir never survives', () => {
  it('planTools returns the plan set and refuses a network-shaped tool (a hard failure, never a silent drop)', () => {
    const tools = agentic.planTools();
    assert.ok(tools.length > 0, 'the plan mode resolves a tool set');
    for (const tool of tools) {
      assert.equal(agentic.NETWORK_TOOL_RE.test(String(tool.name)), false, `${tool.name} must not be a network tool`);
    }
    assert.throws(() => agentic.planTools(() => [{ name: 'read_file' }, { name: 'web_search' }]), /network tool/);
  });

  it('labels one batch through the injected loop: pinned model, offline opts, temp dir removed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-batch-'));
    const pinned = mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    let seen = null;
    try {
      const res = await agentic.judgeBatch({
        items: ONE_ITEM,
        brain: pinnedBrain(),
        tmpdir: root,
        clock: () => 0,
        runAgentLoop: async (prompt, opts) => {
          seen = { prompt, opts };
          return loopResult([{ item: '1', relevance: 'relevant', usage: 'used', needed: 'yes' }]);
        },
      });
      assert.equal(res.ok, true);
      assert.deepEqual(res.usage, { input: 11, output: 7 }, 'the loop\'s tokens are reported');
      assert.equal(res.turns, 3);
      assert.equal(res.model, 'judge-model-x', 'the pinned model id rides back to the caller');
      assert.equal(res.labels.get('1').relevance, 'relevant');
      // The offline switches the caller must not have to re-derive (see the module header).
      assert.equal(seen.opts.mode, 'plan');
      assert.equal(seen.opts.benchmark, true, 'no whole-worktree snapshots');
      assert.equal(seen.opts.persistTranscript, false, 'no transcript');
      assert.equal(seen.opts.transcript, null);
      assert.equal(seen.opts.codingIntent.readOnly, true);
      assert.equal(seen.opts.journalDispatcher, agentic.NOOP_JOURNAL_DISPATCHER, 'a no-op dispatcher wins');
      assert.equal(seen.opts.headless, true);
      assert.equal(typeof seen.opts.runId, 'string');
      assert.ok(seen.opts.runId.length > 0, 'the run carries its own session id');
      assert.match(seen.prompt, /items\.txt/, 'the prompt points the agent at the wrapped items');
      assert.match(seen.prompt, /exactly 1 line/, 'the prompt names the batch size it must label');
      assert.deepEqual(fs.readdirSync(root), [], 'the temp dir is removed on success');
    } finally {
      pinned.mock.restore();
    }
  });

  it('a loop throw is a failed batch (ok:false) and the temp dir is still removed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-batch-'));
    const pinned = mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    try {
      const res = await agentic.judgeBatch({
        items: ONE_ITEM,
        brain: pinnedBrain(),
        tmpdir: root,
        runAgentLoop: async () => { throw new Error('loop exploded'); },
      });
      assert.equal(res.ok, false);
      assert.match(res.error, /loop exploded/);
      assert.equal(res.labels.size, 0, 'a failed batch labels nothing');
      assert.deepEqual(fs.readdirSync(root), [], 'the temp dir is removed on failure');
    } finally {
      pinned.mock.restore();
    }
  });

  it('a batch with a missing or invalid label fails whole (never a partial write)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-batch-'));
    const pinned = mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    try {
      const missing = await agentic.judgeBatch({
        items: ONE_ITEM, brain: pinnedBrain(), tmpdir: root,
        runAgentLoop: async () => loopResult([{ item: '99', relevance: 'relevant', usage: 'used', needed: 'yes' }]),
      });
      assert.equal(missing.ok, false);
      assert.match(missing.error, /unknown_item:99/);
      const invalid = await agentic.judgeBatch({
        items: ONE_ITEM, brain: pinnedBrain(), tmpdir: root,
        runAgentLoop: async () => loopResult([{ item: '1', relevance: 'not-a-label', usage: 'used', needed: 'yes' }]),
      });
      assert.equal(invalid.ok, false);
      assert.match(invalid.error, /invalid_label:1/);
    } finally {
      pinned.mock.restore();
    }
  });

  it('asks for exactly the validated harness\'s output shape: relevance + needed, never an extra usage field', async () => {
    // Prompt parity: the validated harness's wrapped-mode prompt asks for
    // `{"item","relevance","needed"}` and nothing else; this module's prompt is its byte-for-byte twin.
    // (It once requested an extra `usage` field, the ONE difference between the two prompts, and the
    // production run scored below every harness run.) Pinned here so the field cannot creep back.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-batch-'));
    const pinned = mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    let prompt = null;
    try {
      const res = await agentic.judgeBatch({
        items: ONE_ITEM,
        brain: pinnedBrain(),
        tmpdir: root,
        runAgentLoop: async (p) => { prompt = p; return loopResult([{ item: '1', relevance: 'relevant', needed: 'yes' }]); },
      });
      assert.equal(res.ok, true, 'a relevance+needed-only reply is a complete label');
      assert.equal(prompt.includes('"usage"'), false, 'the harness prompt never asked for a usage field');
      assert.equal(/^\s*usage = /m.test(prompt), false, 'nor defines one');
      const shape = `{"item":"<the item number exactly as in items.txt>","relevance":"${judge.RELEVANCE_LABELS.join('|')}","needed":"yes|no"}`;
      assert.ok(prompt.includes(shape), 'the output shape is the harness\'s own, byte for byte');
      assert.ok(prompt.includes('  needed = did this prompt need ANY remembered context (yes or no), judged only from the text given.'),
        'the one extra output field the harness DOES ask for is kept');
      assert.equal(res.labels.get('1').usage, null, 'usage is not produced on the agentic path');
    } finally {
      pinned.mock.restore();
    }
  });

  it('numbers the batch 1..n and keys the labels by the caller\'s own item keys', async () => {
    // `items.txt` carries the plain item number "1".."n" (the validated
    // harness's numbering); the caller's own key — production's `<session>\0<prompt>\0<index>:<note>` —
    // is kept aside and is what the returned label map is keyed by. A model that echoes the numbers
    // exactly as items.txt writes them therefore labels the batch, whatever the caller's key contains.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-batch-'));
    const pinned = mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const keys = ['s1\u0000p1\u00000:n1', 's1\u0000p1\u00001:n2', 's2\u0000p9\u00000:n3'];
    const items = keys.map((key, i) => ({ item: key, prompt: `p${i}`, note: `n${i}`, reply: 'r', next_prompt: '' }));
    let itemsTxt = null;
    try {
      const res = await agentic.judgeBatch({
        items,
        brain: pinnedBrain(),
        tmpdir: root,
        runAgentLoop: async (prompt, opts) => {
          itemsTxt = fs.readFileSync(path.join(opts.cwd, 'items.txt'), 'utf8');
          return loopResult([
            { item: '1', relevance: 'relevant', needed: 'yes' },
            { item: '2', relevance: 'partial', needed: 'no' },
            { item: '3', relevance: 'irrelevant', needed: 'no' },
          ]);
        },
      });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual([...res.labels.keys()], keys, 'the labels come back under the caller\'s own keys');
      assert.equal(res.labels.get(keys[1]).relevance, 'partial', 'the right label lands on the right key');
      assert.match(itemsTxt, /^ITEM 1 \/ PROMPT$/m, 'the first item is numbered 1');
      assert.match(itemsTxt, /^ITEM 3 \/ PROMPT$/m, 'the last item is numbered n');
      assert.equal(itemsTxt.includes('\u0000'), false, 'the caller\'s NUL-bearing key never reaches items.txt');
    } finally {
      pinned.mock.restore();
    }
  });

  it('writes no control character except newline into items.txt or the prompt', async () => {
    // Same rule, stated as the property the model needs: nothing in either document is a control
    // character, so a model that strips or normalizes them cannot fail to echo an item id.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-batch-'));
    const pinned = mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const keys = ['sess\u0000prompt\u00000:knowledge:abc', 'sess\u0000prompt\u00001:knowledge:def'];
    const items = keys.map((key, i) => ({ item: key, prompt: `p${i}`, note: `n${i}`, reply: 'r', next_prompt: '' }));
    const controlChars = (text) => [...String(text)].filter((ch) => ch.charCodeAt(0) < 0x20 && ch !== '\n').map((ch) => ch.charCodeAt(0));
    let itemsTxt = null;
    let prompt = null;
    try {
      const res = await agentic.judgeBatch({
        items,
        brain: pinnedBrain(),
        tmpdir: root,
        runAgentLoop: async (p, opts) => {
          prompt = p;
          itemsTxt = fs.readFileSync(path.join(opts.cwd, 'items.txt'), 'utf8');
          return loopResult([
            { item: '1', relevance: 'relevant', needed: 'yes' },
            { item: '2', relevance: 'relevant', needed: 'no' },
          ]);
        },
      });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(controlChars(itemsTxt), [], 'items.txt has no byte below 0x20 except newline');
      assert.deepEqual(controlChars(prompt), [], 'the prompt has no byte below 0x20 except newline');
      assert.equal(res.labels.size, keys.length, 'both items are labelled');
    } finally {
      pinned.mock.restore();
    }
  });
});

// ── runAgenticPass: the run-level pass over a stubbed deps seam (no DB, no network, no model) ──

/** The minimal `deps` seam `runAgenticPass` drives; every reader is a pure function. */
function agenticDepsStub(overrides = {}) {
  return {
    readTurn: async () => ({ prompt_text: 'P', reply_text: 'R', next_prompt_text: 'N', context_tail: '' }),
    poolTurnNotes: (rows) => rows.flatMap((row) => (Array.isArray(row.note_ids) ? row.note_ids.map(String) : [])),
    readNotes: (brain, ids) => ({ ok: true, notes: ids.map((id) => ({ id, text: `text-${id}` })) }),
    turnLabelsOf: () => null,
    buildNeedCard: () => 'card',
    askNeed: async () => ({ ok: true, needed: 'yes' }),
    needRubric: 'rubric', needMaxTokens: 8,
    turnKeyOf: (row) => `${row.session_id}\u0000${row.prompt_id}`,
    recordTurnFailure: () => {}, recordParseFailure: () => {}, recordTurnSource: () => {},
    receiptColumns: (row) => ({ ...row }),
    rubricVersion: 4,
    ...overrides,
  };
}

/** One turn row per turn id, each pooling `n` notes. */
function turnRows(count, n = 2) {
  return Array.from({ length: count }, (_, i) => [{
    session_id: 's1', prompt_id: `t${i + 1}`, receipt_id: `r${i + 1}`, arm: 'inject',
    note_ids: Array.from({ length: n }, (_, k) => `n${i + 1}-${k}`), ranks: [], scores: [],
  }]);
}

describe('runAgenticPass: a run-budget-stopped walk counts the notes it deferred', () => {
  const spentSkipped = () => ({ cap: 0, budget: 0, agentic_failed: 0, agentic_circuit: 0, agentic_deferred: 0 });

  it('adds the un-walked turns\' pooled note counts to skipped.agentic_deferred', async () => {
    const turns = turnRows(3, 2);
    const skipped = spentSkipped();
    // The budget is already spent at the walk's FIRST check, so no turn is collected: the walk must still
    // report the three turns' six pooled notes as deferred (before the fix it silently dropped them).
    const res = await agentic.runAgenticPass({
      turns, deps: agenticDepsStub(), brain: {}, ctmClient: {}, askModel: async () => ({}),
      judgeModel: 'judge-model-x', judgedAt: '2026-11-29T00:00:00.000Z', skipped,
      runStartedAt: 0, budgetMs: 100, clock: () => 1000,
      judgeBatch: async () => { throw new Error('no batch may run once the budget is spent'); },
      recordUsage: null,
    });
    assert.equal(skipped.budget, 1, 'the walk reports the budget stop');
    assert.equal(skipped.agentic_deferred, 6, 'all three turns (2 pooled notes each) are counted deferred');
    assert.deepEqual(res.rows, [], 'nothing is labelled');
  });

  it('counts the deferred notes once, whether the walk stopped before or after collecting a turn', async () => {
    const turns = turnRows(3, 2);
    const skipped = spentSkipped();
    let calls = 0;
    // Turn 1 is inside budget; every later clock read is over it, so the walk stops at turn 2 and the batch
    // loop then sees the spent budget too. The six notes are counted ONCE (phase 1 for turns 2–3, phase 2
    // for turn 1) — never doubled.
    const clock = () => { calls += 1; return calls === 1 ? 0 : 1000; };
    const res = await agentic.runAgenticPass({
      turns, deps: agenticDepsStub(), brain: {}, ctmClient: {}, askModel: async () => ({}),
      judgeModel: 'judge-model-x', judgedAt: '2026-11-29T00:00:00.000Z', skipped,
      runStartedAt: 0, budgetMs: 100, clock,
      judgeBatch: async () => { throw new Error('the batch loop is already over budget'); },
      recordUsage: null,
    });
    assert.equal(skipped.budget, 2, 'both the walk and the batch loop report the stop');
    assert.equal(skipped.agentic_deferred, 6, 'the six notes are counted once, not twice');
    assert.deepEqual(res.rows, [], 'nothing is labelled');
  });

  it('pooledItemCount counts a turn\'s pooled notes without a turn read or a note read', () => {
    const deps = agenticDepsStub();
    assert.equal(agentic.pooledItemCount(turnRows(2, 3), deps), 6);
    assert.equal(agentic.pooledItemCount([], deps), 0);
    assert.equal(agentic.pooledItemCount(turnRows(1, 2), {}), 0, 'no seam ⇒ 0, never a throw');
  });
});

describe('runAgenticPass: an inject turn that pools no notes still gets its label row', () => {
  const emptySkipped = () => ({
    cap: 0, budget: 0, agentic_failed: 0, agentic_circuit: 0, agentic_deferred: 0,
    turn_unavailable: 0, notes_unavailable: 0, parse_error: 0,
  });

  it('writes the receipt label row (note_id "") and counts it, with no model batch call', async () => {
    // The need call has already run for this turn; the single path writes the
    // receipt's label row for the same input, so the agentic path must too — otherwise nothing is
    // written, `alreadyJudged` never sees the receipt and the need call repeats on every run forever.
    const turns = [[{
      session_id: 's1', prompt_id: 't1', receipt_id: 'r1', arm: 'inject', note_ids: [], ranks: [], scores: [],
    }]];
    const deps = agenticDepsStub({
      // The real `receiptColumns` (memory-judge.js) stamps `judge: 'model'` — the column `alreadyJudged`
      // keys on — so the stub does too, and this test can assert the row is the idempotence guard.
      receiptColumns: (row) => ({ ...row, judge: 'model' }),
    });
    let needCalls = 0;
    deps.askNeed = async () => { needCalls += 1; return { ok: true, needed: 'no' }; };
    const skipped = emptySkipped();
    let batchCalls = 0;
    const res = await agentic.runAgenticPass({
      turns, deps, brain: {}, ctmClient: {}, askModel: async () => ({}),
      judgeModel: 'judge-model-x', judgedAt: '2026-11-29T00:00:00.000Z', skipped,
      judgeBatch: async () => { batchCalls += 1; return { ok: true, labels: new Map(), usage: { input: 0, output: 0 } }; },
      recordUsage: null,
    });
    assert.equal(needCalls, 1, 'the need call runs once, as today');
    assert.equal(batchCalls, 0, 'a note-less turn needs no model batch call');
    assert.equal(res.rows.length, 1, 'exactly the receipt label row is written');
    assert.equal(res.rows[0].note_id, '', 'the label row is the one `alreadyJudged` keys on');
    assert.equal(res.rows[0].judge, 'model');
    assert.equal(res.rows[0].receipt_id, 'r1');
    assert.equal(res.rows[0].judge_method, 'agentic', 'the row belongs to the agentic verdict');
    assert.equal(res.rows[0].needed, 'no', 'it carries the single-call need answer');
    assert.equal(res.judgedCount, 1);
    assert.equal(res.judgedToday, 1);
    assert.equal(skipped.agentic_failed, 0, 'an empty note set is not a failure');
  });
});

// ── The agentic receipt's `needed` is a real TURN-LEVEL label, not the note-free answer ─────────
// Root cause (lead diagnosis): `buildAgenticTurn` copied the note-free need-card answer into BOTH `needed`
// and `needed_first`. On the single-call path `needed` is the POOLED-card answer (the model sees the notes)
// and `needed_first` is the note-free answer. The agentic prompt already asks the model for a per-item
// `needed` yes|no, so the turn's `needed` is the OR over its own labelled items, falling back to the
// note-free answer only when the turn has no item labels at all (the noteless `labelRowsOnly` path and a
// prior rubric-3 `priorLabels` answer).
describe('the agentic label row carries a turn-level needed, never the note-free answer', () => {
  const emptySkipped = () => ({
    cap: 0, budget: 0, agentic_failed: 0, agentic_circuit: 0, agentic_deferred: 0,
    turn_unavailable: 0, notes_unavailable: 0, parse_error: 0,
  });

  /** A judgeBatch seam labelling every item: `neededFor(index)` -> 'yes'|'no'. */
  function labelBatch(neededFor) {
    return async ({ items }) => ({
      ok: true,
      labels: new Map(items.map((entry, index) => [entry.item, { relevance: 'relevant', usage: 'used', needed: neededFor(index) }])),
      usage: { input: 1, output: 1 }, turns: 1,
    });
  }

  /** One two-note turn: the note-free need call answers `needAnswer`; each item label answers `neededFor`. */
  async function runOneTurn({ needAnswer, neededFor }) {
    const deps = agenticDepsStub();
    deps.askNeed = async () => ({ ok: true, needed: needAnswer });
    return agentic.runAgenticPass({
      turns: turnRows(1, 2), deps, brain: {}, ctmClient: {}, askModel: async () => ({}),
      judgeModel: 'judge-model-x', judgedAt: '2026-11-30T00:00:00.000Z', skipped: emptySkipped(),
      judgeBatch: labelBatch(neededFor), recordUsage: null,
    });
  }

  it('writes needed=yes on the label row when ANY labelled item says yes, and keeps needed_first=no', async () => {
    const res = await runOneTurn({ needAnswer: 'no', neededFor: (index) => (index === 0 ? 'yes' : 'no') });
    const labelRow = res.rows.find((row) => row.note_id === '');
    assert.equal(labelRow.needed, 'yes', 'a turn with one needed item is a needed turn');
    assert.equal(labelRow.needed_first, 'no', 'the note-free answer stays the needed_first value');
    for (const row of res.rows.filter((r) => r.note_id !== '')) {
      assert.equal(row.needed, null, 'note rows keep needed null (readers take it from the note_id "" row)');
    }
  });

  it('writes needed=no when every labelled item says no, even though the note-free answer said yes', async () => {
    const res = await runOneTurn({ needAnswer: 'yes', neededFor: () => 'no' });
    const labelRow = res.rows.find((row) => row.note_id === '');
    assert.equal(labelRow.needed, 'no', 'no label needs anything, so the turn is not needed');
    assert.equal(labelRow.needed_first, 'yes', 'the note-free answer is reported unchanged');
  });

  it('a turn with no pooled notes keeps the note-free need-call answer as needed', async () => {
    const deps = agenticDepsStub();
    deps.askNeed = async () => ({ ok: true, needed: 'yes' });
    const res = await agentic.runAgenticPass({
      turns: [[{ session_id: 's1', prompt_id: 't1', receipt_id: 'r1', arm: 'inject', note_ids: [], ranks: [], scores: [] }]],
      deps, brain: {}, ctmClient: {}, askModel: async () => ({}),
      judgeModel: 'judge-model-x', judgedAt: '2026-11-30T00:00:00.000Z', skipped: emptySkipped(),
      judgeBatch: async () => { throw new Error('a note-less turn runs no batch'); }, recordUsage: null,
    });
    const labelRow = res.rows.find((row) => row.note_id === '');
    assert.equal(labelRow.needed, 'yes', 'with no item labels the fallback is the note-free answer');
    assert.equal(labelRow.needed_first, 'yes');
  });
});

describe('withSuppressedRunSinks: exactly this run\'s two unconditional loop writes are dropped', () => {
  it('drops the run\'s own coding_turn / activity_log rows (even after an await) and restores both sinks', async () => {
    // The two sinks are INJECTED here (the wrapper's own `sinks` argument), so this unit test never
    // loads the brain singleton: what the real loop calls (`require('./brain').recordModelUsage?.(row)`,
    // `activityLog.log(entry)`) is exactly the module object the wrapper patches by default.
    const recorded = [];
    const logged = [];
    const fakeRecord = (row) => { recorded.push(row); return null; };
    const fakeLog = (entry) => { logged.push(entry); return Promise.resolve({ ok: true }); };
    const sinks = { recordModelUsage: fakeRecord, log: fakeLog };
    try {
      const out = await agentic.withSuppressedRunSinks({ sessionId: 'run-A' }, async () => {
        sinks.recordModelUsage({ sessionId: 'run-A', feature: 'coding_turn' });      // dropped
        sinks.recordModelUsage({ sessionId: 'run-B', feature: 'coding_turn' });      // another run: passes
        await Promise.resolve();                                                      // the loop's own awaits
        sinks.recordModelUsage({ sessionId: 'run-A', feature: 'coding_turn' });      // still dropped
        sinks.log({ session_id: 'run-A', type: 'coding_start' });                    // dropped
        sinks.log({ session_id: 'run-B', type: 'coding_start' });                    // another run: passes
        return 'labelled';
      }, sinks);
      assert.equal(out, 'labelled');
      assert.deepEqual(recorded.map((row) => row.sessionId), ['run-B'], 'only this run\'s ledger row is dropped');
      assert.deepEqual(logged.map((entry) => entry.session_id), ['run-B'], 'only this run\'s activity row is dropped');
      assert.equal(sinks.recordModelUsage, fakeRecord, 'the sink is restored to what the run installed');
      assert.equal(sinks.log, fakeLog, 'the sink is restored to what the run installed');
    } finally {
      // The wrapper restores in a `finally`; nothing here may leave a patched module object behind.
      assert.equal(sinks.recordModelUsage, fakeRecord);
      assert.equal(sinks.log, fakeLog);
    }
  });

  it('drops the run\'s own runtime_events row too and restores the sink', async () => {
    // The loop writes a THIRD row with this run's session id, one per model
    // call: `recordUsageRuntimeEvent` → `brain.appendRuntimeEvent` (coding/loop/create-run.js), whose row
    // carries `session_id: sid` where `sid = opts.runId` — this module's own run id. It is a brain row,
    // so it is suppressed here the same run-scoped way as the other two, leaving no trace at all.
    const events = [];
    const fakeEvent = (event) => { events.push(event); return { id: 'evt' }; };
    const sinks = { recordModelUsage: () => null, appendRuntimeEvent: fakeEvent, log: () => Promise.resolve({ ok: true }) };
    try {
      const out = await agentic.withSuppressedRunSinks({ sessionId: 'run-A' }, async () => {
        sinks.appendRuntimeEvent({ event_type: 'model_call_usage_recorded', session_id: 'run-A', source: 'memda.coding' });
        sinks.appendRuntimeEvent({ event_type: 'model_call_usage_recorded', session_id: 'run-B', source: 'memda.coding' });
        return 'labelled';
      }, sinks);
      assert.equal(out, 'labelled');
      assert.deepEqual(events.map((event) => event.session_id), ['run-B'], 'only this run\'s runtime event is dropped');
      assert.equal(sinks.appendRuntimeEvent, fakeEvent, 'the sink is restored to what the run installed');
      assert.deepEqual(sinks.appendRuntimeEvent({ session_id: 'run-A' }), { id: 'evt' }, 'and it really is the fake again');
      assert.equal(events.length, 2, 'the restored sink records normally');
    } finally {
      assert.equal(sinks.appendRuntimeEvent, fakeEvent);
    }
  });

  it('re-declares the judge\'s own constants identically, so a rubric bump cannot drift', () => {
    // `memory-judge-agentic.js` cannot require `memory-judge.js` (require cycle), so the three
    // judge-owned constants are re-declared there. This pins them (and the two shared-leaf values).
    const rubric = require('../memory/memory-relevance-rubric');
    assert.equal(agentic.RUBRIC_VERSION, judge.RUBRIC_VERSION);
    assert.deepEqual(agentic.BOUNDS, judge.BOUNDS);
    assert.deepEqual(agentic.USAGE_LABELS, judge.USAGE_LABELS);
    assert.equal(judge.RELEVANCE_LABELS, rubric.RELEVANCE_LABELS, 'the label vocabulary is the shared leaf');
    assert.equal(judge.RELEVANCE_DEFINITIONS, rubric.RELEVANCE_DEFINITIONS);
  });
});

describe('packTurnBatches / evenChunks: batches keep a turn whole, oldest-first', () => {
  it('never splits a turn across batches and respects the size cap', () => {
    const turn = (id, n) => ({ id, items: Array.from({ length: n }, (_, i) => ({ item: `${id}-${i}` })) });
    const batches = agentic.packTurnBatches([turn('t1', 4), turn('t2', 4), turn('t3', 4)], 11);
    assert.deepEqual(batches.map((b) => b.length), [8, 4], 'the third turn starts a new batch rather than split');
    for (const batch of batches) {
      const turns = new Set(batch.map((entry) => entry.turn.id));
      assert.equal(batch.length, [...turns].reduce((n, id) => n + (id ? 4 : 0), 0), 'each batch holds whole turns only');
    }
    assert.deepEqual(agentic.evenChunks([1, 2, 3, 4, 5], 2).map((c) => c.length), [2, 2, 1]);
  });
});

// ── The RATE readers split by judge_method, never pooling agentic with single ────────────────
// `readModelJudgments` (the brain read the go/no-go report and its siblings share) and
// `precisionByJudgeMethod` (the one split) over a stubbed handle: no database, no cloneDb.

const coverage = require('../memory/memory-gonogo-coverage');
const gonogo = require('../bin/memory-retrieval-gonogo');
const reportEffectiveness = require('../lib/memory-report-effectiveness');

const INJECTED_AT = Date.parse('2026-11-26T00:00:00Z');

/** A `getDb` seam whose PRAGMA answers the column probe and whose SELECT answers `rows`. */
function stubDb({ hasJudgeMethod = true, rows = [] } = {}) {
  return () => ({
    prepare: (sql) => ({
      all: () => (String(sql).includes('PRAGMA')
        ? (hasJudgeMethod ? [{ name: 'receipt_id' }, { name: 'judge_method' }] : [{ name: 'receipt_id' }])
        : rows),
    }),
  });
}

function verdictRow(receiptId, noteId, { method = 'single', relevance = 'relevant', usage = 'used', arm = 'inject' } = {}) {
  return {
    receipt_id: receiptId, note_id: noteId, relevance, usage, needed: null, arm,
    judge_model: 'judge-model-x', rubric_version: 4, injected_at_ms: INJECTED_AT, judge_method: method,
  };
}

function labelFor(receiptId, noteId, opts) {
  const row = verdictRow(receiptId, noteId, opts);
  return {
    receipt_id: row.receipt_id, note_id: row.note_id, relevance: row.relevance, usage: row.usage,
    judge_model: row.judge_model, rubric_version: row.rubric_version, arm: row.arm,
    pool_source: 'ledger', judge_method: row.judge_method, injected_at_ms: row.injected_at_ms,
  };
}

function familyOf(labels) {
  return {
    byKey: new Map(labels.map((label) => [`${label.receipt_id}\u0000${label.note_id}`, label])),
    neededByReceipt: new Map(), neededFirstByReceipt: new Map(),
    labelRubricByReceipt: new Map(), inContextByKey: new Map(), hasJudgeMethod: true,
  };
}

describe('readers: readModelJudgments tags and filters by judging method', () => {
  it('normalizes a pre-122 NULL method to single and tags every label', () => {
    const read = coverage.readModelJudgments(stubDb({
      rows: [
        { receipt_id: 'r1', note_id: 'n1', relevance: 'relevant', usage: 'used', arm: 'inject', judge_model: 'm', rubric_version: 4, injected_at_ms: INJECTED_AT, judge_method: null },
        { receipt_id: 'r2', note_id: 'n2', relevance: 'partial', usage: 'used', arm: 'inject', judge_model: 'm', rubric_version: 4, injected_at_ms: INJECTED_AT, judge_method: 'agentic' },
      ],
    }));
    assert.equal(read.hasJudgeMethod, true);
    assert.equal(read.byKey.get('r1\u0000n1').judge_method, 'single', 'a legacy NULL reads as single');
    assert.equal(read.byKey.get('r2\u0000n2').judge_method, 'agentic');
  });

  it('a `judgeMethod` filter restricts the WHERE clause (single also matches legacy NULL rows)', () => {
    const seen = [];
    const db = () => ({
      prepare: (sql) => {
        seen.push(String(sql));
        return { all: () => (String(sql).includes('PRAGMA') ? [{ name: 'judge_method' }] : []) };
      },
    });
    coverage.readModelJudgments(db, { judgeMethod: 'agentic' });
    assert.match(seen.find((sql) => sql.startsWith('SELECT')), /judge_method = 'agentic'/);
    seen.length = 0;
    coverage.readModelJudgments(db, { judgeMethod: 'single' });
    assert.match(seen.find((sql) => sql.startsWith('SELECT')), /judge_method = 'single' OR judge_method IS NULL/);
  });
});

describe('readers: precisionByJudgeMethod splits a family into agentic and single tables', () => {
  const byBucket = (labels) => {
    const out = { planned: { pairs: 0, judged: 0, relevant: 0, irrelevant: 0 }, shadow: { pairs: 0, judged: 0, relevant: 0, irrelevant: 0 }, lexical: { pairs: 0, judged: 0, relevant: 0, irrelevant: 0 }, declined: { pairs: 0, judged: 0, relevant: 0, irrelevant: 0 }, other: { pairs: 0, judged: 0, relevant: 0, irrelevant: 0 } };
    for (const label of labels.values()) {
      const dist = out[label.arm === 'shadow' ? 'shadow' : 'planned'];
      dist.pairs += 1;
      dist.judged += 1;
      if (label.relevance === 'relevant') dist.relevant += 1;
      if (label.relevance === 'irrelevant') dist.irrelevant += 1;
    }
    return out;
  };

  it('returns one table per method, so an agentic verdict is never counted with a single one', () => {
    const family = familyOf([
      labelFor('a1', 'n1', { method: 'agentic', relevance: 'relevant' }),
      labelFor('a2', 'n2', { method: 'agentic', relevance: 'irrelevant' }),
      labelFor('s1', 'n3', { method: 'single', relevance: 'relevant' }),
    ]);
    const split = coverage.precisionByJudgeMethod(family, byBucket);
    assert.equal(split.agentic.planned.judged, 2, 'both agentic verdicts, and only those');
    assert.equal(split.agentic.planned.relevant, 1);
    assert.equal(split.agentic.planned.irrelevant, 1);
    assert.equal(split.single.planned.judged, 1, 'the single verdict stays in its own table');
    assert.equal(split.single.planned.relevant, 1);
  });

  it('is null for a family with no byKey map (a caller prints "unavailable", never a pooled table)', () => {
    assert.equal(coverage.precisionByJudgeMethod(null, byBucket), null);
    assert.equal(coverage.precisionByJudgeMethod({}, byBucket), null);
  });
});

describe('readers: the go/no-go report carries the per-method precision and the CLI flag', () => {
  it('analyze puts by_judge_method beside the pooled same-family table', () => {
    const report = gonogo.analyze({
      ledgerRows: [
        { receipt_id: 'r-agentic', session_id: 's', prompt_id: 'p1', client: 'claude', arm: 'inject', plan_outcome: 'planned', at_ms: INJECTED_AT, elapsed_ms: 5 },
        { receipt_id: 'r-single', session_id: 's', prompt_id: 'p2', client: 'claude', arm: 'inject', plan_outcome: 'planned', at_ms: INJECTED_AT, elapsed_ms: 6 },
      ],
      sameFamily: familyOf([
        labelFor('r-agentic', 'n1', { method: 'agentic', relevance: 'relevant' }),
        labelFor('r-single', 'n2', { method: 'single', relevance: 'irrelevant' }),
      ]),
      cross: null, now: INJECTED_AT, windowDays: 7, sinceMs: null, judgeFreshness: null, rubricCurrent: true, rubric: 4,
    });
    const same = report.judges['same-family'];
    assert.equal(same.by_outcome.planned.judged, 2, 'the pooled table is unchanged');
    const byMethod = same.by_judge_method;
    assert.equal(byMethod.agentic.planned.judged, 1, 'the agentic method is read on its own');
    assert.equal(byMethod.agentic.planned.precision_relevant, 100);
    assert.equal(byMethod.single.planned.judged, 1);
    assert.equal(byMethod.single.planned.precision_relevant, 0);
    assert.equal(byMethod.single.planned.irrelevant, 1);
  });

  it('parseArgs reads --judge-method and defaults to null (= split, never a silent single-only read)', () => {
    assert.equal(gonogo.parseArgs([]).judgeMethod, null);
    assert.equal(gonogo.parseArgs(['--judge-method', 'agentic']).judgeMethod, 'agentic');
    assert.equal(gonogo.parseArgs(['--judge-method', 'single']).judgeMethod, 'single');
  });
});

describe('readers: the effectiveness report carries the per-method breakdown', () => {
  it('effectivenessSection adds by_judge_method rows and keeps the pooled metrics', () => {
    const db = {
      prepare: (sql) => ({
        all: () => {
          const text = String(sql);
          if (text.includes('PRAGMA')) return [{ name: 'receipt_id' }, { name: 'judge_method' }];
          if (text.includes('SELECT receipt_id, needed, job_kind')) return [{ receipt_id: 'r1', needed: 'yes', job_kind: 'recall' }];
          if (text.includes('SELECT DISTINCT judge_model')) return [{ judge_model: 'judge-model-x', rubric_version: 4 }];
          if (text.includes('JOIN')) return [];
          if (text.includes('note_id != ')) {
            return [
              { receipt_id: 'r1', note_id: 'n1', relevance: 'relevant', usage: 'used', rank: 1, job_kind: 'recall', judge_method: 'agentic' },
              { receipt_id: 'r2', note_id: 'n2', relevance: 'irrelevant', usage: 'ignored', rank: 1, job_kind: 'recall', judge_method: 'single' },
            ];
          }
          return [];
        },
        get: () => ({ name: 'memory_judgments' }),
      }),
    };
    const section = reportEffectiveness.effectivenessSection(db, '2026-11-01');
    assert.equal(section.shown_notes, 2, 'the pooled count is unchanged');
    const byMethod = new Map(section.by_judge_method.map((row) => [row.judge_method, row]));
    assert.equal(byMethod.get('agentic').shown_notes, 1);
    assert.equal(byMethod.get('agentic').precision_at_shown, 1);
    assert.equal(byMethod.get('single').shown_notes, 1);
    assert.equal(byMethod.get('single').precision_at_shown, 0);
  });
});

// ── a MIXED-arm turn group is SPLIT so the agentic judge sees live traffic ──────────
// `runMemoryJudge` partitions a group by arm: the delivered (inject-arm) receipts ride the agentic pass
// and the `<receipt>#shadow` sibling keeps today's single-call path. Everything here is in-memory
// fakes — a `getKnowledge` map, a fake CTM client, a fake model seam and a stubbed `judgeBatch` — so
// there is NO database, NO network and NO temp dir (the loop seam is never reached).

const MIX_SESSION = 'sess-mix-arm';
const MIX_PROMPT = 'prompt-mix-arm';
const MIX_NOW = Date.parse('2026-11-26T00:00:00Z');
const MIX_OLD = MIX_NOW - 2 * 60 * 60 * 1000; // 2 h old: past MIN_AGE_MS
const INJ_NOTE = 'knowledge:mix-arm-inject';
const SHADOW_NOTE = 'knowledge:mix-arm-shadow';

/** An in-memory fake brain: a `getKnowledge(id)` map plus a read-only `getDb` answering "nothing judged,
 *  no prior label" for every SELECT (so every receipt is fresh and unjudged). */
function mixBrain(notes) {
  const provider = { id: 'prov-pin', type: 'openai', api_key: 'invented', base_url: 'http://127.0.0.1:1/v1' };
  return {
    getKnowledge: (id) => notes.get(String(id)) || null,
    getDb: () => ({ prepare: () => ({ get: () => undefined, all: () => [] }) }),
    getModelProviderWithKey: () => provider,
    getModelProvider: () => provider,
  };
}

function mixNote(id, text) {
  return { id, subject: text, predicate: 'is', object: 'recorded', metadata_json: JSON.stringify({}) };
}

/** One ledger row, the `listInjections` shape, pinned to the mixed turn. */
function mixLedgerRow(receiptId, { noteIds = [], arm = 'inject' } = {}) {
  return {
    receipt_id: receiptId, session_id: MIX_SESSION, prompt_id: MIX_PROMPT, client: 'claude',
    arm, outcome: arm === 'shadow' ? 'selected' : 'delivered', job_kind: 'recall',
    note_ids: noteIds, ranks: noteIds.map((_, index) => index + 1), scores: noteIds.map(() => 0.5), at_ms: MIX_OLD,
  };
}

/** A CTM client: one page of ledger rows, and one turn body for every receipt. */
function mixCtmClient(rows) {
  return {
    listInjections: async () => ({ rows, next_cursor: null }),
    getInjectionTurn: async () => ({
      receipt_id: 'rcpt-mix', prompt_text: 'What time is the deploy window?',
      reply_text: 'The deploy window is Tuesday 09:00 UTC.', next_prompt_text: '',
    }),
  };
}

/** A judge-batch seam: label every item the pass built — no loop, no network, no temp dir. */
function mixJudgeBatch(itemsSeen) {
  return async ({ items }) => {
    itemsSeen.push(items.map((entry) => entry.item));
    const labels = new Map(items.map((entry) => [entry.item, { relevance: 'relevant', usage: 'used', needed: 'yes' }]));
    return {
      ok: true, labels, usage: { input: 5, output: 4 }, turns: 2, latencyMs: 1,
      model: 'judge-model-x', providerId: 'prov-pin', providerType: 'openai',
    };
  };
}

/** The single-call model seam: record every call, answer the need rubric, and label the ids the card
 *  shows. The caller inspects `calls` to see exactly which notes the single-call model was asked about. */
function mixComplete(calls) {
  return async ({ system, messages }) => {
    const content = messages.map((message) => String(message.content)).join('\n');
    calls.push({ system: String(system), content });
    if (String(system).includes('EARLIER sessions')) return '{"needed":"yes"}';
    const ids = [...content.matchAll(/- id=(\S+)/g)].map((match) => match[1]);
    return JSON.stringify({ needed: 'yes', notes: ids.map((id) => ({ id, relevance: 'relevant', usage: 'used' })) });
  };
}

/** The single-call seam's POOLED turn cards only (the ones that carry a NOTES section). */
function pooledCards(calls) {
  return calls.filter((call) => call.content.includes('NOTES:'));
}

describe('a mixed-arm turn is split so the delivered receipt reaches the agentic judge', () => {
  it('sends the inject receipt to the agentic pass and keeps its #shadow sibling single-call', async (t) => {
    const notes = new Map([
      [INJ_NOTE, mixNote(INJ_NOTE, 'deploy window is Tuesday 09:00 UTC')],
      [SHADOW_NOTE, mixNote(SHADOW_NOTE, 'holdout note text')],
    ]);
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const completeCalls = [];
    const itemsSeen = [];
    const payloads = [];
    try {
      const res = await judge.runMemoryJudge({
        brain: mixBrain(notes),
        ctm: mixCtmClient([
          mixLedgerRow('rcpt-mix-inject', { noteIds: [INJ_NOTE] }),
          mixLedgerRow('rcpt-mix-inject#shadow', { noteIds: [SHADOW_NOTE], arm: 'shadow' }),
        ]),
        complete: mixComplete(completeCalls),
        write: async (payload) => { payloads.push(payload); },
        now: MIX_NOW,
        agentic: { judgeBatch: mixJudgeBatch(itemsSeen) }, // no `enabled`: defaults ON
      });
      assert.equal(res.eligible, 2, 'both receipts of the turn are eligible');
      assert.equal(res.judged, 2, 'both receipts are judged: one agentic, one single-call');
      assert.equal(payloads.length, 1);
      const rows = payloads[0].rows;
      const byReceipt = (id) => rows.filter((row) => row.receipt_id === id);
      assert.equal(byReceipt('rcpt-mix-inject').length, 2, 'the inject receipt: its label row plus its note row');
      assert.equal(byReceipt('rcpt-mix-inject').every((row) => row.judge_method === 'agentic'), true);
      assert.equal(byReceipt('rcpt-mix-inject#shadow').length, 2, 'the shadow receipt: its label row plus its note row');
      assert.equal(byReceipt('rcpt-mix-inject#shadow').every((row) => row.judge_method === 'single'), true);
      // The agentic pass was handed only the DELIVERED receipt (one pooled item: the inject note).
      assert.equal(itemsSeen.length, 1, 'exactly one agentic batch ran');
      assert.equal(itemsSeen[0].length, 1, 'one item: the delivered note, never the shadow note');
      // The single-call model was shown only the shadow receipt's note — never the delivered note.
      const cards = pooledCards(completeCalls);
      assert.equal(cards.length, 1, 'exactly one single-call pooled card (the shadow turn)');
      assert.ok(cards[0].content.includes(`id=${SHADOW_NOTE}`), 'the shadow note is on the single-call card');
      assert.equal(cards[0].content.includes(`id=${INJ_NOTE}`), false, 'the delivered note never reaches the single-call model');
    } finally {
      pin.mock.restore();
    }
  });

  it('with agentic disabled both receipts go single-call, exactly as before', async (t) => {
    const notes = new Map([
      [INJ_NOTE, mixNote(INJ_NOTE, 'deploy window is Tuesday 09:00 UTC')],
      [SHADOW_NOTE, mixNote(SHADOW_NOTE, 'holdout note text')],
    ]);
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const completeCalls = [];
    const payloads = [];
    try {
      const res = await judge.runMemoryJudge({
        brain: mixBrain(notes),
        ctm: mixCtmClient([
          mixLedgerRow('rcpt-mix-inject', { noteIds: [INJ_NOTE] }),
          mixLedgerRow('rcpt-mix-inject#shadow', { noteIds: [SHADOW_NOTE], arm: 'shadow' }),
        ]),
        complete: mixComplete(completeCalls),
        write: async (payload) => { payloads.push(payload); },
        now: MIX_NOW,
        agentic: { enabled: false },
      });
      assert.equal(res.eligible, 2);
      assert.equal(res.judged, 2, 'both receipts judged on the single-call path');
      const rows = payloads[0].rows;
      assert.equal(rows.every((row) => row.judge_method === 'single'), true, 'every row is a single-call verdict');
      assert.equal(new Set(rows.map((row) => row.receipt_id)).size, 2, 'both receipts are written');
      // One pooled turn card, showing BOTH receipts' notes (the whole group went single-call).
      const cards = pooledCards(completeCalls);
      assert.equal(cards.length, 1, 'one pooled card for the whole group');
      assert.ok(cards[0].content.includes(`id=${INJ_NOTE}`), 'the delivered note is on the single-call card');
      assert.ok(cards[0].content.includes(`id=${SHADOW_NOTE}`), 'the shadow note is on the same card');
    } finally {
      pin.mock.restore();
    }
  });
});

// The judge reads a turn over CTM's HTTP API FIRST; only when that refuses for a cooldown reason
// (`api_cooldown` / `api_request_failed`) does it fall back to a LOCAL read-only turn reader. Every
// fixture here is invented — no db, no network, no temp dir (the reader is an injected seam).
describe('the judge falls back to a local read-only turn reader when the CTM API is in cooldown', () => {
  const LOCAL_NOTE = 'knowledge:local-turn';
  const LOCAL_RECEIPT = 'rcpt-local';
  // The turn the local reader holds — the same text the HTTP route would answer with.
  const LOCAL_TURN = { prompt_text: 'What time is the deploy window?', reply_text: 'Tuesday 09:00 UTC', next_prompt_text: '' };

  /** A CTM client whose listInjections answers one row and whose HTTP turn read refuses with `reason`. */
  const refusingCtm = (reason) => ({
    listInjections: async () => ({ rows: [mixLedgerRow(LOCAL_RECEIPT, { noteIds: [LOCAL_NOTE] })], next_cursor: null }),
    getInjectionTurn: async () => ({ error: reason }),
  });

  /** A local-reader seam: records every call and answers with `answer` (a turn body or an `{error}`). */
  function localReaderSpy(answer) {
    const calls = [];
    return {
      calls,
      async getInjectionTurn(args) { calls.push(args); return answer; },
      close() { calls.closed = true; },
    };
  }

  const localBrain = () => mixBrain(new Map([[LOCAL_NOTE, mixNote(LOCAL_NOTE, 'deploy window is Tuesday 09:00 UTC')]]));

  it('cooldown refusal + local reader holding the turn → the turn is judged, turn_source.local === 1', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const payloads = [];
    const reader = localReaderSpy(LOCAL_TURN);
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: refusingCtm('api_cooldown'),
        complete: mixComplete([]),
        write: async (payload) => { payloads.push(payload); },
        now: MIX_NOW, agentic: { enabled: false }, localReader: reader,
      });
      assert.equal(reader.calls.length, 1, 'the local reader was asked exactly once for the turn');
      assert.equal(reader.calls[0].receiptId, LOCAL_RECEIPT, 'asked for the ledger receipt');
      assert.equal(res.judged, 1, 'the turn is judged from the local read (the API refusal did not win)');
      assert.equal(res.skipped.turn_unavailable, 0, 'the turn is NOT counted unavailable');
      assert.deepEqual(res.skipped.turn_source, { api: 0, local: 1, unavailable: 0 });
      assert.equal(payloads.length, 1, 'the verdict rows are written');
      assert.ok(payloads[0].rows.some((row) => row.note_id === LOCAL_NOTE), 'the local turn\'s note is judged');
      assert.equal(payloads[0].rows.every((row) => row.receipt_id === LOCAL_RECEIPT), true, 'rows carry the ledger receipt');
    } finally { pin.mock.restore(); }
  });

  it('cooldown refusal + local reader cannot find it → turn_unavailable, keeps the API reason, no retry', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const payloads = [];
    const reader = localReaderSpy({ error: 'injection_not_found' });
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: refusingCtm('api_cooldown'),
        complete: mixComplete([]),
        write: async (payload) => { payloads.push(payload); },
        now: MIX_NOW, agentic: { enabled: false }, localReader: reader,
      });
      assert.equal(reader.calls.length, 1, 'the local reader was asked exactly once — never retried in-run');
      assert.equal(res.judged, 0, 'nothing is judged');
      assert.equal(res.skipped.turn_unavailable, 1);
      assert.equal(res.skipped.turn_reasons.api_cooldown, 1, 'the ORIGINAL API reason is kept, not the local one');
      assert.deepEqual(res.skipped.turn_source, { api: 0, local: 0, unavailable: 1 });
      assert.equal(payloads.length, 0, 'no rows are written');
    } finally { pin.mock.restore(); }
  });

  it('the API answers → the local reader is never called, turn_source.api === 1', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const reader = localReaderSpy({ error: 'local_must_not_be_reached' });
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: mixCtmClient([mixLedgerRow(LOCAL_RECEIPT, { noteIds: [LOCAL_NOTE] })]), // the HTTP read succeeds
        complete: mixComplete([]),
        write: async () => {},
        now: MIX_NOW, agentic: { enabled: false }, localReader: reader,
      });
      assert.equal(reader.calls.length, 0, 'API-first: the local reader is never touched');
      assert.equal(res.judged, 1);
      assert.deepEqual(res.skipped.turn_source, { api: 1, local: 0, unavailable: 0 });
    } finally { pin.mock.restore(); }
  });

  it('a NON-cooldown refusal (turn_not_found) does NOT fall back to the local reader', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const reader = localReaderSpy(LOCAL_TURN);
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: refusingCtm('turn_not_found'),
        complete: mixComplete([]),
        write: async () => {},
        now: MIX_NOW, agentic: { enabled: false }, localReader: reader,
      });
      assert.equal(reader.calls.length, 0, 'only api_cooldown / api_request_failed trigger the local read');
      assert.equal(res.skipped.turn_unavailable, 1);
      assert.equal(res.skipped.turn_reasons.turn_not_found, 1);
      assert.deepEqual(res.skipped.turn_source, { api: 0, local: 0, unavailable: 1 });
    } finally { pin.mock.restore(); }
  });

  // Production does NOT hold a reader require — it passes a FACTORY (`createLocalReader`),
  // which the judge wraps lazily. These pin the factory side of the seam the 4 cases above pin on the value side.
  it('the caller\'s factory builds the local reader lazily — only a cooldown turn reaches it', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const built = localReaderSpy(LOCAL_TURN);
    const factoryArgs = [];
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: refusingCtm('api_cooldown'),
        complete: mixComplete([]),
        write: async () => {},
        now: MIX_NOW, agentic: { enabled: false },
        createLocalReader: (opts) => { factoryArgs.push(opts); return built; },
      });
      assert.deepEqual(factoryArgs, [{ ledgerPath: null }], 'the factory is called ONCE, on the first fallback');
      assert.equal(built.calls.length, 1, 'the built reader was asked for the turn');
      assert.equal(built.calls.closed, true, 'the built reader is closed when the run ends');
      assert.equal(res.judged, 1, 'the turn is judged from the factory-built reader');
      assert.deepEqual(res.skipped.turn_source, { api: 0, local: 1, unavailable: 0 });
    } finally { pin.mock.restore(); }
  });

  it('an all-API run with a factory never builds the reader (laziness)', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    const factoryArgs = [];
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: mixCtmClient([mixLedgerRow(LOCAL_RECEIPT, { noteIds: [LOCAL_NOTE] })]), // the HTTP read succeeds
        complete: mixComplete([]),
        write: async () => {},
        now: MIX_NOW, agentic: { enabled: false },
        createLocalReader: (opts) => { factoryArgs.push(opts); return localReaderSpy(LOCAL_TURN); },
      });
      assert.equal(factoryArgs.length, 0, 'no reader is built and no ledger opened for an all-API run');
      assert.deepEqual(res.skipped.turn_source, { api: 1, local: 0, unavailable: 0 });
    } finally { pin.mock.restore(); }
  });

  it('a cooldown refusal with NEITHER a factory nor a reader → turn_unavailable under the ORIGINAL api reason', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: refusingCtm('api_cooldown'),
        complete: mixComplete([]),
        write: async () => {},
        now: MIX_NOW, agentic: { enabled: false },
      });
      assert.equal(res.judged, 0, 'nothing is judged');
      assert.equal(res.skipped.turn_unavailable, 1);
      assert.equal(res.skipped.turn_reasons.api_cooldown, 1, 'the ORIGINAL API reason is kept');
      assert.deepEqual(res.skipped.turn_source, { api: 0, local: 0, unavailable: 1 });
    } finally { pin.mock.restore(); }
  });

  it('the factory-built reader THROWS → turn_unavailable under the ORIGINAL api reason, never retried', async (t) => {
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-pin', source: 'role' }));
    let built = 0;
    try {
      const res = await judge.runMemoryJudge({
        brain: localBrain(),
        ctm: refusingCtm('api_request_failed'),
        complete: mixComplete([]),
        write: async () => {},
        now: MIX_NOW, agentic: { enabled: false },
        createLocalReader: () => { built += 1; return { getInjectionTurn: async () => { throw new Error('ledger exploded'); }, close() {} }; },
      });
      assert.equal(built, 1, 'the factory is called exactly once — a local throw is never retried in-run');
      assert.equal(res.judged, 0, 'nothing is judged');
      assert.equal(res.skipped.turn_unavailable, 1);
      assert.equal(res.skipped.turn_reasons.api_request_failed, 1, 'the ORIGINAL API reason is kept, not the local throw');
      assert.deepEqual(res.skipped.turn_source, { api: 0, local: 0, unavailable: 1 });
    } finally { pin.mock.restore(); }
  });
});

// ── the turn-gone set: a `turn_not_found` read is DEFINITIVE, so a later run skips the receipt ───────
// (memory/judge-turn-gone.js). A receipt is marked gone only after TWO separate runs each answered
// `turn_not_found`; a transient refusal keeps being retried exactly as before. In-memory fixtures only:
// the checkpoint is a plain object round-tripped through a stubbed brain-write seam — no db, no network.

const turnGone = require('../memory/judge-turn-gone');
const brainWriteModule = require('../loops/brain-write');

const GONE_NOW = Date.parse('2026-12-03T12:00:00Z');
const GONE_OLD = GONE_NOW - 2 * 60 * 60 * 1000; // 2 h old: past MIN_AGE_MS (30 min)
const GONE_STEP = 60 * 60 * 1000;

/** A fake brain whose checkpoint round-trips through the stubbed brain-write seam (`store.metadata`). */
function goneBrain(store) {
  return {
    getKnowledge: () => null,
    getDb: () => ({ prepare: () => ({ get: () => undefined, all: () => [] }) }),
    getCheckpoint: () => (store.metadata ? { metadata: store.metadata } : null),
    getModelProviderWithKey: () => null, getModelProvider: () => null,
  };
}

/** One ledger row for `receiptId` on its own turn, 2 h old (past MIN_AGE_MS). */
function goneRow(receiptId) {
  return {
    receipt_id: receiptId, session_id: 'sess-gone', prompt_id: `prompt-${receiptId}`, client: 'claude',
    arm: 'inject', outcome: 'delivered', job_kind: 'recall', note_ids: [], ranks: [], scores: [], at_ms: GONE_OLD,
  };
}

/** A CTM stub: one page of rows, an `answerFor` seam, and a log of every turn read by receipt id. */
function goneCtm(rows, answerFor) {
  const calls = [];
  return {
    calls,
    listInjections: async () => ({ rows, next_cursor: null }),
    getInjectionTurn: async ({ receiptId }) => { calls.push(receiptId); return answerFor(receiptId, calls.length); },
  };
}

/** Run `runMemoryJudge` `n` times over `store`, advancing the clock past MIN_AGE each run. Returns the
 *  run results; the checkpoint seam is stubbed so `store.metadata` holds what was saved. */
async function runGoneN(t, store, ctm, n, extra = {}) {
  const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-gone', source: 'role' }));
  const origBrainWrite = brainWriteModule.brainWrite;
  brainWriteModule.brainWrite = async (method, name, payload) => { if (method === 'upsertCheckpoint') store.metadata = payload.metadata; };
  const runs = [];
  try {
    for (let i = 0; i < n; i += 1) {
      runs.push(await judge.runMemoryJudge({
        brain: goneBrain(store), ctm, complete: mixComplete([]), write: async () => {},
        now: GONE_NOW + i * GONE_STEP, agentic: { enabled: false }, ...extra,
      }));
    }
  } finally { brainWriteModule.brainWrite = origBrainWrite; pin.mock.restore(); }
  return runs;
}

describe('the turn-gone set: a definitive turn_not_found is skipped after two runs (judge-turn-gone.js)', () => {
  it('Test A: R is read at most twice; the third run reports turn_gone 1 and turn_unavailable 0', async (t) => {
    const store = {};
    const ctm = goneCtm([goneRow('r-gone')], () => ({ error: 'turn_not_found' }));
    const [run1, run2, run3] = await runGoneN(t, store, ctm, 3);
    assert.equal(ctm.calls.length, 2, 'the turn API is called for r-gone at most twice in total');
    assert.equal(run1.skipped.turn_gone, 0, 'one miss is not enough');
    assert.equal(run2.skipped.turn_gone, 0, 'two misses are needed, so run 2 still reads');
    assert.equal(run3.skipped.turn_gone, 1, 'the third run skips r-gone as gone');
    assert.equal(run3.skipped.turn_unavailable, 0, 'a gone receipt is never counted unavailable');
    assert.equal(run3.skipped.turn_source.unavailable, 0, 'and never counted in turn_source');
    assert.equal(run3.judged, 0, 'nothing is written for a gone receipt');
    assert.equal(turnGone.isGone(JSON.parse(store.metadata).gone, 'r-gone'), true, 'the miss is persisted');
  });

  it('Test B: a transient refusal (api_cooldown) is retried every run and never marked gone', async (t) => {
    const store = {};
    const ctm = goneCtm([goneRow('r-cool')], () => ({ error: 'api_cooldown' }));
    const runs = await runGoneN(t, store, ctm, 3);
    assert.equal(ctm.calls.length, 3, 'r-cool is read on every run');
    assert.equal(runs[2].skipped.turn_gone, 0, 'a transient refusal is never gone');
    assert.equal(runs[2].skipped.turn_unavailable, 1, 'it stays turn_unavailable');
    assert.equal(runs[2].skipped.turn_reasons.api_cooldown, 1, 'the reason class is preserved');
    assert.deepEqual(JSON.parse(store.metadata).gone, {}, 'nothing is recorded');
  });

  it('Test C: a gone entry older than LOOKBACK_MS is pruned from the saved checkpoint', async (t) => {
    const stale = GONE_NOW - judge.LOOKBACK_MS - GONE_STEP;
    const store = { metadata: JSON.stringify({ cursor: null, day: '2026-12-03', judged_today: 0, skipped: {}, gone: { 'r-stale': { first: stale, misses: 2, last: stale } } }) };
    await runGoneN(t, store, goneCtm([], () => ({ error: 'turn_not_found' })), 1);
    assert.equal('r-stale' in JSON.parse(store.metadata).gone, false, 'the out-of-window entry is pruned');
  });

  it('Test D: a receipt that misses once then is found is judged normally and not marked gone', async (t) => {
    const store = {};
    let found = false;
    const ctm = goneCtm([goneRow('r-later')], () => (found ? { prompt_text: 'P', reply_text: 'R', next_prompt_text: '' } : { error: 'turn_not_found' }));
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-gone', source: 'role' }));
    const origBrainWrite = brainWriteModule.brainWrite;
    brainWriteModule.brainWrite = async (method, name, payload) => { if (method === 'upsertCheckpoint') store.metadata = payload.metadata; };
    try {
      const opts = (now) => ({ brain: goneBrain(store), ctm, complete: mixComplete([]), write: async () => {}, now, agentic: { enabled: false } });
      const run1 = await judge.runMemoryJudge(opts(GONE_NOW));
      found = true;
      const run2 = await judge.runMemoryJudge(opts(GONE_NOW + GONE_STEP));
      assert.equal(run1.skipped.turn_unavailable, 1, 'run 1 misses');
      assert.equal(run2.skipped.turn_gone, 0, 'run 2 reads the turn, it is not gone');
      assert.equal(run2.judged, 1, 'run 2 judges the found turn');
      assert.equal(ctm.calls.length, 2, 'the turn was read on both runs');
      assert.equal(turnGone.isGone(JSON.parse(store.metadata).gone, 'r-later'), false, 'one miss never marks it gone');
    } finally { brainWriteModule.brainWrite = origBrainWrite; pin.mock.restore(); }
  });

  it('Test E: the agentic path applies the SAME skip (an inject receipt skips with turn_gone, no read, no batch)', async (t) => {
    const store = {};
    const ctm = goneCtm([goneRow('r-agentic')], () => ({ error: 'turn_not_found' }));
    const pin = t.mock.method(modelRoles, 'resolveRoleModel', () => ({ model: 'judge-model-x', providerId: 'prov-gone', source: 'role' }));
    const origBrainWrite = brainWriteModule.brainWrite;
    brainWriteModule.brainWrite = async (method, name, payload) => { if (method === 'upsertCheckpoint') store.metadata = payload.metadata; };
    const batches = [];
    try {
      const judgeBatch = async ({ items }) => { batches.push(items); return { ok: true, labels: new Map(), usage: {}, turns: 1, latencyMs: 1, model: 'm', providerId: 'p', providerType: 't' }; };
      const opts = (now) => ({ brain: goneBrain(store), ctm, complete: mixComplete([]), write: async () => {}, now, agentic: { judgeBatch } });
      await judge.runMemoryJudge(opts(GONE_NOW));
      await judge.runMemoryJudge(opts(GONE_NOW + GONE_STEP));
      const run3 = await judge.runMemoryJudge(opts(GONE_NOW + 2 * GONE_STEP));
      assert.equal(ctm.calls.length, 2, 'the agentic path reads r-agentic at most twice');
      assert.equal(run3.skipped.turn_gone, 1, 'the third run skips it as gone on the agentic path');
      assert.equal(run3.skipped.turn_unavailable, 0, 'and never counts it unavailable');
      assert.equal(batches.length, 0, 'no agentic batch is ever run for a gone turn');
    } finally { brainWriteModule.brainWrite = origBrainWrite; pin.mock.restore(); }
  });

  it('Test F: an absent receipt id is never tracked nor skipped (the leaf failure path)', () => {
    // The callers always pass a real id (eligibleRow joins on receipt_id), but a degenerate row must not
    // be able to enter the set under a shared ''/`undefined` key — or be skipped by one.
    const m = turnGone.noteMiss(turnGone.noteMiss({}, null, 1), undefined, 2);
    assert.deepEqual(m, {}, 'no key is stored without an id');
    for (const id of [null, undefined, '']) assert.equal(turnGone.isGone(m, id), false, `isGone(${String(id)}) is false`);
    const prior = { keep: { first: 1, misses: 2, last: 1 } };
    assert.deepEqual(turnGone.noteMiss(prior, null, 9), prior, 'an id-less miss leaves the set unchanged');
  });
});
