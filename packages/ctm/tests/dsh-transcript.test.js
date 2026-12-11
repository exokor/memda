'use strict';

// The writer half of the
// dsh transcript tests; the store half is tests-integration/dsh-conversation-ingest.test.js.
//
// CTM owns the dsh transcript: lib/acp/dsh-transcript.js appends one Claude-shaped JSONL row per flushed ACP
// update (and per user prompt) under <dataDir>/dsh-transcripts/<acpSessionId>.jsonl.
//
//   1. The golden ACP fixture replayed through the writer produces exactly the expected rows.
//   2. No code path in the writer or the create path unlinks, truncates or rewrites the file.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDshTranscriptWriter, DSH_TURN_INTERRUPTED_TEXT, findOpenDshTurn } = require('../lib/acp/dsh-transcript');

const FIXTURE_PATH = path.join(__dirname, 'fixtures/acp/dsh-0.2.1-rc.2-turn.jsonl');

const DSH_CWD = '/tmp/dsh-fixture/ws';
const DSH_SESSION = '5e556ee9-5e55-445a-8574-6e5dcc4c688d';

// --- suite 3: the golden fixture through the writer -----------

// The fixture's agent->client `session/update` notifications, in wire order — what the runtime hands
// the writer's onUpdate in a real turn (the "Source" column).
function fixtureUpdates() {
  return fs.readFileSync(FIXTURE_PATH, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((record) => record.dir === 'agent->client'
      && record.msg && record.msg.method === 'session/update')
    .map((record) => record.msg.params.update);
}

function writerFor(dir, { uuidPrefix = 'r', model = null } = {}) {
  let n = 0;
  const writer = createDshTranscriptWriter({
    dataDir: dir,
    acpSessionId: DSH_SESSION,
    cwd: DSH_CWD,
    now: () => '2026-10-29T12:00:00.000Z',
    uuid: () => `${uuidPrefix}${n += 1}`,
  });
  if (model) writer.setModel(model);
  return writer;
}

const readRows = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

describe('dsh transcript writer', () => {
  test('replaying the golden fixture produces exactly the expected rows', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const model = '["anthropic","deepseek-v4p1-flash"]';
      const writer = writerFor(dir, { model });
      for (const update of fixtureUpdates()) writer.onUpdate(update);
      writer.flush();
      await writer.whenIdle();

      const base = (uuid, parentUuid, rest) => ({
        provider: 'dsh',
        version: 'dsh-acp-jsonl-v1',
        sessionId: DSH_SESSION,
        uuid,
        parentUuid,
        cwd: DSH_CWD,
        timestamp: '2026-10-29T12:00:00.000Z',
        ...rest,
      });
      const assistantContent = (content) => ({ type: 'assistant', message: { id: content.id, role: 'assistant', model, content: content.parts } });
      assert.deepEqual(readRows(writer.path), [
        // The fixture's session/prompt (fixture line 5) is the call site; this suite covers the updates.
        base('r1', null, assistantContent({ id: '5e553873-5e55-444f-8f99-3d4e110be9d1', parts: [{ type: 'thinking', thinking: 'I should list files.' }] })),
        base('r2', 'r1', assistantContent({
          id: 'tool-toolu_1',
          parts: [{
            type: 'tool_use',
            id: 'toolu_1',
            name: 'bash',
            input: {
              command: 'touch /home/user/.cache/dsh-probe-marker.txt',
              description: 'create a file',
              sandbox_permissions: 'danger-full-access',
              justification: 'The probe needs a marker outside the workspace.',
            },
          }],
        })),
        base('r3', 'r2', {
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: '(no output)', is_error: false }],
          },
        }),
        base('r4', 'r3', assistantContent({ id: '5e553600-5e55-4cfd-8fd1-cb38e54933fe', parts: [{ type: 'text', text: 'done: 1 file' }] })),
      ]);
      // usage_update (fixture lines 7, 13) produced nothing: the row count above is the proof.
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ten agent_message_chunk deltas for one messageId collapse into ONE row', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const writer = writerFor(dir);
      writer.setModel('m-0');
      for (let i = 0; i < 10; i += 1) {
        writer.onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'msg-1', content: { type: 'text', text: `chunk${i}` } });
      }
      assert.equal(fs.existsSync(writer.path), false, 'nothing is written before the flush (turn end)');
      writer.flush();
      await writer.whenIdle();
      const rows = readRows(writer.path);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].message.content[0].text, 'chunk0chunk1chunk2chunk3chunk4chunk5chunk6chunk7chunk8chunk9');
      assert.equal(rows[0].message.id, 'msg-1');
      assert.equal(rows[0].message.model, 'm-0');
      assert.equal(rows[0].parentUuid, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a kind change flushes the open group; a failed tool_call_update is an is_error result', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const writer = writerFor(dir);
      writer.onUpdate({ sessionUpdate: 'agent_thought_chunk', messageId: 'th-1', content: { type: 'text', text: 'hmm' } });
      writer.onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'th-1', content: { type: 'text', text: 'hi' } });
      writer.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_2', status: 'in_progress' });
      writer.flush();
      await writer.whenIdle();
      let rows = readRows(writer.path);
      // The thought group flushed on the kind change and the text group on flush(); the in_progress
      // status is not a row.
      assert.deepEqual(rows.map((row) => row.message.content[0].type), ['thinking', 'text']);
      assert.deepEqual(rows.map((row) => row.message.id), ['th-1', 'th-1']);
      assert.equal(rows[1].parentUuid, rows[0].uuid);

      // A completed|failed tool_call_update is a user tool_result row, and a tool_call flushes an open
      // group first (the closed trigger list).
      writer.onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'msg-2', content: { type: 'text', text: 'before the tool' } });
      writer.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'toolu_2', title: 'bash', rawInput: { command: 'true' } });
      writer.onUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_2', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'boom' } }] });
      await writer.whenIdle();
      rows = readRows(writer.path).slice(2);
      assert.deepEqual(rows.map((row) => row.message.content[0].type), ['text', 'tool_use', 'tool_result']);
      assert.equal(rows[0].message.id, 'msg-2');
      assert.equal(rows[1].message.id, 'tool-toolu_2');
      assert.equal(rows[1].message.content[0].name, 'bash');
      assert.equal(rows[2].message.content[0].is_error, true);
      assert.equal(rows[2].message.content[0].content, 'boom');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a turn-failed / turn-interrupted row is assistant-shaped, and a user prompt flushes first', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const writer = writerFor(dir);
      writer.onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm-9', content: { type: 'text', text: 'partial' } });
      writer.appendTurnFailed('Insufficient Balance');
      writer.appendTurnInterrupted();
      writer.appendUserPrompt({ text: 'next', clientMessageId: 'cm-9' });
      writer.setModel('m-1');
      writer.onUpdate({ sessionUpdate: 'config_option_update', configId: 'model', value: '"x"' });
      writer.onUpdate({ sessionUpdate: 'usage_update', used: 1, size: 2 });
      await writer.whenIdle();
      const rows = readRows(writer.path);
      assert.deepEqual(rows.map((row) => row.type), ['assistant', 'assistant', 'assistant', 'user']);
      assert.equal(rows[1].isApiErrorMessage, true);
      assert.equal(rows[1].error, 'dsh_turn_failed');
      assert.equal(rows[1].message.role, 'assistant');
      assert.equal(rows[1].message.model, '<synthetic>');
      assert.equal(rows[1].message.content[0].text, 'API Error: Insufficient Balance');
      assert.equal(rows[2].isApiErrorMessage, true);
      assert.equal(rows[2].error, 'dsh_turn_interrupted');
      assert.equal(rows[2].message.role, 'assistant');
      assert.equal(rows[2].message.model, '<synthetic>');
      assert.equal(rows[2].message.content[0].text, DSH_TURN_INTERRUPTED_TEXT);
      assert.equal(rows[3].clientMessageId, 'cm-9');
      assert.equal(rows[3].message.content[0].text, 'next');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a writer that reopens an existing transcript chains onto its last row uuid', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const first = writerFor(dir);
      first.appendUserPrompt({ text: 'one' });
      await first.whenIdle();
      const lastUuid = readRows(first.path).at(-1).uuid;

      let n = 0;
      const second = createDshTranscriptWriter({
        dataDir: dir, acpSessionId: DSH_SESSION, cwd: DSH_CWD,
        now: () => '2026-10-29T13:00:00.000Z', uuid: () => `s${n += 1}`,
      });
      second.appendUserPrompt({ text: 'two' });
      await second.whenIdle();
      const rows = readRows(second.path);
      assert.equal(rows.length, 2);
      assert.equal(rows[1].parentUuid, lastUuid);
      assert.equal(rows[0].message.content[0].text, 'one', 'the earlier rows are untouched');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('50 rapid appends land on disk in call order (one serialized async chain)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const writer = writerFor(dir);
      // No await between the calls: every row is built synchronously (uuid assigned in call order) and
      // queued on the writer's single promise chain, so the file must come out in exactly this order.
      for (let i = 0; i < 50; i += 1) writer.appendUserPrompt({ text: `p${i}`, clientMessageId: `cm${i}` });
      await writer.whenIdle();
      const rows = readRows(writer.path);
      assert.equal(rows.length, 50);
      assert.deepEqual(rows.map((row) => row.message.content[0].text), Array.from({ length: 50 }, (_, i) => `p${i}`));
      assert.deepEqual(rows.map((row) => row.uuid), Array.from({ length: 50 }, (_, i) => `r${i + 1}`));
      assert.equal(rows[0].parentUuid, null);
      for (let i = 1; i < 50; i += 1) assert.equal(rows[i].parentUuid, rows[i - 1].uuid);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- suite 4: nothing is ever removed or truncated --------------------

describe('dsh transcript is append-only', () => {
  test('the writer only ever calls the promises API mkdir + appendFile on an injected fs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const calls = [];
      const spy = new Proxy(fs.promises, {
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (typeof value !== 'function') return value;
          return (...args) => {
            calls.push({ method: String(prop), args });
            return value.apply(target, args);
          };
        },
      });
      const writer = createDshTranscriptWriter({
        dataDir: dir, acpSessionId: DSH_SESSION, cwd: DSH_CWD,
        now: () => '2026-10-29T12:00:00.000Z', uuid: () => 'x1', fs: spy,
      });
      writer.appendUserPrompt({ text: 'a' });
      writer.onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'b' } });
      writer.flush();
      writer.appendTurnInterrupted();
      await writer.whenIdle();
      assert.deepEqual([...new Set(calls.map((call) => call.method))].sort(), ['appendFile', 'mkdir']);
      for (const call of calls.filter((c) => c.method === 'appendFile')) {
        assert.equal(call.args[0], writer.path);
        assert.match(call.args[1], /\n$/);
      }
      assert.equal(calls.filter((c) => c.method === 'mkdir').length, 1, 'the directory is created exactly once');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('each write is append-only: the earlier bytes stay a byte-identical prefix', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-writer-'));
    try {
      const writer = writerFor(dir);
      writer.appendUserPrompt({ text: 'first' });
      await writer.whenIdle();
      const afterFirst = fs.readFileSync(writer.path);
      writer.onUpdate({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'second' } });
      writer.flush();
      writer.appendTurnFailed('boom');
      await writer.whenIdle();
      const afterAll = fs.readFileSync(writer.path);
      assert.ok(afterAll.length > afterFirst.length);
      assert.equal(afterAll.subarray(0, afterFirst.length).toString(), afterFirst.toString());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('neither the writer nor the create path contains a remove/truncate/rewrite call', () => {
    const sources = [
      path.join(__dirname, '..', 'lib/acp/dsh-transcript.js'),
      path.join(__dirname, '..', 'lib/session-create/dsh-session.js'),
      path.join(__dirname, '..', 'lib/acp/dsh-session-runtime.js'),
      path.join(__dirname, '..', 'lib/structured-session-boot-sweep.js'),
    ];
    for (const file of sources) {
      const source = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(
        source,
        /\.(unlink|unlinkSync|rm|rmdir|rmdirSync|rmSync|truncate|truncateSync|rename|renameSync|writeFileSync|writeFile)\s*\(/,
        `${path.basename(file)} must never remove, truncate or rewrite a transcript`,
      );
    }
  });
});

