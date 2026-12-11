'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const brain = require('../brain.js');
const orchestrator = require('../coding-orchestrator');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');
const { CodingMiddleware } = require('../tools/coding-middleware');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

useTempMemdaSessionsDir();

let brainDir;
test.before(() => {
  brainDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-usage-events-')));
  // One clone of the shared schema template
  // instead of walking the full createTables()/migration ladder.
  cloneDb(brainDir, { name: 'brain.db' });
});
test.after(() => {
  try { brain.closeDb(true); } catch {}
  if (brainDir) fs.rmSync(brainDir, { recursive: true, force: true });
});

test('runAgentLoop records a prompt manifest and prompt_built runtime event', async () => {
  const records = [];
  let capturedRequest = null;
  // (coding-turn-budget-reserve.test.js, coding-orchestrator.js
  // resolveTurnAccounting) reserves one extra tool-less round AFTER a run's
  // `maxTurns` budgeted usable tool turns for the max-steps wrap-up directive —
  // the fix for an earlier defect where that directive stole the model's LAST
  // usable turn. Under
  // that (correct, currently-default) accounting, maxTurns: 1 means turnIndex 0
  // is a full tool turn and the wrap-up directive only appears on the SEPARATE
  // reserved turnIndex 1 round — which a single-call fake provider that ends
  // the run on turn 0 never reaches. This test isn't exercising that
  // turn-budget-reserve mechanism (coding-turn-budget-reserve.test.js already
  // covers it in depth) — it only wants a single-call fixture whose one and
  // only turn IS the last planned turn, i.e. the pre-reserve accounting
  // (`resolveTurnAccounting({ reserveOn: false })`: stripAt = turns - 1 = 0).
  // Opt out of the reserve for this run only, via the same env var
  // coding-orchestrator.js's `wrapupReserveEnabled` already reads.
  const prevReserveEnv = process.env.MEMDA_WRAPUP_RESERVE;
  process.env.MEMDA_WRAPUP_RESERVE = '0';
  const provider = {
    type: 'fake',
    async *chatStream(request) {
      capturedRequest = request;
      yield { type: 'text_delta', data: { text: 'done' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
    },
  };
  const transcript = {
    ensureSession() {},
    appendUserMessage() {},
    appendAssistantMessage() {},
    appendPart(record) {
      records.push(record);
    },
  };

  let result;
  try {
    result = await orchestrator.runAgentLoop('say hi', {
      cwd: process.cwd(),
      provider,
      model: 'fake-1',
      tools: [],
      maxTurns: 1,
      transcript,
      promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
      mcpClient: null,
      skillRunner: null,
    });
  } finally {
    if (prevReserveEnv === undefined) delete process.env.MEMDA_WRAPUP_RESERVE;
    else process.env.MEMDA_WRAPUP_RESERVE = prevReserveEnv;
  }

  assert.equal(result.success, true);
  assert.match(capturedRequest.messages[0].content, /^say hi\n/);
  assert.match(capturedRequest.messages[0].content, /last planned coding turn/);
  const manifestRecord = records.find((record) => record.partType === 'prompt_manifest');
  assert.ok(manifestRecord);
  assert.equal(manifestRecord.data.sections.some((section) => section.id === 'stable.system-prompt'), true);
  assert.equal(manifestRecord.data.sections.some((section) => section.id === 'dynamic.user-task'), true);
  assert.equal(Object.hasOwn(manifestRecord.data.sections[0], 'content'), false);

  const promptEvent = records.find((record) => record.partType === 'runtime_event' && record.data?.type === 'prompt_built');
  assert.ok(promptEvent);
  assert.equal(promptEvent.data.data.promptManifestId, manifestRecord.data.promptManifestId);
});

test('runAgentLoop stream tool execution records lifecycle runtime events', async () => {
  const records = [];
  const middleware = new CodingMiddleware();
  await middleware.registerTool('middleware_echo', {
    description: 'Echo a value',
    input_schema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    },
    execute: async (input) => ({ echoed: input.value }),
  });
  let calls = 0;
  const provider = {
    type: 'fake',
    async *chatStream() {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_call', data: { id: 'tc-echo', name: 'middleware_echo', input: { value: 'hello' } } };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
      } else {
        yield { type: 'text_delta', data: { text: 'done' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake' } };
      }
    },
  };

  const result = await orchestrator.runAgentLoop('call echo', {
    cwd: process.cwd(),
    provider,
    model: 'fake-1',
    tools: [],
    maxTurns: 3,
    middleware,
    transcript: {
      ensureSession() {},
      appendUserMessage() {},
      appendAssistantMessage() {},
      appendPart(record) {
        records.push(record);
      },
    },
    promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
    mcpClient: null,
    skillRunner: null,
  });

  assert.equal(result.success, true);
  assert.equal(result.output, 'done');
  const runtimeTypes = records
    .filter((record) => record.partType === 'runtime_event')
    .map((record) => record.data?.type || record.data?.name);
  assert.ok(runtimeTypes.includes('tool_requested'));
  assert.ok(runtimeTypes.includes('tool_started'));
  assert.ok(runtimeTypes.includes('tool_finished'));
});

test('runAgentLoop records coding usage ledger and runtime event without inventing zero cost', async () => {
  const sessionId = 'usage-events-recorded';
  const progress = [];
  const provider = {
    type: 'openai',
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'done' } };
      yield {
        type: 'finish',
        data: {
          stopReason: 'end_turn',
          usage: { input: 1000, output: 500 },
          model: 'gpt-unpriced-regression-model',
          provider: 'openai',
        },
      };
    },
  };

  const result = await orchestrator.runAgentLoop('say hi', {
    cwd: process.cwd(),
    provider,
    model: 'gpt-unpriced-regression-model',
    tools: [],
    maxTurns: 1,
    runSessionId: sessionId,
    persistTranscript: false,
    onProgress: (evt) => progress.push(evt),
    promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
    mcpClient: null,
    skillRunner: null,
  });

  assert.equal(result.success, true);
  assert.ok(progress.some((evt) => evt.type === 'model_call_usage_recorded'));

  const ledgerRows = brain.listModelUsageLedger({ source: 'memda.coding', sessionId });
  assert.equal(ledgerRows.length, 1);
  assert.equal(ledgerRows[0].cost_usd, null);
  assert.equal(ledgerRows[0].cost_source, 'missing_model_registry');

  const events = brain.listRuntimeEvents({ session_id: sessionId, event_type: 'model_call_usage_recorded' });
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'recorded');
  assert.equal(Object.hasOwn(events[0], 'summary'), false);
});

