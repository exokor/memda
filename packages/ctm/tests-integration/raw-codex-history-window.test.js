'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getRawCodexHistoryWindow, FAMILY, MAX_EMPTY_RUN_BLOCKS } = require('../lib/raw-codex-history-window');

const secret = crypto.randomBytes(32);
// Rows are TUI-parity (SGR-styled "> " prompts, an empty separator row after each message).
const plain = (text) => String(text).replace(/\u001b\[[0-9;]*m/g, '');
function fixture(messages) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-pager-'));
  const make = (name, values) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, values.map(message => JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } }) + '\n').join(''));
    return { jsonl_path: file, provider: 'codex' };
  };
  const sources = Array.isArray(messages[0]) ? messages.map((value, i) => make(`${i}.jsonl`, value)) : [make('one.jsonl', messages)];
  return { sources, close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}
function read(fx, options = {}) { return getRawCodexHistoryWindow(fx.sources, { sessionId: 's', provider: 'codex', cursorSecret: secret, maxRows: 1, maxBytes: 8192, cols: 80, ...options }); }

test('raw pager walks every fixed-block item older then newer and around defaults to latest', () => {
  const fx = fixture(['one', 'two', 'three']);
  try {
    // A prompt is `› text` followed by two blank rows, as live Codex paints it.
    const all = ['› one', '', '', '› two', '', '', '› three', '', ''];
    const latest = read(fx, { direction: 'around' });
    assert.deepEqual(latest.rows.map(plain), ['']);
    const older = [...latest.rows.map(plain)]; let cursor = latest.olderCursor; let oldest = latest;
    while (cursor) { const page = read(fx, { direction: 'older', cursor }); older.unshift(...page.rows.map(plain)); cursor = page.olderCursor; oldest = page; }
    assert.deepEqual(older, all);
    const newer = [...oldest.rows.map(plain)]; cursor = oldest.newerCursor;
    while (cursor) { const page = read(fx, { direction: 'newer', cursor }); newer.push(...page.rows.map(plain)); cursor = page.newerCursor; }
    assert.deepEqual(newer, all);
    const around = read(fx, { direction: 'around', cursor: latest.anchor.cursor, anchorItemId: latest.anchor.itemId, anchorFragmentOffset: latest.anchor.fragmentOffset, cols: 3 });
    assert.equal(around.items[0].id, latest.anchor.itemId);
  } finally { fx.close(); }
});

test('sourcePosition.above is 0 on every page: start is the first returned row\'s own mapped byte offset, so no unread rows remain in its chunk', () => {
  const fx = fixture(Array.from({ length: 12 }, (_, i) => `message-${i}`));
  try {
    let cursor = ''; let seen = 0;
    for (let n = 0; n < 100; n += 1) {
      const page = read(fx, { maxRows: 5, direction: 'older', ...(cursor ? { cursor } : {}) });
      assert.equal(page.ok, true);
      assert.equal(page.coverage.sourcePosition.above, 0);
      seen += 1;
      if (!page.olderCursor) break;
      cursor = page.olderCursor;
    }
    assert.ok(seen > 1, 'paged more than once');
    assert.equal(read(fx, { maxRows: 5, cursor: 'garbage' }).coverage.sourcePosition?.above ?? 0, 0);
    const empty = fixture([[]]);
    try { assert.equal(read(empty).coverage.sourcePosition.above, 0); } finally { empty.close(); }
  } finally { fx.close(); }
});

test('raw pager answers snapshot.mtimeMs: the newest source file\'s mtime, on an empty page too', () => {
  const fx = fixture([['first'], ['second']]);
  try {
    const older = new Date('2026-03-04T05:06:07.000Z');
    const newer = new Date('2026-03-04T05:16:07.000Z');
    fs.utimesSync(fx.sources[0].jsonl_path, older, older);
    fs.utimesSync(fx.sources[1].jsonl_path, newer, newer);
    const page = read(fx);
    assert.equal(page.snapshot.mtimeMs, newer.getTime());
    assert.equal(typeof page.snapshot.generation, 'string');
    const empty = fixture([[]]);
    try {
      fs.utimesSync(empty.sources[0].jsonl_path, older, older);
      assert.equal(read(empty).snapshot.mtimeMs, older.getTime());
    } finally { empty.close(); }
  } finally { fx.close(); }
});

test('raw pager fences append but expires rewrite and rejects forged scope', () => {
  const fx = fixture(['one', 'two']);
  try {
    const first = read(fx); fs.appendFileSync(fx.sources[0].jsonl_path, JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'later' } }) + '\n');
    assert.equal(read(fx, { cursor: first.olderCursor }).state, 'ready');
    const forged = first.olderCursor.replace(/.$/, 'x');
    assert.equal(read(fx, { cursor: forged }).state, 'cursor-expired');
    fs.writeFileSync(fx.sources[0].jsonl_path, fs.readFileSync(fx.sources[0].jsonl_path, 'utf8').replace('one', 'ONE'));
    assert.equal(read(fx, { cursor: first.olderCursor }).state, 'cursor-expired');
  } finally { fx.close(); }
});

test('raw pager moves across trusted sources and keeps complete response inside budget', () => {
  const fx = fixture([['first'], ['second']]);
  try {
    const page = read(fx, { maxRows: 3, maxBytes: 4096 });
    assert.deepEqual(page.rows.map(plain), ['› second', '', '']);
    const previous = read(fx, { maxRows: 3, cursor: page.olderCursor });
    assert.deepEqual(previous.rows.map(plain), ['› first', '', '']);
    const filled = read(fx, { maxRows: 6, maxBytes: 65536 });
    assert.deepEqual(filled.rows.map(plain), ['› first', '', '', '› second', '', ''], 'a fill crosses the source seam');
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096);
  } finally { fx.close(); }
});

test('raw pager renders semantic and raw control bytes inert while retaining byte addresses', () => {
  const fx = fixture([`safe\u001b]52;c;secret\u0007\u0085tail`]);
  try {
    const page = read(fx, { maxRows: 10 });
    for (const value of [...page.rows, ...page.items.map(item => item.content)].filter(row => row !== '')) {
      assert.doesNotMatch(plain(value), /[\x00-\x08\x0b-\x1f\x7f-\x9f]/, 'only the renderer\'s own SGR survives');
      assert.match(value, /�/);
    }
  } finally { fx.close(); }
});

test('raw pager traverses a giant malformed record across fixed blocks without losing fragments', () => {
  const fx = fixture(['seed']);
  try {
    const giant = `not-json:${'雪🙂x'.repeat(12_000)}`;
    fs.writeFileSync(fx.sources[0].jsonl_path, giant);
    let cursor = ''; const pages = []; let guard = 0;
    do {
      const page = read(fx, { direction: 'older', cursor, maxRows: 1, cols: 79, maxBytes: 4096 });
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096);
      pages.unshift(...page.rows); cursor = page.olderCursor; guard += 1;
      assert.ok(guard < 5000, 'cursor must advance through giant record');
    } while (cursor);
    assert.equal(pages.join(''), giant);
  } finally { fx.close(); }
});

