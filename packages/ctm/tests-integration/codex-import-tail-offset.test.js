'use strict';
// Regression: incremental Codex import must STREAM the new tail from a byte offset, never read the
// whole delta in one fs.read. A delta larger than INT32_MAX makes _readFileRange pass an
// out-of-range length to fs.read, tripping V8's `args[3]->IsInt32()` native assertion, which aborts
// the CTM process uncatchably. The fix: parseCodexJsonlFileIntoMessagesAsync reads in
// bounded 1 MiB chunks line-by-line, and now accepts a startOffset so the tail read begins at the
// previously-imported file size instead of byte 0. Bounded per-read length ⇒ Int32 never overflows;
// line-by-line ⇒ V8's ~512 MiB string cap never hit; for ANY delta size.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseCodexJsonlFileIntoMessagesAsync } = require('../lib/session-history');

const META = { timestamp: '2026-05-13T10:00:00Z', type: 'session_meta', payload: { id: 'tail-offset-thread', cwd: '/tmp/p', model: 'gpt-5.5', git_branch: 'main', timestamp: '2026-05-13T10:00:00Z' } };
const user = (text, ts) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } });
const assistant = (text, ts) => ({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });

function writeJsonl(rows) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tail-')), 'rollout.jsonl');
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function textsOf(messages) {
  return messages.map(m => (m.text || m.content || '')).join('\n');
}

test('startOffset streams ONLY the tail after the offset (incremental import)', async () => {
  // Head = meta + first turn (already imported); tail = second turn (new bytes).
  const head = [META, user('FIRST-USER', '2026-05-13T10:00:01Z'), assistant('FIRST-ASSISTANT', '2026-05-13T10:00:02Z')];
  const tail = [user('SECOND-USER', '2026-05-13T10:00:03Z'), assistant('SECOND-ASSISTANT', '2026-05-13T10:00:04Z')];
  const file = writeJsonl(head.concat(tail));

  // Byte offset where the tail begins = size of the head lines (incl. trailing newline) — a line boundary.
  const headBytes = Buffer.byteLength(head.map(r => JSON.stringify(r)).join('\n') + '\n');

  const messages = [];
  const res = await parseCodexJsonlFileIntoMessagesAsync(file, messages, { startOffset: headBytes });

  const joined = textsOf(messages);
  assert.ok(joined.includes('SECOND-USER'), 'tail user message parsed');
  assert.ok(joined.includes('SECOND-ASSISTANT'), 'tail assistant message parsed');
  assert.ok(!joined.includes('FIRST-USER'), 'head (pre-offset) must NOT be re-parsed');
  assert.ok(!joined.includes('FIRST-ASSISTANT'), 'head (pre-offset) must NOT be re-parsed');
  // Resume accounting: complete bytes consumed in this pass == the tail byte length, so the caller
  // advances stored file_size to EOF and the scan converges (no re-read storm, no crash loop).
  const tailBytes = Buffer.byteLength(tail.map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.strictEqual(res.completeBytesRead, tailBytes, 'completeBytesRead == tail byte length');
});

test('startOffset spanning multiple read chunks parses the whole tail (bounded per-read)', async () => {
  // Force the chunked-read loop with a tiny chunkSize; a real >2 GiB delta would crash a single
  // fs.read, but the chunk loop reads buf.length (<< INT32_MAX) at a time, so size is irrelevant.
  const head = [META, user('HEAD', '2026-05-13T10:00:01Z')];
  const tailRows = [];
  for (let i = 0; i < 50; i++) tailRows.push(user('TAIL-' + i + '-' + 'x'.repeat(40), '2026-05-13T10:01:' + String(i).padStart(2, '0') + 'Z'));
  const file = writeJsonl(head.concat(tailRows));
  const headBytes = Buffer.byteLength(head.map(r => JSON.stringify(r)).join('\n') + '\n');

  const messages = [];
  await parseCodexJsonlFileIntoMessagesAsync(file, messages, { startOffset: headBytes, chunkSize: 64 });

  const joined = textsOf(messages);
  assert.ok(!joined.includes('"HEAD"') && !joined.includes('>HEAD'), 'head not re-read');
  for (let i = 0; i < 50; i++) assert.ok(joined.includes('TAIL-' + i + '-'), 'tail row ' + i + ' parsed across chunks');
});

test('startOffset at/after EOF reads nothing and does not throw', async () => {
  const file = writeJsonl([META, user('ONLY', '2026-05-13T10:00:01Z')]);
  const size = fs.statSync(file).size;
  const messages = [];
  const res = await parseCodexJsonlFileIntoMessagesAsync(file, messages, { startOffset: size + 10 });
  assert.strictEqual(messages.length, 0, 'no messages past EOF');
  assert.strictEqual(res.bytesRead, 0, 'no bytes read past EOF');
});
