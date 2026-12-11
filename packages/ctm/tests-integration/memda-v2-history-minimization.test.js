'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildMemdaLlmContextMessages,
  PRIOR_ANSWER_HEADER,
  readMemdaCtmHistory,
} = require('../lib/memda-ctm-history');

test('Memda stored history and completed-turn context expose text only', (t) => {
  const oldFlag = process.env.CTM_CONVERSATION_V2_HISTORY;
  process.env.CTM_CONVERSATION_V2_HISTORY = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-memda-v2-history-'));
  const file = path.join(dir, 'session.jsonl');
  t.after(() => {
    if (oldFlag === undefined) delete process.env.CTM_CONVERSATION_V2_HISTORY;
    else process.env.CTM_CONVERSATION_V2_HISTORY = oldFlag;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(file, `${[
    { type: 'user', uuid: 'u1', content: 'VISIBLE_MEMDA_PROMPT', timestamp: '2026-08-11T10:00:00.000Z' },
    { type: 'tool_call', id: 'secret-call', tool: 'Shell_CANARY', args: { cmd: 'TOOL_INPUT_CANARY' } },
    { type: 'tool_result', id: 'secret-call', tool: 'Shell_CANARY', result: 'TOOL_RESULT_CANARY' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', content: 'VISIBLE_MEMDA_FINAL', timestamp: '2026-08-11T10:00:01.000Z' },
  ].map((row) => JSON.stringify(row)).join('\n')}\n`);

  const history = readMemdaCtmHistory(file);
  assert.deepEqual(history.map(({ role, kind, content }) => ({ role, kind, content })), [
    { role: 'user', kind: 'user_prompt', content: 'VISIBLE_MEMDA_PROMPT' },
    { role: 'assistant', kind: 'assistant_final', content: 'VISIBLE_MEMDA_FINAL' },
  ]);
  const context = buildMemdaLlmContextMessages(file);
  assert.deepEqual(context.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: 'VISIBLE_MEMDA_PROMPT' },
    { role: 'assistant', content: `${PRIOR_ANSWER_HEADER}VISIBLE_MEMDA_FINAL` },
  ]);
  for (const value of [history, context]) {
    const serialized = JSON.stringify(value);
    assert.equal(/secret-call|Shell_CANARY|TOOL_INPUT_CANARY|TOOL_RESULT_CANARY/.test(serialized), false);
    assert.equal(/tool_use|tool_result|toolCalls/.test(serialized), false);
  }
});