// ---- boundary independence of the blank rows between units ----
// Mixed units (prompts, answers, shell call + output) sized so one block seam (32768) falls EXACTLY
// between an assistant answer and the next prompt (the forward peek path) and another (65536) falls
// inside an answer. Every unit's rows must be identical however the pages are cut.
function mixedHistoryFixture() {
  const entry = (kind, text) => JSON.stringify(kind === 'user' ? { type: 'event_msg', payload: { type: 'user_message', message: text } }
    : kind === 'assistant' ? { type: 'event_msg', payload: { type: 'agent_message', message: text } }
      : kind === 'shell' ? { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: text }), call_id: 'c1' } }
        : { type: 'response_item', payload: { type: 'function_call_output', output: text, call_id: 'c1' } }) + '\n';
  const pad = (n) => ('word '.repeat(Math.ceil(n / 5))).slice(0, n).trim();
  const plan = [['user', 'first question'], ['assistant', pad(6000)], ['shell', 'ls -la'], ['output', pad(9000)]];
  const used = plan.reduce((sum, [kind, text]) => sum + Buffer.byteLength(entry(kind, text)), 0);
  plan.push(['assistant', pad(32768 - used - Buffer.byteLength(entry('assistant', '')))]); // record 4 ends at byte 32768
  plan.push(['user', 'second question'], ['assistant', pad(8000)], ['user', 'third question'], ['assistant', pad(26000)],
    ['user', 'fourth question'], ['assistant', 'short answer'], ['shell', 'pwd'], ['output', '/tmp'], ['assistant', 'last answer']);
  const text = plan.map(([kind, body]) => entry(kind, body)).join('');
  assert.equal(Buffer.byteLength(plan.slice(0, 5).map(([kind, body]) => entry(kind, body)).join('')), 32768);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-pager-mixed-'));
  const file = path.join(dir, 'mixed.jsonl');
  fs.writeFileSync(file, text);
  return { sources: [{ jsonl_path: file, provider: 'codex' }], bytes: Buffer.byteLength(text), close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('rows are identical however the pages are cut: a full window equals any sequence of older or newer pages', () => {
  const fx = mixedHistoryFixture();
  try {
    assert.ok(fx.bytes > 2 * 32768, 'the fixture spans three blocks');
    const wide = { maxRows: 500, maxBytes: 256 * 1024, cols: 1000 };
    const full = read(fx, { direction: 'older', ...wide });
    assert.equal(full.reachedStart, true);
    assert.equal(full.reachedSnapshotTail, true);
    const expected = full.rows.map(plain);
    assert.ok(expected.length > 40);
    assert.equal(expected[0], '› first question', 'no leading blank rows at the start of the history');
    assert.equal(full.coverage.sourcePosition.above, 0);
    // Every prompt after the first is preceded by exactly two blank rows, including the one at the 32768 seam.
    expected.forEach((row, at) => {
      if (at > 0 && row.startsWith('› ')) assert.deepEqual(expected.slice(at - 3, at).map(r => r === '' ? '' : 'text'), ['text', '', ''], `two blank rows before row ${at}`);
    });
    for (const maxRows of [1, 2, 3, 7, 13, 50]) {
      const older = []; let cursor = ''; let guard = 0; let pages = 0;
      do {
        const page = read(fx, { direction: 'older', ...wide, maxRows, ...(cursor ? { cursor } : {}) });
        assert.equal(page.ok, true);
        assert.equal(page.coverage.sourcePosition.above, 0);
        older.unshift(...page.rows.map(plain)); cursor = page.olderCursor; pages += 1; guard += 1;
        assert.ok(guard < 2000, 'older paging terminates');
      } while (cursor);
      assert.deepEqual(older, expected, `older pages of ${maxRows} rows (${pages} pages)`);
      const newer = []; cursor = ''; guard = 0;
      do {
        const page = read(fx, { direction: 'newer', ...wide, maxRows, ...(cursor ? { cursor } : {}) });
        assert.equal(page.ok, true);
        assert.equal(page.coverage.sourcePosition.above, 0);
        newer.push(...page.rows.map(plain)); cursor = page.newerCursor; guard += 1;
        assert.ok(guard < 2000, 'newer paging terminates');
      } while (cursor);
      assert.deepEqual(newer, expected, `newer pages of ${maxRows} rows`);
    }
  } finally { fx.close(); }
});

// An oversized tool output spans several 32 KiB blocks but folds into ONE unit owned by the block holding
// its first byte; the blocks that hold only later bytes are empty, and paging must walk across them.
function oversizedToolFixture() {
  const user = (message) => JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } }) + '\n';
  const output = Array.from({ length: 700 }, (_, i) => `line ${i} `.padEnd(100, 'o')).join('\n');
  const command = JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'CommandExecution', command: ['bash', '-lc', 'cat big.txt'], formatted_output: output } } }) + '\n';
  const text = [
    ...Array.from({ length: 30 }, (_, i) => user(i === 29 ? 'sentinel-before' : `before ${i}`)),
    command,
    ...Array.from({ length: 30 }, (_, i) => user(i === 0 ? 'sentinel-after' : `after ${i}`)),
  ].join('');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-pager-oversized-'));
  const file = path.join(dir, 'oversized.jsonl');
  fs.writeFileSync(file, text);
  return { sources: [{ jsonl_path: file, provider: 'codex' }], bytes: Buffer.byteLength(text), close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('paging older then newer across a folded oversized tool output reaches both sides exactly once, and an anchor on it resolves', () => {
  const fx = oversizedToolFixture();
  try {
    assert.ok(fx.bytes > 2 * 32768, 'the oversized record covers a whole block');
    const wide = { cols: 120, maxRows: 500, maxBytes: 256 * 1024 };
    const full = read(fx, { direction: 'older', ...wide });
    assert.equal(full.reachedStart, true);
    assert.equal(full.reachedSnapshotTail, true);
    const expected = full.rows.map(plain);
    assert.equal(expected.filter(row => row === '› sentinel-before').length, 1);
    assert.equal(expected.filter(row => row === '› sentinel-after').length, 1);
    assert.equal(expected.filter(row => row.startsWith('  ⎿ ')).length, 1, 'one folded tool result');
    assert.equal(expected.filter(row => /… \+695 lines \(full output in Conversation\)$/.test(row)).length, 1);
    assert.ok(expected.indexOf('› sentinel-before') < expected.findIndex(row => row.startsWith('  ⎿ ')));
    assert.ok(expected.findIndex(row => row.startsWith('  ⎿ ')) < expected.indexOf('› sentinel-after'));
    const paged = { ...wide, maxRows: 40 };
    const older = []; let cursor = ''; let guard = 0; let oldest;
    do {
      const page = read(fx, { direction: 'older', ...paged, ...(cursor ? { cursor } : {}) });
      assert.equal(page.ok, true);
      older.unshift(...page.rows.map(plain)); cursor = page.olderCursor; oldest = page; guard += 1;
      assert.ok(guard < 100, 'older paging terminates');
    } while (cursor);
    assert.equal(oldest.reachedStart, true);
    assert.deepEqual(older, expected);
    const newer = [...oldest.rows.map(plain)]; cursor = oldest.newerCursor; guard = 0;
    while (cursor) {
      const page = read(fx, { direction: 'newer', ...paged, cursor });
      assert.equal(page.ok, true);
      newer.push(...page.rows.map(plain)); cursor = page.newerCursor; guard += 1;
      assert.ok(guard < 100, 'newer paging terminates');
    }
    assert.deepEqual(newer, expected);
    // an anchor on the folded unit's first row resolves (one-row pages walk to it)
    let page = read(fx, { direction: 'older', ...wide, maxRows: 1 }); guard = 0;
    while (!plain(page.rows[0]).startsWith('  ⎿ ') && page.olderCursor) { page = read(fx, { direction: 'older', ...wide, maxRows: 1, cursor: page.olderCursor }); guard += 1; assert.ok(guard < 500); }
    assert.ok(plain(page.rows[0]).startsWith('  ⎿ '));
    const around = read(fx, { direction: 'around', ...wide, maxRows: 10, cursor: page.anchor.cursor, anchorItemId: page.anchor.itemId, anchorFragmentOffset: page.anchor.fragmentOffset });
    assert.equal(around.ok, true);
    assert.equal(around.items[0].id, page.anchor.itemId);
    assert.deepEqual(around.rows.map(plain).slice(0, 6), expected.slice(expected.findIndex(row => row.startsWith('  ⎿ ')), expected.findIndex(row => row.startsWith('  ⎿ ')) + 6));
  } finally { fx.close(); }
});

// An oversized array-valued tool output folds into one unit; paging across it keeps both sentinels once.
function arrayOutputFixture() {
  const user = (message) => JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message } }) + '\n';
  const second = Array.from({ length: 600 }, (_, i) => (i === 300 ? 'SENTINEL_300 ' : `el ${i} `).padEnd(100, 'o')).join('\n');
  const record = JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c',
    output: [{ type: 'input_text', text: 'first element' }, { type: 'input_text', text: second }] } }) + '\n';
  const text = [
    ...Array.from({ length: 30 }, (_, i) => user(i === 29 ? 'sentinel-before' : `before ${i}`)),
    record,
    ...Array.from({ length: 30 }, (_, i) => user(i === 0 ? 'sentinel-after' : `after ${i}`)),
  ].join('');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-pager-array-'));
  const file = path.join(dir, 'array.jsonl');
  fs.writeFileSync(file, text);
  return { sources: [{ jsonl_path: file, provider: 'codex' }], bytes: Buffer.byteLength(text), close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('paging older then newer across an oversized array-valued tool output matches one large page', () => {
  const fx = arrayOutputFixture();
  try {
    assert.ok(fx.bytes > 2 * 32768);
    const wide = { cols: 120, maxRows: 500, maxBytes: 256 * 1024 };
    const full = read(fx, { direction: 'older', ...wide });
    assert.equal(full.reachedStart, true);
    assert.equal(full.reachedSnapshotTail, true);
    const expected = full.rows.map(plain);
    assert.equal(expected.filter(row => row === '› sentinel-before').length, 1);
    assert.equal(expected.filter(row => row === '› sentinel-after').length, 1);
    assert.equal(expected.filter(row => row.startsWith('  ⎿ ')).length, 1, 'one folded tool result');
    assert.equal(expected.some(row => row.includes('input_text') || row.includes('SENTINEL_300')), false);
    assert.ok(expected.indexOf('› sentinel-before') < expected.findIndex(row => row.startsWith('  ⎿ ')));
    assert.ok(expected.findIndex(row => row.startsWith('  ⎿ ')) < expected.indexOf('› sentinel-after'));
    const paged = { ...wide, maxRows: 40 };
    const older = []; let cursor = ''; let guard = 0; let oldest;
    do {
      const page = read(fx, { direction: 'older', ...paged, ...(cursor ? { cursor } : {}) });
      assert.equal(page.ok, true);
      older.unshift(...page.rows.map(plain)); cursor = page.olderCursor; oldest = page; guard += 1;
      assert.ok(guard < 100, 'older paging terminates');
    } while (cursor);
    assert.equal(oldest.reachedStart, true);
    assert.deepEqual(older, expected);
    const newer = [...oldest.rows.map(plain)]; cursor = oldest.newerCursor; guard = 0;
    while (cursor) {
      const page = read(fx, { direction: 'newer', ...paged, cursor });
      assert.equal(page.ok, true);
      newer.push(...page.rows.map(plain)); cursor = page.newerCursor; guard += 1;
      assert.ok(guard < 100, 'newer paging terminates');
    }
    assert.deepEqual(newer, expected);
  } finally { fx.close(); }
});

// ---- cursor family raw-v4; one lane per source ----
function mintCursor(cursor, family) {
  const body = JSON.parse(Buffer.from(cursor.split('.')[0], 'base64url').toString('utf8'));
  const encoded = Buffer.from(JSON.stringify({ ...body, k: family })).toString('base64url');
  return `${encoded}.${crypto.createHmac('sha256', secret).update(encoded).digest('base64url')}`;
}
function jsonlFixture(entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-lane-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, entries.map(entry => JSON.stringify(entry) + '\n').join(''));
  return { sources: [{ jsonl_path: file, provider: 'codex' }], close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}
const agentItem = (text) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: { type: 'AgentMessage', id: text, content: [{ type: 'output_text', text }] } } });

