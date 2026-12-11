'use strict';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');

let dir;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-read-projections-'));
  brain.initDb(path.join(dir, 'brain.db'));
});

after(() => {
  try { brain.closeDb(true); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
});

// surface-redesign (migration 97): the `tasks` and `briefing_items` halves
// of this probe are deleted with their tables — `listTasks`/`getTask` and
// `listBriefingItems` no longer exist on brain.js, so neither projection has a
// live subject. The skill-execution and agent-exchange halves below are untouched
// by the drop and keep their coverage.
test('body-bearing list reads expose BASIC rows and removed tool payloads stay absent', () => {
  const db = brain.getDb();
  const skill = brain.insertSkill({ name: 'projection-skill' });
  const execution = brain.insertSkillExecution({
    skill_id: skill.id,
    status: 'success',
    tool_calls: JSON.stringify([{ tool: 'secret-call' }]),
    tool_results: JSON.stringify([{ result: 'secret-result' }]),
  });
  const executionMeta = brain.listSkillExecutions({
    skill_id: skill.id,
    view: 'meta',
  })[0];
  assert.equal(Object.hasOwn(executionMeta, 'tool_calls'), false);
  assert.equal(Object.hasOwn(executionMeta, 'tool_results'), false);
  const executionDetail = brain.getSkillExecution(execution.id);
  assert.equal(Object.hasOwn(executionDetail, 'tool_calls'), false);
  assert.equal(Object.hasOwn(executionDetail, 'tool_results'), false);

  db.prepare(`
    INSERT INTO agent_exchanges
      (id, direction, remote_agent_id, message_in, message_out)
    VALUES (?, 'inbound', 'remote', ?, ?)
  `).run('exchange-projection', 'i'.repeat(3000), 'o'.repeat(3000));
  const exchange = brain.listExchanges({ view: 'meta', limit: 10 })[0];
  assert.equal(exchange.message_in.length, 2048);
  assert.equal(exchange.message_out.length, 2048);
  assert.equal(exchange.truncated, 1);
});

test('high-volume list reads apply reviewed defaults and label every cut', () => {
  const db = brain.getDb();
  const insertChat = db.prepare(`
    INSERT INTO chat_messages (id, role, content, session_id, session_seq)
    VALUES (?, 'user', ?, 'bounded-chat', ?)
  `);
  const insertShadow = db.prepare(`
    INSERT INTO shadow_results (id, task_type, prompt, primary_response, shadow_response)
    VALUES (?, 'coding', ?, ?, ?)
  `);
  const insertBenchmark = db.prepare(`
    INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, response, run_config_json, eval_manifest_json)
    VALUES (?, 'bounded-run', 'coding', ?, 'test', 'test-model', ?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (let index = 0; index < 205; index += 1) {
      insertChat.run(`chat-${index}`, `message-${index}`, index);
      insertShadow.run(
        `shadow-${index}`,
        'private prompt',
        'private primary response',
        'private shadow response',
      );
    }
    for (let index = 0; index < 505; index += 1) {
      insertBenchmark.run(
        `benchmark-${index}`,
        `case-${index}`,
        'private prompt',
        'private response',
        '{"secret":true}',
        '{"secret":true}',
      );
    }
  })();

  const chat = brain.listChatMessages({ session_id: 'bounded-chat' });
  assert.equal(chat.length, 200);
  assert.equal(chat[0].truncated, true);
  assert.equal(chat[0].collection_truncated, true);
  assert.equal(Object.hasOwn(chat[0], 'projected_remaining'), false);

  const shadows = brain.getShadowResults({ view: 'meta' });
  assert.equal(shadows.length, 200);
  assert.equal(shadows[0].truncated, true);
  for (const field of ['prompt', 'primary_response', 'shadow_response', 'judge_reasoning']) {
    assert.equal(Object.hasOwn(shadows[0], field), false);
  }

  const benchmarks = brain.getBenchmarkResults({ view: 'meta' });
  assert.equal(benchmarks.length, 500);
  assert.equal(benchmarks[0].truncated, true);
  for (const field of ['prompt', 'response', 'run_config_json', 'eval_manifest_json']) {
    assert.equal(Object.hasOwn(benchmarks[0], field), false);
  }
});