// --- suite 5: the open-turn predicate and the interrupted row --

describe('dsh open-turn predicate and interrupted row', () => {
  test('the last turn-bearing row decides: a trailing user row is OPEN', () => {
    const open = findOpenDshTurn([
      { type: 'user', uuid: 'u1' },
      { type: 'assistant', uuid: 'a1' },
      { type: 'user', uuid: 'u2', clientMessageId: 'sub-9', timestamp: '2026-10-29T12:00:00.000Z' },
    ]);
    assert.deepEqual(open, { open: true, uuid: 'u2', clientMessageId: 'sub-9', timestamp: '2026-10-29T12:00:00.000Z' });
  });

  test('an assistant row after the user row closes the turn', () => {
    assert.equal(findOpenDshTurn([
      { type: 'user', uuid: 'u1' },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [] } },
    ]), null);
  });

  test('a legacy system row is terminal too (old transcripts stay un-sweepable twice)', () => {
    assert.equal(findOpenDshTurn([
      { type: 'user', uuid: 'u1' },
      { type: 'system', subtype: 'dsh_turn_interrupted', content: DSH_TURN_INTERRUPTED_TEXT },
    ]), null);
    assert.equal(findOpenDshTurn([
      { type: 'user', uuid: 'u1' },
      { type: 'system', subtype: 'dsh_turn_failed', content: 'Insufficient Balance' },
    ]), null);
  });

  test('raw JSON lines are accepted and a half-written tail line is skipped', () => {
    assert.deepEqual(findOpenDshTurn([
      JSON.stringify({ type: 'assistant', uuid: 'a1' }),
      JSON.stringify({ type: 'user', uuid: 'u2' }),
    ]), { open: true, uuid: 'u2', clientMessageId: null, timestamp: null });
    // The last line is a partial write: it is not a row, so the user row above it still decides.
    assert.equal(findOpenDshTurn([JSON.stringify({ type: 'user', uuid: 'u1' }), '{"type":"assis']).open, true);
    // …and a partial line after a terminal row cannot reopen a closed turn.
    assert.equal(findOpenDshTurn([JSON.stringify({ type: 'assistant', uuid: 'a1' }), '{"type":"us']), null);
  });

  test('an empty, missing or non-array input is not an open turn', () => {
    assert.equal(findOpenDshTurn([]), null);
    assert.equal(findOpenDshTurn(null), null);
    assert.equal(findOpenDshTurn(undefined), null);
    assert.equal(findOpenDshTurn('nope'), null);
    assert.equal(findOpenDshTurn([null, 7, {}]), null);
  });

  test('the sweep row is ONE interrupted row, appended after the open turn, and the file stays append-only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-sweep-row-'));
    try {
      const writer = writerFor(dir);
      writer.appendUserPrompt({ text: 'do the thing', clientMessageId: 'sub-1' });
      await writer.whenIdle();
      const before = fs.readFileSync(writer.path);

      const row = writer.appendTurnInterrupted();
      await writer.whenIdle();
      assert.equal(row.type, 'assistant');
      assert.equal(row.isApiErrorMessage, true);
      assert.equal(row.error, 'dsh_turn_interrupted');
      assert.equal(row.message.content[0].text, 'Turn interrupted by CTM restart');

      const after = fs.readFileSync(writer.path);
      assert.equal(after.subarray(0, before.length).toString(), before.toString(), 'append-only');
      const rows = readRows(writer.path);
      assert.equal(rows.filter((r) => r.error === 'dsh_turn_interrupted').length, 1);
      assert.equal(rows[rows.length - 1].type, 'assistant');
      assert.equal(rows[rows.length - 1].message.content[0].text, DSH_TURN_INTERRUPTED_TEXT);
      // The row it wrote is terminal: the predicate now reads closed (that is the idempotence).
      assert.equal(findOpenDshTurn(rows), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A failed / interrupted turn must RENDER in Conv -----------------

describe('dsh failed/interrupted turns render in both Conv lanes', () => {
  const store = require('../lib/transcript-store');
  const parser = require('../lib/jsonl-conversation-parser');

  test('both Conv lanes render the written failed and interrupted rows as assistant messages', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-render-'));
    try {
      const writer = writerFor(dir);
      writer.appendUserPrompt({ text: 'do the thing', clientMessageId: 'sub-1' });
      writer.appendTurnFailed('Insufficient Balance');
      writer.appendTurnInterrupted();
      await writer.whenIdle();

      const rows = readRows(writer.path);
      const content = fs.readFileSync(writer.path, 'utf8');

      // Lane 1 — lib/transcript-store.js's ingest lane, one row at a time.
      const ingest = rows.flatMap((row) => store.messagesFromEntry(row, 'claude', {}));
      const ingestAssistant = ingest.filter((message) => message.role === 'assistant');
      assert.deepEqual(
        ingestAssistant.map((message) => message.text),
        ['API Error: Insufficient Balance', DSH_TURN_INTERRUPTED_TEXT],
        'the ingest lane renders both failure rows as assistant messages',
      );

      // Lane 2 — lib/jsonl-conversation-parser.js's parser lane, over the raw file content.
      const parsed = [];
      parser._parseJsonlIntoMessages(content, parsed, {});
      const parsedAssistant = parsed.filter((message) => message.role === 'assistant');
      assert.deepEqual(
        parsedAssistant.map((message) => message.text),
        ['API Error: Insufficient Balance', DSH_TURN_INTERRUPTED_TEXT],
        'the parser lane renders both failure rows as assistant messages',
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('findOpenDshTurn reads closed after either new row, and still after an old system row', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dsh-terminal-'));
    try {
      const writer = writerFor(dir);
      writer.appendUserPrompt({ text: 'failed one' });
      writer.appendTurnFailed('Insufficient Balance');
      await writer.whenIdle();
      assert.equal(findOpenDshTurn(readRows(writer.path)), null, 'the failed-row shape is terminal');

      writer.appendUserPrompt({ text: 'interrupted one' });
      writer.appendTurnInterrupted();
      await writer.whenIdle();
      assert.equal(findOpenDshTurn(readRows(writer.path)), null, 'the interrupted-row shape is terminal');

      // An empty failure message still renders as a readable API-error line.
      writer.appendTurnFailed('');
      await writer.whenIdle();
      assert.equal(readRows(writer.path).at(-1).message.content[0].text, 'API Error: turn failed');

      // An old-shape `system` row already on disk stays terminal (backward compatibility).
      assert.equal(findOpenDshTurn([
        { type: 'user', uuid: 'u1' },
        { type: 'system', subtype: 'dsh_turn_interrupted', content: DSH_TURN_INTERRUPTED_TEXT },
      ]), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