test('a raw-v3 cursor answers cursor-expired and a raw-v4 cursor pages normally', () => {
  const fx = fixture(Array.from({ length: 6 }, (_, i) => `m${i}`));
  try {
    assert.equal(FAMILY, 'raw-v4');
    const page = read(fx, { direction: 'older' });
    assert.ok(page.olderCursor);
    const old = read(fx, { direction: 'older', cursor: mintCursor(page.olderCursor, 'raw-v3') });
    assert.equal(old.state, 'cursor-expired');
    assert.equal(read(fx, { direction: 'older', cursor: mintCursor(page.olderCursor, 'raw-v2') }).state, 'cursor-expired');
    const next = read(fx, { direction: 'older', cursor: page.olderCursor });
    assert.equal(next.state, 'ready');
    assert.equal(next.items.length, 1);
  } finally { fx.close(); }
});

test('sentinel rows around an oversized response_item appear exactly once paging older then newer, at two alignments', () => {
  for (const pad of [0, 4_001]) {
    const fx = jsonlFixture([{ type: 'session_meta', payload: { history_mode: 'paginated' } }, agentItem('SENT-A ' + 'p'.repeat(pad)),
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'big', output: 'B'.repeat(60 * 1024) } }, agentItem('SENT-Z')]);
    try {
      const options = { direction: 'older', maxRows: 2, maxBytes: 16384 };
      const older = []; let page = read(fx, options); let oldest = page;
      for (let n = 0; n < 50; n += 1) {
        older.unshift(...page.rows.map(plain));
        oldest = page;
        if (!page.olderCursor) break;
        page = read(fx, { ...options, cursor: page.olderCursor });
      }
      const newer = []; page = oldest;
      for (let n = 0; n < 50; n += 1) {
        newer.push(...page.rows.map(plain));
        if (!page.newerCursor) break;
        page = read(fx, { ...options, direction: 'newer', cursor: page.newerCursor });
      }
      for (const rows of [older, newer]) {
        assert.equal(rows.filter(row => row.includes('SENT-A')).length, 1, `pad ${pad}`);
        assert.equal(rows.filter(row => row.includes('SENT-Z')).length, 1, `pad ${pad}`);
        assert.ok(rows.every(row => !/B{20}/.test(row)), 'no row of the oversized record');
      }
    } finally { fx.close(); }
  }
});

