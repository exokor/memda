'use strict';
const S = require('../state');
const testList = require('../parts/01-test-list');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



S.test('a sliced re-read deletes nothing before EOF, keeps its snapshot across a mid-way restart, and clears both tables at EOF', () => {
  const dir = testList.makeDir('ul-sliced-reread-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'eeeeeeee-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  const pad = (n) => 'pad '.repeat(n);

  const segmentA = [
    testList.claudeUser('u-a', 'the first task', '2026-10-20T12:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_a1', requestId: 'req_a1', ts: '2026-10-20T12:00:01.000Z', output: 11 }),
  ];
  // The post-rewrite bytes, padded so the file really is longer than one slice budget. With a
  // budget below the scanner's 1 MiB chunk, `scanLines` fetches the whole budget and stops at the
  // FIRST complete line after it -- one line per pass, which is exactly the sliced re-read.
  const rewritten = [
    testList.compactBoundary({ uuid: 'u-compact', promptId: 'p-compact', sessionId, ts: '2026-10-20T12:00:05.000Z' }),
    testList.claudeAssistant({ id: 'msg_pad', requestId: 'req_pad', ts: '2026-10-20T12:00:05.500Z', output: 2,
      content: [{ type: 'text', text: pad(400) }] }),
    testList.claudeUser('u-c', 'the second task', '2026-10-20T12:00:06.000Z'),
    testList.claudeAssistant({ id: 'msg_c1', requestId: 'req_c1', ts: '2026-10-20T12:00:07.000Z', output: 7,
      content: [{ type: 'text', text: pad(700) }] }),
    testList.claudeAssistant({ id: 'msg_pad2', requestId: 'req_pad2', ts: '2026-10-20T12:00:08.000Z', output: 2,
      content: [{ type: 'text', text: pad(800) }] }),
  ];

  testList.writeLines(main, [...segmentA, ...rewritten]);
  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  assert.equal(ingestor.ingestFile(main).done, true);
  assert.equal(testList.countCalls(store), 4);

  // The vendor rewrites the file (A is gone) and the re-read is SLICED.
  const vendorPath = path.join(dir, 'vendor.tmp');
  testList.writeLines(vendorPath, rewritten);
  fs.renameSync(vendorPath, main);
  const fileBytes = fs.readFileSync(main, 'utf8');
  assert.ok(fileBytes.length > 8192, 'the rewritten file is long enough to need several slices');

  const priorCount = () => store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n;
  const seenIds = () => store.db.prepare('SELECT vendor_id FROM usage_reread_seen ORDER BY vendor_id').all().map((row) => row.vendor_id);
  const promptRow = (id) => store.db.prepare('SELECT count(*) AS n FROM usage_prompts WHERE prompt_id = ?').get(id).n;

  // Walk the file one line per slice. Nothing is deleted while the pass has not reached EOF, and
  // the ids the slice observed accumulate in the scratch table.
  for (let i = 0; i < 4; i += 1) {
    const result = ingestor.ingestFile(main, { maxBytes: 1024 });
    assert.equal(result.done, false, `slice ${i + 1} stops before EOF`);
    assert.equal(testList.countCalls(store), 4, `slice ${i + 1} deletes no call`);
    assert.equal(promptRow('u-a'), 1, `slice ${i + 1} keeps A's prompt`);
    assert.ok(priorCount() > 0, `slice ${i + 1} has the whole-file snapshot`);
  }
  const abandoned = seenIds();
  assert.ok(abandoned.includes('msg_c1'), 'the abandoned attempt observed a mid-file id');
  assert.ok(abandoned.includes('u-c'), 'and the prompt after it');

  // A RESTART mid-way: the head bytes change under the pass, so the next call starts over at 0.
  // The observations of the abandoned attempt are dropped; the snapshot is kept (INSERT OR IGNORE).
  fs.writeFileSync(main, fileBytes.replace('that ran out of context', 'that ran out of context (rephrased)'));
  const restarted = ingestor.ingestFile(main, { maxBytes: 1024 });
  assert.equal(testList.countCalls(store), 4, 'the restart deletes nothing either');
  assert.ok(priorCount() > 0, 'the snapshot survives a restart');
  assert.ok(
    !seenIds().includes('msg_c1'),
    'an id only the abandoned attempt had reached can no longer license a delete',
  );
  assert.ok(!seenIds().includes('u-c'), 'nor can the abandoned prompt');
  assert.ok(restarted.done === false, 'the restarted pass is still only the first line');

  // Finish the pass the ordinary way: one unbounded call to EOF.
  const last = ingestor.ingestFile(main);
  assert.equal(last.done, true);

  // The end state is correct: A kept, C present exactly once, both scratch tables empty.
  assert.deepEqual(
    testList.callRows(store).map((row) => row.call_key).sort(),
    ['msg_a1', 'msg_c1', 'msg_pad', 'msg_pad2'].map((id) => `claude:${sessionId}::${id}`),
  );
  assert.equal(priorCount(), 0, 'the snapshot is cleared at EOF');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0, 'the observations are cleared at EOF');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompts WHERE prompt_id = ?').get('u-a').n, 1, "A's prompt survives the whole sequence");
});