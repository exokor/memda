'use strict';

// Claude Code writes a prompt typed
// while it is mid-turn as an `attachment/queued_command` record, not a `type:"user"` record. The reader
// hid every unknown attachment subtype, so the prompt never drew a row and the history header named an
// older prompt. The reader normalizes an eligible queued record into a synthetic user record at the top of
// `parseClaudeTranscript`'s loop using Claude's own eligibility rule, so the row, its `prompt`
// row kind, its `promptTurns` mark and therefore the header all follow from the existing user branch.
//
// Every fixture here is SYNTHETIC (no field text is copied).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseClaudeTranscript, renderClaudeTranscriptAnsi } = require('../lib/claude-transcript-terminal-renderer');
const Lane = require('../lib/claude-transcript-file-window');
const { getClaudeTranscriptFileWindow, _internal } = Lane;
const { extractFunctionSource, maskStringsAndComments } = require('./helpers/source-slice');

const SECRET = 's'.repeat(40);
const TZ = 0;
const SGR_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const strip = (row) => String(row == null ? '' : row).replace(SGR_RE, '').replace(/\s+$/, '');

const IMAGE_BLOCK = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };

function ts(i) { return new Date(1767225600000 + i * 1000).toISOString(); }

function userRec(uuid, parentUuid, text, i) {
  return {
    type: 'user', uuid, parentUuid, sessionId: 'sess-1', timestamp: ts(i),
    message: { role: 'user', content: typeof text === 'string' ? [{ type: 'text', text }] : text },
  };
}