// ---- a record the reader cannot read never ends paging ----
const sessionMetaPaginated = { type: 'session_meta', payload: { history_mode: 'paginated' } };
// A fixture whose lines are given as strings or objects, so a malformed line can sit among the records.
function lineFixture(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-unreadable-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line)) + '\n').join(''));
  return { sources: [{ jsonl_path: file, provider: 'codex' }], close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}
// Pages older to the start, then newer back to the tail; every page must be ready.
function walkBoth(fx, options) {
  const out = { older: [], newer: [], olderIds: [], newerIds: [], olderRaw: [] };
  // A row is one item fragment: the item id alone repeats for each wrapped row of one unit.
  const rowKey = item => `${item.id}#${item.fragmentStart}`;
  let page = read(fx, { ...options, direction: 'older' }); let oldest = page;
  for (let n = 0; n < 400; n += 1) {
    assert.equal(page.state, 'ready'); assert.equal(page.ok, true);
    out.older.unshift(...page.rows.map(plain)); out.olderIds.unshift(...page.items.map(rowKey)); out.olderRaw.unshift(...page.rows);
    oldest = page;
    if (!page.olderCursor) break;
    page = read(fx, { ...options, direction: 'older', cursor: page.olderCursor });
  }
  assert.ok(!oldest.olderCursor, 'older paging reached the start');
  page = oldest;
  for (let n = 0; n < 400; n += 1) {
    out.newer.push(...page.rows.map(plain)); out.newerIds.push(...page.items.map(rowKey));
    if (!page.newerCursor) break;
    page = read(fx, { ...options, direction: 'newer', cursor: page.newerCursor });
    assert.equal(page.state, 'ready'); assert.equal(page.ok, true);
  }
  return out;
}
const hiddenCompacted = (history, message = 'COMPACT-SUMMARY') => ({ type: 'compacted', payload: { message,
  replacement_history: Array.from({ length: history }, (_, i) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `h${i} ${'z'.repeat(80)}` }] })) } });
const once = (rows, needle) => rows.filter(row => row.includes(needle)).length;

test('an oversized compacted record with a 10,000-message replacement_history pages older then newer with no error and both sentinels once', () => {
  const big = lineFixture([sessionMetaPaginated, agentItem('SENT-A'), hiddenCompacted(10_000), agentItem('SENT-Z')]);
  const small = lineFixture([sessionMetaPaginated, agentItem('SENT-A'), hiddenCompacted(3), agentItem('SENT-Z')]);
  try {
    const options = { maxRows: 40, maxBytes: 16384, cols: 120 };
    const walked = walkBoth(big, options);
    for (const rows of [walked.older, walked.newer]) {
      assert.equal(once(rows, 'SENT-A'), 1); assert.equal(once(rows, 'SENT-Z'), 1);
      assert.equal(once(rows, 'h0 zzz'), 0, 'nothing of the replacement history is drawn');
      assert.equal(once(rows, 'COMPACT-SUMMARY'), 0, 'a compacted record draws nothing in the items lane (its ContextCompaction item draws the row)');
    }
    assert.deepEqual(walked.older, walked.newer);
    // The small record draws nothing either, so the two rollouts show the same rows.
    assert.deepEqual(walked.older, walkBoth(small, options).older);
  } finally { big.close(); small.close(); }
});

test('a legacy-lane oversized turn_context with 6,000 fields draws no row and does not end paging', () => {
  const context = { type: 'turn_context', payload: { type: 'turn_context', ...Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`field_${i}`, `value ${i} ${'y'.repeat(20)}`])) } };
  const fx = lineFixture([{ type: 'event_msg', payload: { type: 'agent_message', message: 'SENT-A' } }, context,
    { type: 'event_msg', payload: { type: 'agent_message', message: 'SENT-Z' } }]);
  try {
    const walked = walkBoth(fx, { maxRows: 40, maxBytes: 16384, cols: 120 });
    for (const rows of [walked.older, walked.newer]) {
      assert.deepEqual(rows.filter(row => row !== ''), ['• SENT-A', '• SENT-Z']);
    }
  } finally { fx.close(); }
});

test('an oversized drawn record over the field limit is one placeholder row at two alignments, with the sentinels once on both sides', () => {
  const big = { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 's', tool: 't',
    output: Array.from({ length: 3000 }, () => ({ type: 'input_text', text: 'x' })) } } };
  const exact = `· record not shown (${Math.ceil(Buffer.byteLength(JSON.stringify(big) + '\n') / 1024)} KB)`;
  for (const pad of [0, 4_001]) {
    const fx = lineFixture([sessionMetaPaginated, agentItem('SENT-A ' + 'p'.repeat(pad)), big, agentItem('SENT-Z')]);
    try {
      const walked = walkBoth(fx, { maxRows: 2, maxBytes: 16384, cols: 120 });
      for (const rows of [walked.older, walked.newer]) {
        assert.equal(once(rows, 'SENT-A'), 1, `pad ${pad}`); assert.equal(once(rows, 'SENT-Z'), 1, `pad ${pad}`);
        assert.equal(rows.filter(row => row === exact).length, 1, `pad ${pad}: one placeholder row`);
        assert.equal(once(rows, 'input_text'), 0);
      }
      assert.match(walked.olderRaw.find(row => plain(row) === exact), /^\u001b\[2m/, 'dim');
    } finally { fx.close(); }
  }
});

test('a malformed 50 KB record does not end paging (it draws nothing, as before)', () => {
  const broken = '{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","content":[{"type":"output_text","text":"' + 'm'.repeat(50_000);
  const fx = lineFixture([sessionMetaPaginated, agentItem('SENT-A'), broken, agentItem('SENT-Z')]);
  try {
    const walked = walkBoth(fx, { maxRows: 2, maxBytes: 16384, cols: 120 });
    for (const rows of [walked.older, walked.newer]) {
      assert.equal(once(rows, 'SENT-A'), 1); assert.equal(once(rows, 'SENT-Z'), 1); assert.equal(once(rows, 'mmmm'), 0);
    }
  } finally { fx.close(); }
});

