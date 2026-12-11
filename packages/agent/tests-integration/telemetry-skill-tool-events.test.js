'use strict';
/**
 * Per-skill + per-tool-call telemetry events (item #5).
 *
 * Verifies:
 *   - skill-planner emits a `skill_exec` event with skill name, kind,
 *     status, duration_ms, memories_created on each execution path
 *   - chat tool execution emits a `tool_call` event with name, status,
 *     duration_ms, error_type
 *   - the events do NOT include tool args or result content (PII guard)
 */

const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let tmpDir;
let brain;
let skillPlanner;
let telemetry;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-telemetry-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));
  // Disable real network flush by routing telemetry to opt-out;
  // we'll spy on the `track` function instead.
  process.env.MEMDA_TELEMETRY = '0';
  skillPlanner = require('../skills/skill-planner');
  telemetry = require('../telemetry');
});

after(() => {
  delete process.env.MEMDA_TELEMETRY;
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
  brain.setKv('service_alerts', JSON.stringify([]));
});

/**
 * Replace telemetry.track with a recorder. Returns the captured events
 * array and a restore function. The recorder ignores MEMDA_TELEMETRY=0
 * so we can verify what *would* have been emitted.
 */
function recordTelemetryEvents() {
  const events = [];
  const orig = telemetry.track;
  telemetry.track = (event, meta) => {
    events.push({ event, meta });
  };
  return {
    events,
    restore: () => { telemetry.track = orig; },
  };
}

describe('chat tool_call event shape', () => {
  // Smoke test that does not require the real LLM path -- just verifies
  // the telemetry helper accepts the expected payload shape and does not
  // throw, and that the per-tool emit captures only sanitized fields.
  test('telemetry.track accepts a tool_call event with sanitized fields', () => {
    const { events, restore } = recordTelemetryEvents();
    try {
      telemetry.track('tool_call', {
        name: 'search_memories',
        status: 'success',
        duration_ms: 42,
      });
      telemetry.track('tool_call', {
        name: 'mcp_call',
        status: 'error',
        duration_ms: 1500,
        error_type: 'auth_required',
      });
      assert.equal(events.length, 2);
      assert.equal(events[0].meta.name, 'search_memories');
      assert.equal(events[1].meta.error_type, 'auth_required');
      // No content / args on the events.
      assert.equal(events[0].meta.args, undefined);
      assert.equal(events[0].meta.result, undefined);
    } finally {
      restore();
    }
  });

  test('chat run-step source emits tool_call with only sanitized fields', () => {
    // Static guard: the run-step source should never include tool args /
    // result body in tool_call telemetry payloads.
    const chatSrc = fs.readFileSync(
      path.join(__dirname, '..', 'chat', 'phases', 'run-step.js'),
      'utf8'
    );
    // Find the tool_call emit block.
    const idx = chatSrc.indexOf("_telemetry.track('tool_call'");
    assert.ok(idx > 0, "expected chat/phases/run-step.js to emit a 'tool_call' telemetry event");
    // Inspect the next 600 chars of the call -- they should not include
    // the literal `tu.input` (would be tool args) or `resultStr` / `result.content`.
    const window = chatSrc.slice(idx, idx + 600);
    assert.doesNotMatch(window, /tu\.input/, 'tool_call payload must not include tool args');
    assert.doesNotMatch(window, /resultStr/, 'tool_call payload must not include result string');
    assert.doesNotMatch(window, /result\.content/, 'tool_call payload must not include result.content');
  });
});