function assistantRec(uuid, parentUuid, text, i) {
  return {
    type: 'assistant', uuid, parentUuid, sessionId: 'sess-1', timestamp: ts(i),
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
}

// The observed raw record shape: a human prompt typed mid-turn lands as an
// `attachment` record whose `attachment.type` is `queued_command` and whose `commandMode` is `prompt`.
function queuedRec(opts = {}) {
  const internal = {
    type: 'queued_command',
    commandMode: opts.commandMode === undefined ? 'prompt' : opts.commandMode,
    origin: { kind: 'human' },
    humanTurn: true,
    prompt: opts.prompt,
  };
  if (opts.attachmentIsMeta !== undefined) internal.isMeta = opts.attachmentIsMeta;
  if (opts.imagePasteIds !== undefined) internal.imagePasteIds = opts.imagePasteIds;
  const rec = {
    type: 'attachment',
    uuid: opts.uuid || 'q1',
    parentUuid: opts.parentUuid === undefined ? 'a1' : opts.parentUuid,
    sessionId: 'sess-1',
    timestamp: ts(opts.i === undefined ? 1 : opts.i),
    attachment: internal,
  };
  if (opts.recIsMeta !== undefined) rec.isMeta = opts.recIsMeta;
  if (opts.isSidechain !== undefined) rec.isSidechain = opts.isSidechain;
  if (opts.cwd !== undefined) rec.cwd = opts.cwd;
  return rec;
}

// A kind/text/ts projection: "the turns" a reader cares about, free of uuid plumbing.
const project = (records) => parseClaudeTranscript(records).map((t) => ({ kind: t.kind, text: t.text }));

// ---------------------------------------------------------------- fixtures

// The observed-failure probe transcript. Chain-linked so `_orderByChain` keeps file order.
function observedFailureRecords() {
  return [
    userRec('u1', null, 'option 2', 0),
    assistantRec('a1', 'u1', 'working on option 2', 1),
    queuedRec({ prompt: 'please re-check the context size for this turn' }),
    assistantRec('a2', 'q1', 'answering the queued prompt', 2),
  ];
}

const OBSERVED_TEXT = 'please re-check the context size for this turn';

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-queued-prompt-')); });
test.after(() => {
  _internal._cache.clear();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ----------------------------------------------------------------

test('a human queued_command mid-turn prompt is parsed and drawn as a prompt', () => {
  const turns = parseClaudeTranscript(observedFailureRecords());

  assert.deepEqual(turns.map((t) => t.kind), ['prompt', 'assistant', 'prompt', 'assistant']);
  assert.equal(turns[2].text, OBSERVED_TEXT);

  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  const flat = rows.map(strip);
  const promptRow = flat.findIndex((r) => r.startsWith(`❯ ${OBSERVED_TEXT}`));
  const above = flat.findIndex((r) => r.includes('working on option 2'));
  const below = flat.findIndex((r) => r.includes('answering the queued prompt'));

  assert.notEqual(promptRow, -1, 'the queued prompt draws a ❯ band row');
  assert.ok(above > -1 && above < promptRow, 'the queued prompt row sits below the mid-turn assistant row');
  assert.ok(below > promptRow, 'the queued prompt row sits above the following assistant row');
});


// Insert `record` between the two assistant rows and compare with the same transcript without it.
function assertHidden(record) {
  const without = [
    userRec('u1', null, 'option 2', 0),
    assistantRec('a1', 'u1', 'working on option 2', 1),
    assistantRec('a2', 'a1', 'answering the queued prompt', 2),
  ];
  const withRec = [
    userRec('u1', null, 'option 2', 0),
    assistantRec('a1', 'u1', 'working on option 2', 1),
    record,
    assistantRec('a2', record.uuid, 'answering the queued prompt', 2),
  ];
  assert.deepEqual(project(withRec), project(without), 'the record contributes no turn');
  return parseClaudeTranscript(withRec);
}

test('task-notification, meta/peer, non-prompt mode and ineligible text stay hidden', () => {
  const cases = [
    ['task-notification mode', queuedRec({ commandMode: 'task-notification', prompt: '<task-notification>\n<summary>task 5</summary>\n</task-notification>' })],
    ['attachment.isMeta agent-message', queuedRec({ attachmentIsMeta: true, prompt: '<agent-message from="a1">\nhi' })],
    ['attachment.isMeta cross-session-message', queuedRec({ attachmentIsMeta: true, prompt: '<cross-session-message from="x">hi</cross-session-message>' })],
    ['leading < with no isMeta', queuedRec({ commandMode: 'prompt', prompt: '<foo>bar' })],
    ['whitespace-only prompt', queuedRec({ prompt: '   ' })],
    ['bash mode', queuedRec({ commandMode: 'bash', prompt: 'ls' })],
    ['record-level isMeta', queuedRec({ recIsMeta: true, prompt: 'hidden by the record-level meta skip' })],
  ];
  for (const [name, record] of cases) {
    const turns = assertHidden(record);
    assert.equal(turns.some((t) => t.kind === 'prompt' && String(t.text).includes('task-notification')), false, name);
  }
});

// ----------------------------------------------------------------

test('an array prompt keeps its image block count and imagePasteIds', () => {
  const records = [
    queuedRec({ prompt: [{ type: 'text', text: 'look at this' }, IMAGE_BLOCK], imagePasteIds: [3] }),
    assistantRec('a1', 'q1', 'done', 1),
  ];
  const turns = parseClaudeTranscript(records);
  const prompt = turns.find((t) => t.kind === 'prompt');
  assert.equal(prompt.text, 'look at this');
  assert.equal(prompt.images, 1);
  assert.deepEqual(prompt.imageIds, [3]);

  const { rows } = renderClaudeTranscriptAnsi(turns, { cols: 80 });
  assert.ok(rows.map(strip).includes('  ⎿  [Image #3]'), 'one image gutter row, Claude’s own label form');
});

// ----------------------------------------------------------------

test('a trailing <system-reminder> is stripped, exactly as for a user record', () => {
  const queued = parseClaudeTranscript([
    queuedRec({ prompt: 'fix it\n<system-reminder>noise</system-reminder>' }),
    assistantRec('a1', 'q1', 'done', 1),
  ]);
  const plainUser = parseClaudeTranscript([
    userRec('u1', null, 'fix it\n<system-reminder>noise</system-reminder>', 0),
    assistantRec('a1', 'u1', 'done', 1),
  ]);
  assert.equal(queued.find((t) => t.kind === 'prompt').text, 'fix it');
  assert.deepEqual(project([queued[0], queued[1]]), project([plainUser[0], plainUser[1]]));
});

// ----------------------------------------------------------------

test('the input array is never mutated', () => {
  const records = observedFailureRecords();
  const before = structuredClone(records);
  parseClaudeTranscript(records);
  assert.deepEqual(records, before);
});

test('a sidechain queued record is skipped unless includeSidechains', () => {
  const records = [
    userRec('u1', null, 'option 2', 0),
    assistantRec('a1', 'u1', 'working on option 2', 1),
    queuedRec({ prompt: 'a sidechain prompt', isSidechain: true }),
    assistantRec('a2', 'q1', 'answering the queued prompt', 2),
  ];
  const hidden = parseClaudeTranscript(records);
  assert.deepEqual(hidden.map((t) => t.kind), ['prompt', 'assistant', 'assistant']);
  assert.equal(hidden.some((t) => t.kind === 'prompt' && t.text === 'a sidechain prompt'), false);

  const shown = parseClaudeTranscript(records, { includeSidechains: true });
  assert.deepEqual(shown.map((t) => t.kind), ['prompt', 'assistant', 'prompt', 'assistant']);
  assert.equal(shown[2].text, 'a sidechain prompt');
});

// ----------------------------------------------------------------

test('the file-window render path gives the queued prompt a `prompt` row kind and a promptTurns mark', () => {
  const file = path.join(dir, 'sess-queued.jsonl');
  fs.writeFileSync(file, observedFailureRecords().map((r) => `${JSON.stringify(r)}\n`).join(''));

  const res = getClaudeTranscriptFileWindow(
    [{ provider: 'claude', jsonl_path: file, mtime_ms: 1 }],
    { sessionId: 'sess-1', cursorSecret: SECRET, cols: 80, maxRows: 500, tzOffsetMinutes: TZ, direction: 'older' },
  );

  const promptRows = res.rows
    .map((row, i) => ({ text: strip(row), kind: res.items[i] && res.items[i].kind }))
    .filter((r) => r.text.startsWith(`❯ ${OBSERVED_TEXT}`));
  assert.equal(promptRows.length, 1, 'exactly one queued-prompt band row');
  assert.equal(promptRows[0].kind, 'prompt');

  const mark = res.prompts.find((p) => p.text === OBSERVED_TEXT);
  assert.ok(mark, `promptTurns holds the cleaned text; got ${JSON.stringify(res.prompts)}`);
  assert.equal(res.rows[mark.row] !== undefined, true);
});


// Masking + brace matching come from the repo's ONE shared slicer (tools/source-slice.js via
// tests/helpers/source-slice.js): `maskNonCode` is the same tokenizer the lints use, including its
// regex-vs-division disambiguation, so a regex like `/`([^`]*)`/g` cannot desync the scan.
function parseFunctionBody(source, name) {
  const masked = maskStringsAndComments(source);
  return extractFunctionSource(masked, name, { kind: 'function' }).text;
}

test('the queued-prompt gate is wired into parseClaudeTranscript (source pin)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'claude-transcript-terminal-renderer.js'), 'utf8');
  const body = parseFunctionBody(src, 'parseClaudeTranscript');
  assert.ok(body.includes('_queuedPromptAsUserRecord('), 'the normalized record is derived in the loop');
  assert.ok(src.includes('function _queuedPromptAsUserRecord('), 'the gate exists');
  // The gate is module-private.
  assert.equal(/_queuedPromptAsUserRecord\s*[,}]/.test(src.slice(src.lastIndexOf('module.exports'))), false);
});