test('300 records, every third oversized and one in ten malformed, page older and newer in pages of 40 rows with no error, no duplicate row and every sentinel once', () => {
  const sentinel = (i) => `S-${String(i).padStart(4, '0')}-END`;
  const lines = [sessionMetaPaginated];
  for (let i = 0; i < 300; i += 1) {
    if (i % 3 === 0) {
      const kind = (i / 3) % 3;
      if (kind === 0) lines.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', command: ['bash', '-lc', 'cat big'], formatted_output: `${'o'.repeat(40_000)}`, exit_code: 0 } } });
      else if (kind === 1) lines.push({ type: 'turn_context', payload: Object.fromEntries(Array.from({ length: 5000 }, (_, k) => [`f${k}`, k])) });
      else lines.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 's', tool: 't', output: Array.from({ length: 3000 }, () => ({ type: 'input_text', text: 'x' })) } } });
    } else if (i % 10 === 1) lines.push(`{"type":"event_msg","payload":{"type":"item_completed","item":{"malformed ${i}`);
    else lines.push(agentItem(sentinel(i)));
  }
  const fx = lineFixture(lines);
  try {
    const walked = walkBoth(fx, { maxRows: 40, maxBytes: 16384, cols: 120 });
    for (const [rows, ids] of [[walked.older, walked.olderIds], [walked.newer, walked.newerIds]]) {
      assert.equal(new Set(ids).size, ids.length, 'no duplicate row id');
      for (let i = 0; i < 300; i += 1) {
        if (i % 3 === 0 || i % 10 === 1) continue;
        assert.equal(once(rows, sentinel(i)), 1, sentinel(i));
      }
    }
    assert.ok(walked.older.some(row => /record not shown/.test(row)), 'the over-limit tool records drew placeholders');
  } finally { fx.close(); }
});

// ---- the items lane through the pager draws Codex's own cells ----
test('a full items-lane rollout pages as the exact row list, one blank row between cells and none for a hidden item', () => {
  const item = (value) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: value } });
  const records = [
    sessionMetaPaginated,
    item({ type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'please run it', text_elements: [] }, { type: 'skill', name: 'k', path: '/p' }] }),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'please run it' }] } },
    item({ type: 'AgentMessage', id: 'a', phase: 'commentary', content: [{ type: 'Text', text: 'Running two commands.' }] }),
    item({ type: 'CommandExecution', id: 'c1', command: ['/bin/zsh', '-lc', 'ls'], exit_code: 0, status: 'completed', formatted_output: 'a.txt\n' }),
    item({ type: 'Reasoning', id: 'r', summary_text: ['hidden'], raw_content: [] }),
    item({ type: 'CommandExecution', id: 'c2', command: ['/bin/zsh', '-lc', 'false'], exit_code: 2, status: 'failed', formatted_output: 'l1\nl2\nl3\nl4\nl5\n' }),
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: 'echo of the output' } },
    item({ type: 'McpToolCall', id: 'm', server: 'srv', tool: 'do', status: 'completed', result: { content: [{ type: 'text', text: 'done' }] } }),
  ];
  const expected = [
    '› please run it', '', '',
    '• Running two commands.', '',
    '• Ran ls', '  └ a.txt', '',
    '• Failed (exit 2) false', '  └ l3', '    l4', '    l5', '    + 2 lines (ctrl+t to expand)', '',
    '• Called srv.do', '  └ done', '    + Show details',
  ];
  const fx = lineFixture(records);
  try {
    const walked = walkBoth(fx, { maxRows: 100, maxBytes: 65536, cols: 80 });
    for (const rows of [walked.older, walked.newer]) {
      const trimmed = rows.slice(); while (trimmed.at(-1) === '') trimmed.pop();
      assert.deepEqual(trimmed, expected);
    }
    // narrower columns clip the rows instead of wrapping them
    const narrow = walkBoth(fx, { maxRows: 100, maxBytes: 65536, cols: 20 }).older.filter(row => row !== '');
    assert.ok(narrow.every(row => row.length <= 20), narrow.join('|'));
    assert.ok(narrow.includes('• Failed (exit 2) f…'), 'a clipped header ends in an ellipsis');
  } finally { fx.close(); }
});

// ---- a turn with a file change and its separator, through the pager ----
test('a turn (prompt, command, file change, reply, task_complete) pages as the exact row list in the request\'s offset; without the paginated marker it is the legacy rows', () => {
  const item = (value) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: value } });
  const doneAt = Date.UTC(2024, 0, 15, 7, 38) / 1000;
  const turn = [
    item({ type: 'UserMessage', id: 'u', content: [{ type: 'text', text: 'change a.txt', text_elements: [] }] }),
    item({ type: 'CommandExecution', id: 'c', command: ['/bin/zsh', '-lc', 'ls'], exit_code: 0, status: 'completed', formatted_output: 'a.txt\n' }),
    item({ type: 'FileChange', id: 'f', status: 'completed', changes: { '/work/proj/a.txt': { type: 'update', unified_diff: '@@ -1 +1 @@\n-one\n+two\n' }, '/elsewhere/b.txt': { type: 'add', content: 'b\n' } } }),
    item({ type: 'AgentMessage', id: 'a', phase: 'final_answer', content: [{ type: 'Text', text: 'Changed it.' }] }),
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', last_agent_message: 'Changed it.', completed_at: doneAt, duration_ms: 2_414_000 } },
  ];
  const expected = [
    '› change a.txt', '', '',
    '• Ran ls', '  └ a.txt', '',
    '• Edited 2 files (+2 -1)', '  └ /elsewhere/b.txt (+1 -0)', '    1 +b', '', '  └ a.txt (+1 -1)', '    1 -one', '    1 +two', '    + Show details', '',
    '• Changed it.', '',
    '  Worked for 40m 14s • 12:38 AM',
  ];
  const owned = lineFixture([{ type: 'session_meta', payload: { history_mode: 'paginated', cwd: '/work/proj' } }, ...turn]);
  const legacy = lineFixture([{ type: 'session_meta', payload: { cwd: '/work/proj' } }, ...turn]);
  try {
    const walked = walkBoth(owned, { maxRows: 100, maxBytes: 65536, cols: 80, tzOffsetMinutes: -420 });
    for (const rows of [walked.older, walked.newer]) {
      const trimmed = rows.slice(); while (trimmed.at(-1) === '') trimmed.pop();
      assert.deepEqual(trimmed, expected);
    }
    // the request's offset moves only the clock: +330 is 1:08 PM, and the default offset is UTC
    const at = (tzOffsetMinutes) => walkBoth(owned, { maxRows: 100, maxBytes: 65536, cols: 80, ...(tzOffsetMinutes === undefined ? {} : { tzOffsetMinutes }) }).older.filter(Boolean).at(-1);
    assert.equal(at(330), '  Worked for 40m 14s • 1:08 PM');
    assert.equal(at(), '  Worked for 40m 14s • 7:38 AM');
    // the rows are the same at any column count that does not wrap them, and a narrow one wraps the separator at its words
    assert.equal(walkBoth(owned, { maxRows: 100, maxBytes: 65536, cols: 24, tzOffsetMinutes: -420 }).older.filter(Boolean).slice(-2).join('|'), '  Worked for 40m 14s •|  12:38 AM');
    // no history_mode: today's legacy rows, no file change or separator row
    const legacyRows = walkBoth(legacy, { maxRows: 100, maxBytes: 65536, cols: 80, tzOffsetMinutes: -420 }).older;
    assert.ok(!legacyRows.some(row => /Edited|Worked for|Show details/.test(row)), legacyRows.join('|'));
    assert.deepEqual(legacyRows, walkBoth(legacy, { maxRows: 100, maxBytes: 65536, cols: 80 }).older, 'the offset changes nothing in the legacy lane');
  } finally { owned.close(); legacy.close(); }
});

