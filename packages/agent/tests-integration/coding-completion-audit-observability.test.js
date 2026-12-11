'use strict';

// The completion audit must
// adjudicate every coding-lane turn and emit exactly one `completion_audit`
// journal event on every run, even for a read-only, no-edit, no-todo
// hand-back — the exact shape this fix produces. Before, this event
// never fires (0 events) because `auditFinalEditedAnswer` early-returned null
// for this turn shape.
//
// This test imports the event-name constant from its emitter
// (`coding/runtime-events.js`) rather than hardcoding the string literal —
// renaming the event breaks the import and fails loudly instead of the test
// passing vacuously against a typo'd string.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-completion-audit-observability-'));
const previousMemdaDataDir = process.env.MEMDA_DATA_DIR;

// CLAUDE.md test-hygiene rule: never set process.env at module top level -- set
// in before(), restore in after(). brain.js reads MEMDA_DATA_DIR at require()
// time and coding-orchestrator transitively loads brain.js, so the env write and
// both module requires happen inside before() (bound to these module-scope lets).
let runAgentLoop;
let COMPLETION_AUDIT_EVENT;

test.before(() => {
  process.env.MEMDA_DATA_DIR = dataDir;
  ({ runAgentLoop } = require('../coding-orchestrator'));
  ({ COMPLETION_AUDIT_EVENT } = require('../coding/runtime-events'));
});

test.after(() => {
  if (previousMemdaDataDir == null) delete process.env.MEMDA_DATA_DIR;
  else process.env.MEMDA_DATA_DIR = previousMemdaDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function noSnapshotCost() {
  return {
    async captureStepStart() { return { boundaryId: 'test-boundary' }; },
    async captureToolInput() { return null; },
    async captureStepFinish() { return { boundaryId: 'test-boundary', turnDiff: null }; },
  };
}

test('a read-only, no-edit, no-todo turn emits exactly one completion_audit event', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-completion-audit-observability-cwd-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  let streamCalls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      streamCalls += 1;
      // No tool calls, no edits, no todos — exactly the read-only hand-back
      // shape that used to early-return null and never adjudicate.
      yield { type: 'text_delta', data: { text: 'Four.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
    async chat() {
      throw new Error('read-only runs must not spawn a review thread');
    },
  };

  // "Hi" is deliberately content-free for extractRequirements() (see
  // isAnswerableRequirement/contentTokens in coding/completion-audit.js) — it
  // yields zero prompt-derived requirements, so combined with no todos this
  // is the exact "nothing to check" shape (applicable:false) that used to
  // early-return null.
  const progress = [];
  const result = await runAgentLoop('Hi', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 1,
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
    onProgress: (event) => progress.push(event),
  });

  assert.equal(result.success, true);
  assert.equal(streamCalls, 1);

  const auditEvents = progress.filter((event) => event.type === COMPLETION_AUDIT_EVENT);
  assert.equal(
    auditEvents.length,
    1,
    `expected exactly one ${COMPLETION_AUDIT_EVENT} event on the emitted spine, got ${auditEvents.length}`
  );

  const [auditEvent] = auditEvents;
  assert.equal(
    auditEvent.detail.applicable,
    false,
    'a read-only turn with no prompt-derived requirements and no todos has nothing to check — ' +
    'that must be expressed as applicable:false inside the verdict, not as a missing event'
  );
  assert.ok(auditEvent.detail.verdict, 'the event payload must carry the verdict object itself, not just its flags');
  assert.equal(auditEvent.detail.met, 0);
  assert.equal(auditEvent.detail.unproven, 0);
  assert.equal(auditEvent.detail.coverage, null, 'coverage stays null (per-item set/enumeration coverage)');
  assert.equal(
    Object.hasOwn(auditEvent.detail, 'softAccepted'),
    false,
    'durable audit facts must not expose the removed soft-accept completion authority',
  );
});

test('an edit turn with unmet prompt requirements also emits exactly one completion_audit event', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-completion-audit-observability-edit-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const target = path.join(cwd, 'notes.md');

  let streamCalls = 0;
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream() {
      streamCalls += 1;
      if (streamCalls === 1) {
        yield {
          type: 'tool_call',
          data: { id: 'write-1', name: 'write_file', input: { file_path: target, content: 'draft\n' } },
        };
        yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'text_delta', data: { text: 'Wrote the draft, did not run the tests you asked for.' } };
      yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
    },
    async chat() {
      throw new Error('this test does not exercise the review thread');
    },
  };

  const progress = [];
  await runAgentLoop('Write notes.md and run the tests to verify it.', {
    cwd,
    provider,
    model: 'fake',
    interactive: true,
    maxTurns: 2,
    reviewThread: false,
    permissionTimeoutMs: 0,
    headlessPolicy: 'allow',
    persistTranscript: false,
    snapshotService: noSnapshotCost(),
    onProgress: (event) => progress.push(event),
  });

  const auditEvents = progress.filter((event) => event.type === COMPLETION_AUDIT_EVENT);
  assert.equal(
    auditEvents.length,
    1,
    `expected exactly one ${COMPLETION_AUDIT_EVENT} event on the emitted spine, got ${auditEvents.length}`
  );
});
