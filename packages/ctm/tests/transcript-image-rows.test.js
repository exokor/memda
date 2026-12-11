'use strict';

// A prompt carrying
// pasted images is re-drawn the way Claude Code's own screen draws it -- the text blocks on the prompt band
// then exactly ONE `  ⎿  [Image #N]` gutter row per image block, N from the record's `imagePasteIds`, and those
// gutter rows are renderer CHROME (never join evidence). Before this change the renderer drew `  [Image #1]`
// (an `_jsonlContentText` per-message token wrapped onto the prompt band) AND `[Image #1]` (its own loop),
// both kind `prompt` -- so the reader's seam join owed the word `#1]`, which no live screen shows, and the loss
// guard refused every cut under an image prompt (seen in a field session).
//
// Every fixture here is SYNTHETIC (no field text is copied).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Lane = require('../lib/claude-transcript-file-window');
const { getClaudeTranscriptFileWindow, _internal } = Lane;
const { parseClaudeTranscript, renderClaudeTranscriptAnsi } = require('../lib/claude-transcript-terminal-renderer');
const { findJoin } = require('../public/js/history-painted-rows');

const SECRET = 's'.repeat(40);
const TZ = 0;
const COLS = 190;
const SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
// SGR stripped, trailing blanks trimmed -- what a row reads as on the screen (row-join.js stripForCompare).
const stripRow = (row) => String(row == null ? '' : row).replace(SGR_RE, '').replace(/\s+$/, '');

const PROMPT = 'I cannot open the file: [Image #2]';
const IMAGE_BLOCK = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };

function ts(i) { return new Date(1767225600000 + i * 1000).toISOString(); }

// The observed raw record shape: a text block that itself names the paste number, then the image block.
function imagePromptRecord({ uuid = 'u1', parentUuid = null, text = PROMPT, images = 1, imagePasteIds } = {}) {
  const content = [{ type: 'text', text }];
  for (let i = 0; i < images; i++) content.push(IMAGE_BLOCK);
  const rec = {
    type: 'user', uuid, parentUuid, sessionId: 'sess-1', timestamp: ts(2),
    message: { role: 'user', content },
  };
  if (imagePasteIds !== undefined) rec.imagePasteIds = imagePasteIds;
  return rec;
}

