'use strict';

// The codex
// CLI-fallback lane now streams cli_fallback_tool/cli_fallback_notice/
// cli_fallback_message progress events (packages/agent/agent-runners/codex.js) instead of
// staying silent for the whole run. _memdaProgressTranscriptPart (server.js) must
// map all three so a reload doesn't lose them — see the sibling test
// (memda-progress-transcript-contract.test.js) for the source-slice pattern this
// follows (server.js's own `require`-time side effects are heavy; test the
// isolated function body via source text like that file already does).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { redactSecrets } = require('../lib/redact-secrets');

const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n' + fs.readFileSync(path.join(__dirname, '../lib', 'memda-row-history.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/") /* shard S16: moved Memda row-history cluster */;
const start = source.indexOf('function _memdaProgressTranscriptPart(event)');
// shard S16: _memdaProgressTranscriptPart is the LAST declaration of the appended
// memda-row-history module, so there is no following `\nfunction ` anchor -- slice to the end.
const rawEnd = source.indexOf('\nfunction ', start + 20);
const helper = source.slice(start, rawEnd === -1 ? undefined : rawEnd);

// Security follow-up: _memdaProgressTranscriptPart calls the
// real redactSecrets (module-scope require in server.js) — inject the actual
// implementation into the sandbox rather than re-deriving it, so this test
// exercises the SAME scrub the running code path uses.
function loadTranscriptPartHelper() {
  const sandbox = { redactSecrets, String, Boolean, module: {} };
  vm.createContext(sandbox);
  vm.runInContext(`${helper}\nmodule.exports = _memdaProgressTranscriptPart;`, sandbox);
  return sandbox.module.exports;
}

test('progress mirror maps cli_fallback_tool onto the existing tool_call/tool_result partTypes', () => {
  assert.match(helper, /event\.type === 'cli_fallback_tool'/);
  assert.match(helper, /partType:\s*'tool_call'/);
  assert.match(helper, /partType:\s*'tool_result'/);
});

test('progress mirror maps cli_fallback_notice and cli_fallback_message onto the existing status partType', () => {
  assert.match(helper, /event\.type === 'cli_fallback_notice'/);
  assert.match(helper, /event\.type === 'cli_fallback_message'/);
  const noticeIdx = helper.indexOf("event.type === 'cli_fallback_notice'");
  const messageIdx = helper.indexOf("event.type === 'cli_fallback_message'");
  assert.ok(noticeIdx > -1 && messageIdx > -1);
  assert.match(helper.slice(noticeIdx, noticeIdx + 400), /partType:\s*'status'/);
  assert.match(helper.slice(messageIdx, messageIdx + 400), /partType:\s*'status'/);
});

// Security follow-up: a background security review
// flagged raw CLI stdout/stderr reaching the durable transcript unscrubbed —
// a "Reconnecting..." notice, a tool's captured output, or the final
// agent_message text can all echo a credential straight from the CLI's own
// error/output text. All three narration sinks must redact before persisting.
test('security: a cli_fallback_notice message with a planted Bearer token is persisted redacted', () => {
  const fn = loadTranscriptPartHelper();
  const part = fn({
    type: 'cli_fallback_notice',
    message: 'Reconnecting... 2/5 (unexpected status 401 Unauthorized: Bearer plantedtoken1234567890abcdef)',
    phase: 'executing',
  });
  assert.equal(part.partType, 'status');
  assert.ok(!part.data.message.includes('plantedtoken1234567890abcdef'), `token leaked: ${part.data.message}`);
  assert.match(part.data.message, /\[REDACTED\]/);
});

test('security: a cli_fallback_message text with a planted secret key is persisted redacted', () => {
  const fn = loadTranscriptPartHelper();
  const part = fn({
    type: 'cli_fallback_message',
    text: 'Done. Used key sk-fake-planted-secret-abcdefghijklmnop to authenticate.',
    phase: 'executing',
  });
  assert.equal(part.partType, 'status');
  assert.ok(!part.data.message.includes('sk-fake-planted-secret-abcdefghijklmnop'));
});

test('security: a cli_fallback_tool completed result with a planted secret is persisted redacted', () => {
  const fn = loadTranscriptPartHelper();
  const part = fn({
    type: 'cli_fallback_tool',
    toolCall: {
      id: 't1',
      name: 'shell',
      status: 'completed',
      result: { output: 'curl -H "Authorization: Bearer testtokentesttoken" https://api' },
    },
  });
  assert.equal(part.partType, 'tool_result');
  assert.ok(!part.data.result.includes('testtokentesttoken'));
});