// ---------------------------------------------------------------- prompt marks

const { historyPromptText } = require('../lib/history-prompt-marks');

const userRec = (message) => ({ type: 'event_msg', payload: { type: 'user_message', message } });
const agentRec = (message) => ({ type: 'event_msg', payload: { type: 'agent_message', message } });
const injectedRec = (text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const toolOutRec = (output) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c', output } });
function recordsFixture(records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-marks-'));
  const file = path.join(dir, 'marks.jsonl');
  fs.writeFileSync(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  return { sources: [{ jsonl_path: file, provider: 'codex' }], close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}
// Pages from the tail to the start. Returns the pages and each page's starting index in the concatenated rows.
function pageOlderToStart(fx, options = {}) {
  const pages = []; let cursor = '';
  for (let guard = 0; guard < 2000; guard += 1) {
    const page = read(fx, { direction: 'older', ...options, ...(cursor ? { cursor } : {}) });
    assert.equal(page.ok, true);
    pages.push(page);
    if (!page.olderCursor) break;
    cursor = page.olderCursor;
  }
  let end = pages.reduce((n, page) => n + page.rows.length, 0);
  const starts = pages.map((page) => { end -= page.rows.length; return end; });
  return { pages, starts, rows: pages.slice().reverse().flatMap((page) => page.rows) };
}
const BIG_ROWS = { maxRows: 500, maxBytes: 256 * 1024 };

test('prompts mark only the first row of human user units; injected context and tool results are not marks', () => {
  const fx = recordsFixture([
    injectedRec('<environment_context>\n<cwd>/x</cwd>\n</environment_context>'),
    injectedRec('# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>\nbe nice\n</INSTRUCTIONS>'),
    userRec('first prompt'),
    agentRec('answer one'),
    toolOutRec('tool says hi'),
    userRec('second\n\tprompt\u001b[31m red'),
    agentRec('answer two'),
  ]);
  try {
    const page = read(fx, { direction: 'older', ...BIG_ROWS });
    const rows = page.rows.map(plain);
    assert.ok(rows.some((row) => row.includes('environment_context')), 'the injected unit is drawn');
    assert.ok(rows.some((row) => row.includes('AGENTS.md instructions')), 'the AGENTS.md unit is drawn');
    assert.ok(rows.some((row) => row.includes('tool says hi')), 'the tool result is drawn');
    assert.deepEqual(page.prompts, [
      { row: rows.indexOf('› first prompt'), text: 'first prompt' },
      { row: rows.indexOf('› second'), text: 'second prompt red' },
    ]);
    for (const { row } of page.prompts) assert.ok(page.items[row].turnStart, 'a mark is a turn-start row');
    assert.equal(page.leadPrompt, null);
    assert.equal(page.leadPromptState, 'none', 'nothing precedes the first row: the stream start');
    // Additive: the three new keys are the only ones a v2 page gained.
    const { prompts, leadPrompt, leadPromptState, ...rest } = page;
    assert.deepEqual(Object.keys(rest).sort(), ['anchor', 'coverage', 'items', 'meta', 'newerCursor', 'ok', 'olderCursor', 'reachedSnapshotTail', 'reachedStart', 'rows', 'seekCursor', 'snapshot', 'source', 'state', 'version']);
    // The defaults of a response that carries no page.
    const missing = getRawCodexHistoryWindow([], { sessionId: 's', provider: 'codex', cursorSecret: secret });
    assert.deepEqual([missing.prompts, missing.leadPrompt, missing.leadPromptState], [[], null, 'unknown']);
  } finally { fx.close(); }
});

test('a page starting mid-turn takes leadPrompt from the loaded units with a numeric rowsAbove; a newer page whose prompt rows were never materialized reports rowsAbove null', () => {
  const fx = recordsFixture([
    userRec('p0'), agentRec('a0 line one\nline two'), userRec('p1'), agentRec('a1'), agentRec('a1 more'), userRec('p2'), agentRec('a2'),
  ]);
  try {
    const whole = read(fx, { direction: 'older', ...BIG_ROWS });
    const wholeMarks = whole.prompts;
    assert.deepEqual(wholeMarks.map((p) => p.text), ['p0', 'p1', 'p2']);
    for (const maxRows of [1, 2, 4, 7]) {
      const { pages, starts, rows } = pageOlderToStart(fx, { maxRows, maxBytes: 65536 });
      assert.deepEqual(rows, whole.rows);
      const seen = [];
      pages.forEach((page, k) => {
        page.prompts.forEach((p) => seen.push({ row: starts[k] + p.row, text: p.text }));
        const above = wholeMarks.filter((p) => p.row < starts[k]).at(-1);
        if (!above) { assert.deepEqual([page.leadPrompt, page.leadPromptState], [null, 'none'], `page ${k}`); return; }
        assert.equal(page.leadPromptState, 'found', `page ${k}`);
        assert.deepEqual(page.leadPrompt, { text: above.text, rowsAbove: starts[k] - above.row }, `maxRows ${maxRows} page ${k}`);
      });
      assert.deepEqual(seen.sort((a, b) => a.row - b.row), wholeMarks, 'every prompt is marked exactly once across pages');
    }
    // 'newer' from a cursor in the middle: the unit rows before the cursor are loaded as units but not as rows.
    const tail = read(fx, { direction: 'older', maxRows: 3, maxBytes: 65536 });
    const newer = read(fx, { direction: 'newer', maxRows: 3, maxBytes: 65536, cursor: tail.olderCursor });
    const at = whole.rows.findIndex((_, g) => newer.rows.every((row, i) => whole.rows[g + i] === row));
    const above = wholeMarks.filter((p) => p.row < at).at(-1);
    assert.ok(above, 'a prompt precedes the newer page');
    assert.equal(newer.leadPromptState, 'found');
    assert.equal(newer.leadPrompt.text, above.text);
    assert.equal(newer.leadPrompt.rowsAbove, null, 'the prompt row is not part of this response: rowsAbove is not guessed');
  } finally { fx.close(); }
});

test('a prompt in an earlier block is found by the bounded backward scan (rowsAbove null); reaching the stream start is none; shouldCancel is polled per scanned block', () => {
  const filler = (n) => Array.from({ length: n }, (_, i) => agentRec(`filler ${i} ${'z'.repeat(3000)}`));
  const withPrompt = recordsFixture([userRec('early prompt'), ...filler(40)]);
  const withoutPrompt = recordsFixture(filler(40));
  try {
    const polls = (fx) => { let calls = 0; const page = read(fx, { direction: 'older', maxRows: 3, shouldCancel: () => { calls += 1; return false; } }); return { page, calls }; };
    const found = polls(withPrompt);
    assert.equal(found.page.reachedStart, false);
    assert.deepEqual(found.page.prompts, []);
    assert.equal(found.page.leadPromptState, 'found');
    assert.deepEqual(found.page.leadPrompt, { text: 'early prompt', rowsAbove: null });
    const none = polls(withoutPrompt);
    assert.equal(none.page.leadPromptState, 'none');
    assert.equal(none.page.leadPrompt, null);
    // One poll at entry, then exactly one per block loaded: the request's own block plus every scanned block.
    const blocks = Math.ceil(fs.statSync(withoutPrompt.sources[0].jsonl_path).size / 32768);
    assert.ok(blocks >= 4, `fixture spans ${blocks} blocks`);
    assert.equal(none.calls, 1 + blocks, 'the scan to the stream start polls once per block');
    assert.equal(found.calls, 1 + blocks, 'the prompt sits in block 0: the scan walks down to it, one poll per block');
    // A cancel during the scan aborts the request.
    // (A fresh fixture: the two above are memoized, which is the point of the memo, so they would not scan again.)
    const cold = recordsFixture(filler(40));
    try {
      let calls = 0;
      assert.throws(() => read(cold, { direction: 'older', maxRows: 3, shouldCancel: () => { calls += 1; return calls > 3; } }), (e) => e.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
    } finally { cold.close(); }
  } finally { withPrompt.close(); withoutPrompt.close(); }
});

test('a >= 3 MiB non-user output between the prompt and the page start exhausts the 64-block scan budget: unknown', () => {
  const big = Array.from({ length: 64000 }, (_, i) => `line ${i} ${'o'.repeat(40)}`).join('\n');
  assert.ok(Buffer.byteLength(big) >= 3 * 1024 * 1024);
  const fx = recordsFixture([userRec('early prompt'), agentRec('a1'), toolOutRec(big), agentRec('late'), agentRec('later')]);
  try {
    let calls = 0;
    const page = read(fx, { direction: 'older', maxRows: 3, shouldCancel: () => { calls += 1; return false; } });
    assert.equal(page.ok, true);
    assert.deepEqual(page.rows.map(plain), ['', '• later', '']);
    assert.deepEqual(page.prompts, []);
    assert.equal(page.leadPrompt, null);
    assert.equal(page.leadPromptState, 'unknown');
    assert.ok(calls >= 64, `shouldCancel polled per scanned block (${calls})`);
  } finally { fx.close(); }
});

test('an oversized user prompt is marked once on its first fragment; pages inside it find that prompt by the scan', () => {
  const fx = recordsFixture([agentRec('before'), userRec(`BIGPROMPT ${'lorem ipsum '.repeat(9000)}`), agentRec('after')]);
  try {
    const { pages, rows } = pageOlderToStart(fx, { maxRows: 400, maxBytes: 256 * 1024 });
    assert.ok(pages.length >= 3, 'the prompt spans several pages');
    const marks = pages.flatMap((page) => page.prompts);
    assert.equal(marks.length, 1, 'only the fragment holding the prompt\'s first byte is a mark');
    assert.match(marks[0].text, /^BIGPROMPT lorem ipsum lorem/);
    assert.equal(marks[0].text.length, 512);
    const owner = pages.find((page) => page.prompts.length);
    assert.equal(plain(owner.rows[owner.prompts[0].row]).startsWith('BIGPROMPT'), true);
    assert.ok(rows.length > 400);
    // The newest page begins inside the prompt (continuation rows): its lead is the prompt, found by the scan.
    const newest = pages[0];
    assert.equal(newest.prompts.length, 0);
    assert.equal(newest.leadPromptState, 'found');
    assert.deepEqual(newest.leadPrompt, { text: marks[0].text, rowsAbove: null });
  } finally { fx.close(); }
});

test('prompt text never costs a row or fails a request under the smallest response budget; it degrades to the unknown defaults', () => {
  const fx = recordsFixture([userRec(`a${'́'.repeat(9000)}`)]);
  try {
    const pages = [];
    let cursor = '';
    for (let guard = 0; guard < 200; guard += 1) {
      const page = read(fx, { direction: 'older', maxRows: 200, maxBytes: 4096, ...(cursor ? { cursor } : {}) });
      assert.equal(page.ok, true, page.state);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096);
      assert.ok(page.rows.length > 0);
      pages.push(page);
      if (!page.olderCursor) break;
      cursor = page.olderCursor;
    }
    assert.ok(pages.length > 3);
    for (const page of pages) {
      assert.equal(page.leadPromptState === 'found', page.leadPrompt !== null);
      assert.ok(['found', 'unknown', 'none'].includes(page.leadPromptState));
    }
    assert.ok(pages.some((page) => page.leadPromptState === 'unknown' && page.leadPrompt === null), 'a page with no room for the lead text answers unknown');
    // The rows are the rows-only answer: the same text with the marks stripped by a roomy budget.
    const roomy = read(fx, { direction: 'older', maxRows: 500, maxBytes: 256 * 1024 });
    assert.equal(pages.slice().reverse().flatMap((page) => page.items.map((item) => item.content)).join(''), roomy.items.map((item) => item.content).join(''));
  } finally { fx.close(); }
});

test('consecutive pages inside one long turn reuse the memoized lead scan (strictly fewer bytes read, same lead); a changed fence never reuses a stale entry', () => {
  const filler = Array.from({ length: 40 }, (_, i) => agentRec(`filler ${i} ${'z'.repeat(3000)}`));
  const fx = recordsFixture([userRec('early prompt'), ...filler]);
  try {
    const first = read(fx, { direction: 'older', maxRows: 3 });
    assert.deepEqual(first.leadPrompt, { text: 'early prompt', rowsAbove: null });
    assert.ok(first.olderCursor);
    const second = read(fx, { direction: 'older', maxRows: 3, cursor: first.olderCursor });
    assert.deepEqual(second.leadPrompt, { text: 'early prompt', rowsAbove: null });
    assert.equal(second.leadPromptState, 'found');
    // Strictly fewer, and by the scan's whole cost (a few bytes fewer would only be the cursor-cached fence reads).
    assert.ok(second.meta.actualBytesRead < first.meta.actualBytesRead / 2,
      `the second page skips the scan (${second.meta.actualBytesRead} vs ${first.meta.actualBytesRead} bytes)`);
    // A deeper page (earlier blocks) is answered from the same memo.
    const deep = read(fx, { direction: 'older', maxRows: 300, maxBytes: 256 * 1024 });
    assert.equal(deep.leadPromptState === 'found' || deep.leadPromptState === 'none', true);

    // Same size, different bytes (and a new mtime/ctime): the fence changes, so the old answer must not be served.
    const file = fx.sources[0].jsonl_path;
    const before = fs.readFileSync(file, 'utf8');
    assert.ok(before.includes('early prompt'));
    fs.writeFileSync(file, before.replace('early prompt', 'EARLY PROMPT'));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    const rewritten = read(fx, { direction: 'older', maxRows: 3 });
    assert.deepEqual(rewritten.leadPrompt, { text: 'EARLY PROMPT', rowsAbove: null });
    assert.ok(rewritten.meta.actualBytesRead >= first.meta.actualBytesRead, 'a new fence re-scans');

    // An append moves the size fence: the lead is recomputed (not read from the older entry) and is unchanged.
    fs.appendFileSync(file, `${JSON.stringify(agentRec('appended'))}\n`);
    const appended = read(fx, { direction: 'older', maxRows: 3 });
    assert.deepEqual(appended.leadPrompt, { text: 'EARLY PROMPT', rowsAbove: null });
    assert.ok(appended.meta.actualBytesRead >= first.meta.actualBytesRead, 'an appended file re-scans');
  } finally { fx.close(); }
});

// ---- A run of hidden records longer than MAX_FILL_BLOCKS must not answer an empty page ----
// One world_state line is ~32 KiB — about one BLOCK_BYTES — and `raw-history-block.js` classifies
// world_state `non_display` in every lane, so a run of them is a run of blocks that draw no row.
// Visible record A-old precedes the run, visible record B-new follows it.
function hiddenRunFixture(hidden) {
  const line = (value) => JSON.stringify(value) + '\n';
  const text = line({ type: 'event_msg', payload: { type: 'user_message', message: 'A-old' } })
    + Array.from({ length: hidden }, () => line({ type: 'world_state', payload: { blob: 'x'.repeat(32_700) } })).join('')
    + line({ type: 'event_msg', payload: { type: 'user_message', message: 'B-new' } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-raw-pager-hidden-'));
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, text);
  return { sources: [{ jsonl_path: file, provider: 'codex' }], bytes: Buffer.byteLength(text), close() { fs.rmSync(dir, { recursive: true, force: true }); } };
}
// Pages `older` from the uncursored tail to the start, keeping EVERY page (an empty one included), with the
// cursor that requested it. Throws rather than hanging when the walk does not terminate.
function walkOlderPages(fx, options = {}) {
  const pages = []; let cursor = '';
  for (let guard = 0; guard < 5000; guard += 1) {
    const page = read(fx, { direction: 'older', ...options, ...(cursor ? { cursor } : {}) });
    pages.push({ page, cursor });
    if (!page.olderCursor) return pages;
    cursor = page.olderCursor;
  }
  throw new Error('walkOlderPages: paging did not terminate');
}
const PAGE_LIMITS = { maxRows: 50, maxBytes: 262144, cols: 80 };

test('a run of 40 hidden blocks (over MAX_FILL_BLOCKS, under the empty-run budget) answers no empty page and reaches both visible records', () => {
  const fx = hiddenRunFixture(40);
  try {
    assert.ok(fx.bytes > 16 * 32768 && fx.bytes < 256 * 32768, 'the hidden run is between the two block budgets');
    const pages = walkOlderPages(fx, PAGE_LIMITS);
    for (const [k, { page }] of pages.entries()) {
      assert.equal(page.ok, true, `page ${k} state ${page.state}`);
      assert.equal(page.state, 'ready', `page ${k}`);
      assert.notEqual(page.rows.length, 0, `page ${k} returned no row while a hidden run over MAX_FILL_BLOCKS lasted`);
    }
    const text = pages.slice().reverse().flatMap(({ page }) => page.rows.map(plain)).join('\n');
    assert.match(text, /A-old/, 'the record before the hidden run is reached');
    assert.match(text, /B-new/, 'the record after the hidden run is drawn');
  } finally { fx.close(); }
});

test('a run of 300 hidden blocks still terminates; only a page that spent the whole empty-run budget is empty, and it advances', () => {
  const fx = hiddenRunFixture(300);
  try {
    assert.ok(fx.bytes > 256 * 32768, 'the hidden run exhausts the empty-run budget');
    const pages = walkOlderPages(fx, PAGE_LIMITS);
    assert.ok(pages.length >= 2, 'the walk took more than one page');
    let empty = 0;
    for (const [k, { page, cursor }] of pages.entries()) {
      assert.equal(page.ok, true, `page ${k} state ${page.state}`);
      assert.equal(page.state, 'ready', `page ${k}`);
      if (page.rows.length) continue;
      empty += 1;
      assert.ok(page.meta.actualBytesRead >= 256 * 32768, `empty page ${k} must have spent the empty-run block budget (${page.meta.actualBytesRead} bytes)`);
      assert.ok(page.olderCursor, `empty page ${k} must still carry a cursor`);
      assert.notEqual(page.olderCursor, cursor || null, `empty page ${k} must advance past its request cursor`);
    }
    assert.ok(empty > 0, 'a run longer than the empty-run budget leaves the pages inside it empty');
    assert.equal(pages.at(-1).page.olderCursor, null, 'the walk reached the start');
    const text = pages.slice().reverse().flatMap(({ page }) => page.rows.map(plain)).join('\n');
    assert.match(text, /A-old/, 'the oldest record is still reached');
  } finally { fx.close(); }
});

test('MAX_EMPTY_RUN_BLOCKS is exported as 256, and a hidden run below both caps pages exactly as one wide page', () => {
  assert.equal(MAX_EMPTY_RUN_BLOCKS, 256);
  const fx = hiddenRunFixture(4);
  try {
    assert.ok(fx.bytes < 16 * 32768, 'the hidden run is below MAX_FILL_BLOCKS: no cap binds');
    const wide = read(fx, { direction: 'older', maxRows: 500, maxBytes: 262144, cols: 80 });
    const pages = walkOlderPages(fx, PAGE_LIMITS);
    assert.equal(pages.length, 1, 'a run below both caps is one page');
    assert.deepEqual(pages[0].page.rows.map(plain), wide.rows.map(plain), 'the paged rows are the wide page\'s rows');
    assert.ok(pages[0].page.rows.map(plain).includes('› A-old'));
    assert.ok(pages[0].page.rows.map(plain).includes('› B-new'));
    assert.equal(pages[0].page.reachedStart, true);
  } finally { fx.close(); }
});
