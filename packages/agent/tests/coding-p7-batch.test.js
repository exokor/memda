'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseDuckDuckGoResults } = require('../tools/local-tools');
const { TaskTool, capResultForParent, PARENT_REPORT_CONTRACT, MAX_PARENT_OUTPUT_CHARS } = require('../coding/task-tool');

const DDG_FIXTURE = `
<div class="result results_links results_links_deep web-result ">
  <h2 class="result__title">
    <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Ftest.html&amp;rut=abc">Node.js <b>test runner</b> docs</a>
  </h2>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Ftest.html">The <b>node:test</b> module facilitates creating tests.</a>
</div>
<div class="result">
  <a class="result__a" href="https://example.com/direct">Direct link result</a>
  <a class="result__snippet" href="https://example.com/direct">Direct snippet</a>
</div>
`;

test('parseDuckDuckGoResults extracts titles, decoded URLs, and snippets', () => {
  const results = parseDuckDuckGoResults(DDG_FIXTURE, 8);
  assert.equal(results.length, 2);
  assert.equal(results[0].url, 'https://nodejs.org/api/test.html');
  assert.equal(results[0].title, 'Node.js test runner docs');
  assert.match(results[0].snippet, /node:test module facilitates/);
  assert.equal(results[1].url, 'https://example.com/direct');
});

test('parseDuckDuckGoResults respects max_results and tolerates junk html', () => {
  assert.equal(parseDuckDuckGoResults(DDG_FIXTURE, 1).length, 1);
  assert.deepEqual(parseDuckDuckGoResults('<html><body>nothing here</body></html>'), []);
  assert.deepEqual(parseDuckDuckGoResults(''), []);
});

test('capResultForParent truncates long child output with a narrowing hint', () => {
  const long = 'x'.repeat(MAX_PARENT_OUTPUT_CHARS + 5000);
  const capped = capResultForParent({ success: true, output: long });
  assert.equal(capped.outputTruncated, true);
  assert.ok(capped.output.length < long.length);
  assert.match(capped.output, /child output truncated: 5000 chars omitted/);
  // migration 97 removed the task ledger: there is no task_id to resume, so the
  // note must not point the parent at one.
  assert.match(capped.output, /ask the child for a narrower result/);
  assert.doesNotMatch(capped.output, /task_id/);

  const short = capResultForParent({ success: true, output: 'small' });
  assert.equal(short.output, 'small');
  assert.equal(short.outputTruncated, undefined);
});

test('task tool appends the parent report contract to the child prompt and caps output', async () => {
  let received = null;
  const tool = new TaskTool({
    runner: async ({ prompt }) => {
      received = prompt;
      return { success: true, output: 'y'.repeat(MAX_PARENT_OUTPUT_CHARS + 100) };
    },
  });
  const out = await tool.execute({ prompt: 'Explore the auth module', agent: 'explore' }, { sessionId: 'parent-1' });
  assert.ok(received.startsWith('Explore the auth module'));
  assert.ok(received.endsWith(PARENT_REPORT_CONTRACT));
  assert.equal(out.result.outputTruncated, true);
  assert.ok(out.result.output.length <= MAX_PARENT_OUTPUT_CHARS + 200);
});