function assistantRecord(uuid, parentUuid, text, i) {
  return {
    type: 'assistant', uuid, parentUuid, sessionId: 'sess-1', timestamp: ts(i),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

// The `isMeta:true` record Claude writes beside a pasted image; the renderer skips it (never a row).
function metaImageRecord(uuid, parentUuid) {
  return {
    type: 'user', uuid, parentUuid, isMeta: true, sessionId: 'sess-1', timestamp: ts(3),
    message: { role: 'user', content: '[Image: source: /tmp/x.png]' },
  };
}

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-transcript-image-rows-')); });
test.after(() => {
  _internal._cache.clear();
  fs.rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
// Write the records to a real transcript file and read them back through the file-window entry, so row KINDS
// come from the production mapping (historyRowKindOfTurn), not from a re-derivation in the test.
function windowFor(records, { cols = COLS } = {}) {
  const file = path.join(dir, `sess-${seq++}.jsonl`);
  fs.writeFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const res = getClaudeTranscriptFileWindow(
    [{ provider: 'claude', jsonl_path: file, mtime_ms: 1 }],
    { sessionId: 'sess-1', cursorSecret: SECRET, cols, maxRows: 500, tzOffsetMinutes: TZ, direction: 'older' },
  );
  return { res, rows: res.rows.map(stripRow), kinds: res.items.map((item) => item.kind) };
}

// An image prompt re-draws as the prompt row plus one chrome row

test('an image prompt re-draws as the prompt row plus ONE chrome `  ⎿  [Image #2]` row', () => {
  const { rows, kinds } = windowFor([imagePromptRecord({ imagePasteIds: [2] }), metaImageRecord('u2', 'u1')]);

  assert.deepEqual(rows, ['❯ I cannot open the file: [Image #2]', '  ⎿  [Image #2]']);
  assert.deepEqual(kinds, ['prompt', 'chrome']);
  assert.equal(rows.filter((r) => r.trim() !== '').length, 2, 'exactly two non-blank rows');
  // The duplicate emitters are gone: no bare `[Image #1]` row anywhere, in any style.
  assert.equal(rows.some((r) => /^\s*\[Image #\d+\]\s*$/.test(r)), false, 'no per-message-ordinal image row');
});

// No imagePasteIds, two images, and no blank row between

test('no `imagePasteIds` -> `  ⎿  [Image]`; two images -> `#3` then `#4`; no blank row between', () => {
  const bare = windowFor([imagePromptRecord({ imagePasteIds: undefined })]);
  assert.deepEqual(bare.rows, ['❯ I cannot open the file: [Image #2]', '  ⎿  [Image]']);
  assert.deepEqual(bare.kinds, ['prompt', 'chrome']);

  // Claude's own label rule is `id ? "[Image #" + id + "]" : "[Image]"`: a non-positive / non-integer id is bare.
  const zero = windowFor([imagePromptRecord({ imagePasteIds: [0] })]);
  assert.deepEqual(zero.rows, ['❯ I cannot open the file: [Image #2]', '  ⎿  [Image]']);

  // Two image blocks, ids [3,4]: one chrome row each, in order, no separator row between them or after the band.
  const two = windowFor([imagePromptRecord({ images: 2, imagePasteIds: [3, 4] })], { cols: 40 });
  const imageRows = two.rows.filter((r) => r.includes('⎿'));
  assert.deepEqual(imageRows, ['  ⎿  [Image #3]', '  ⎿  [Image #4]']);
  assert.deepEqual(
    two.kinds.filter((k) => k === 'chrome'),
    ['chrome', 'chrome'],
  );
  // The band wrapped (cols 40), so this also proves the gutter row follows the LAST band row directly.
  const firstImage = two.rows.indexOf('  ⎿  [Image #3]');
  assert.ok(firstImage > 0, 'the prompt band drew rows above the image rows');
  assert.notEqual(two.rows[firstImage - 1], '', 'no blank row between the prompt band and its image rows');
  assert.equal(two.rows[firstImage - 1].startsWith('❯ ') || two.rows[firstImage - 1].startsWith('  '), true);
});

// image-only prompt

test('an image-only prompt still draws its gutter rows and does not shift the next turn ordinal', () => {
  // `text` is the text blocks only, so such a record's prompt text is empty -- it must not be dropped
  // (that would take the image rows with it and renumber every later turn).
  const { rows, kinds, res } = windowFor([
    imagePromptRecord({ text: '', imagePasteIds: [2] }),
    assistantRecord('a1', 'u1', 'The reply that follows.', 4),
  ]);
  assert.equal(rows[0], '❯');
  assert.equal(rows[1], '  ⎿  [Image #2]');
  assert.deepEqual(kinds.slice(0, 2), ['prompt', 'chrome']);
  assert.deepEqual(res.items.map((item) => item.turn), [0, 0, 0, 1], 'the reply is turn 1, not a renumbered turn 0');
});

// rowChrome is 1:1 with rows

test('API: rowChrome is 1:1 with rows; the image row is 1, the band row and separator blanks are 0', () => {
  const turns = parseClaudeTranscript([
    assistantRecord('a1', null, 'First answer body row.', 0),
    imagePromptRecord({ uuid: 'u1', parentUuid: 'a1', imagePasteIds: [7] }),
  ]);
  const { rows, rowTurns, rowChrome } = renderClaudeTranscriptAnsi(turns, { cols: COLS, tzOffsetMinutes: TZ });
  assert.equal(rowChrome.length, rows.length, 'rowChrome is 1:1 with rows');
  assert.equal(rowTurns.length, rows.length);
  const flat = rows.map(stripRow);
  const imageIdx = flat.indexOf('  ⎿  [Image #7]');
  assert.ok(imageIdx > 0);
  assert.equal(rowChrome[imageIdx], 1, 'the image gutter row is chrome');
  assert.equal(rowChrome[flat.indexOf(`❯ ${PROMPT}`)], 0, 'the prompt band row is content');
  assert.equal(flat.some((row, i) => row === '' && rowChrome[i] === 1), false, 'a separator blank is never chrome');
});

// prompt header text

test('the prompt-header text for an image prompt keeps the image count', () => {
  const { res } = windowFor([imagePromptRecord({ imagePasteIds: [2] })]);
  assert.deepEqual(res.prompts.map((p) => p.text), [PROMPT], 'the header still reads the prompt text, tokens and all');
  assert.equal(res.prompts[0].row, 0);
});

// Fixtures for the reflow cases

const ASSIST_TEXT = Array.from({ length: 12 }, (_, i) => `Body line ${String(i + 1).padStart(2, '0')} of the answer text drawn by the assistant.`).join('\n');
const OLDER_TEXT = Array.from({ length: 6 }, (_, i) => `Earlier line ${String(i + 1).padStart(2, '0')} of the previous answer body.`).join('\n');
const REPLY = 'Done — the file is open now, no attachment needed.';

function joinFixtureRecords() {
  return [
    assistantRecord('o1', null, OLDER_TEXT, -6),
    assistantRecord('o2', 'o1', 'An earlier reply that is already above the live screen.', -5),
    assistantRecord('a1', 'o2', ASSIST_TEXT, 0),
    { type: 'system', subtype: 'compact_boundary', uuid: 'c1', timestamp: ts(1), compactMetadata: { trigger: 'auto' } },
    imagePromptRecord({ uuid: 'u1', parentUuid: 'c1', imagePasteIds: [2] }),
    assistantRecord('a2', 'u1', REPLY, 3),
    { type: 'system', subtype: 'turn_duration', uuid: 'd1', timestamp: ts(4), durationMs: 13000 },
  ];
}

// The live screen as Claude drew it (read through the vendor label rule): the terminal's own
// rows from the seam down -- the tail of the transcript, the automatic-compact notice Claude prints instead of
// the renderer's rule, and the footer's clock (`✻ … done 10:45 PM`) which lives on the terminal, not in the
// transcript (row-join.js). `start` is chosen so the screen opens mid-message, as the field screen did.
function liveRowsFor(rows, kinds) {
  const compactIdx = kinds.indexOf('chrome');
  assert.ok(compactIdx > 8, 'fixture sanity: a compact rule row sits below the assistant block');
  const start = compactIdx - 8;
  return rows.slice(start).map((row, i) => {
    const g = start + i;
    if (g === compactIdx) return '● Compacted while idle';
    if (kinds[g] === 'chrome' && row.startsWith('✻ ')) return '✻ Worked for 13s · done 10:45 PM';
    return row;
  });
}

test('the seam join is proven over an image prompt (transcript re-draw vs Claude screen)', () => {
  const { rows, kinds } = windowFor(joinFixtureRecords());
  const liveRows = liveRowsFor(rows, kinds);

  const promptIdx = rows.indexOf(`❯ ${PROMPT}`);
  assert.ok(promptIdx > 20, 'fixture sanity: the image prompt is well down the transcript');
  assert.deepEqual(kinds.slice(promptIdx - 2), ['chrome', 'blank', 'prompt', 'chrome', 'blank', 'text', 'blank', 'chrome'],
    'the image row is chrome, not prompt');
  assert.equal(rows[promptIdx + 1], '  ⎿  [Image #2]', 'adjacent: no blank row between the prompt row and its image row');

  const join = findJoin({ transcriptRows: rows, transcriptKinds: kinds, painted: { from: 0, rows: [] }, liveRows });
  // eslint-disable-next-line no-console -- evidence for the report (both fixtures' outputs are recorded there)
  console.log('proven shape:', JSON.stringify(join));
  assert.equal(join.kind, 'proven', JSON.stringify(join));
  assert.ok(join.cut > 0 && join.cut < rows.length, 'the cut lands inside the transcript window');
});

test('the OLD row shape (two `prompt` image rows) is refused by the loss guard', () => {
  const { rows, kinds } = windowFor(joinFixtureRecords());
  const promptIdx = rows.indexOf(`❯ ${PROMPT}`);
  // Hand-built pre-fix rows: `_jsonlContentText`'s wrapped `  [Image #1]` plus `_renderPrompt`'s own `[Image #1]`,
  // both kind `prompt` (the renderer emitted exactly these).
  const oldRows = rows.slice(0, promptIdx + 1).concat(['  [Image #1]', '[Image #1]'], rows.slice(promptIdx + 2));
  const oldKinds = kinds.slice(0, promptIdx + 1).concat(['prompt', 'prompt'], kinds.slice(promptIdx + 2));
  const liveRows = liveRowsFor(rows, kinds);

  const join = findJoin({ transcriptRows: oldRows, transcriptKinds: oldKinds, painted: { from: 0, rows: [] }, liveRows });
  // eslint-disable-next-line no-console -- evidence for the report (both fixtures' outputs are recorded there)
  console.log('old shape:', JSON.stringify(join));
  assert.notEqual(join.kind, 'proven', `the pre-fix rows must not prove: ${JSON.stringify(join)}`);
  assert.equal(join.kind, 'none');
});

// The same refusal with no leading twin at all: the loss guard is then the ONLY thing that refuses, and it names
// itself (`reason: 'loss'`, as predicted). The fixed rows prove in the identical window.
test('without a leading twin the loss guard alone refuses the old rows', () => {
  const { rows, kinds } = windowFor(joinFixtureRecords());
  const promptIdx = rows.indexOf(`❯ ${PROMPT}`);
  const replyRow = rows[promptIdx + 3];
  assert.deepEqual(kinds.slice(promptIdx), ['prompt', 'chrome', 'blank', 'text', 'blank', 'chrome']);
  const liveTail = [`❯ ${PROMPT}`, '  ⎿  [Image #2]', '', replyRow, '', '✻ Worked for 13s · done 10:45 PM'];
  const oldTail = [`❯ ${PROMPT}`, '  [Image #1]', '[Image #1]', '', replyRow, '', rows[promptIdx + 5]];
  const oldKinds = ['prompt', 'prompt', 'prompt', 'blank', 'text', 'blank', 'chrome'];

  const joinOld = findJoin({ transcriptRows: oldTail, transcriptKinds: oldKinds, painted: { from: 0, rows: [] }, liveRows: liveTail });
  // eslint-disable-next-line no-console -- evidence for the report (both fixtures' outputs are recorded there)
  console.log('old tail:', JSON.stringify(joinOld));
  assert.deepEqual(joinOld, { kind: 'none', cut: 7, reason: 'loss', verified: false, hidden: 0, below: 0 });

  const joinNew = findJoin({
    transcriptRows: rows.slice(promptIdx), transcriptKinds: kinds.slice(promptIdx),
    painted: { from: 0, rows: [] }, liveRows: liveTail,
  });
  // eslint-disable-next-line no-console -- evidence for the report (both fixtures' outputs are recorded there)
  console.log('fixed tail:', JSON.stringify(joinNew));
  assert.equal(joinNew.kind, 'proven', JSON.stringify(joinNew));
});