test('runAgentLoop records a missing usage event when provider omits usage', async () => {
  const sessionId = 'usage-events-missing';
  const progress = [];
  const provider = {
    type: 'openai',
    async *chatStream() {
      yield { type: 'text_delta', data: { text: 'done' } };
      yield {
        type: 'finish',
        data: {
          stopReason: 'end_turn',
          model: 'gpt-unpriced-regression-model',
          provider: 'openai',
        },
      };
    },
  };

  const result = await orchestrator.runAgentLoop('say hi', {
    cwd: process.cwd(),
    provider,
    model: 'gpt-unpriced-regression-model',
    tools: [],
    maxTurns: 1,
    runSessionId: sessionId,
    persistTranscript: false,
    onProgress: (evt) => progress.push(evt),
    promptCapabilities: { hints: {}, skills: [], mcp: { servers: [], tools: [] } },
    mcpClient: null,
    skillRunner: null,
  });

  assert.equal(result.success, true);
  const missingProgress = progress.find((evt) => evt.type === 'model_call_usage_missing');
  assert.ok(missingProgress);
  assert.equal(missingProgress.detail.reason, 'provider_response_missing_usage');
  assert.equal(brain.listModelUsageLedger({ source: 'memda.coding', sessionId }).length, 0);

  const events = brain.listRuntimeEvents({ session_id: sessionId, event_type: 'model_call_usage_missing' });
  assert.equal(events.length, 1);
  assert.equal(events[0].status, 'missing');
  assert.equal(Object.hasOwn(events[0], 'summary'), false);
});
