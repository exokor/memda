'use strict';

// Memda's stop and resume projections are deliberate allowlists, and they were dropping the
// diagnostic fields CTM already returns. `resolveWorkerStopResult` now carries terminal_status,
// process_stopped and repaired; `projectWorkerResumeResult` now carries indeterminate. The output
// schemas declare all four so a host validating structuredContent accepts the projected shapes.
//
// Nothing here talks to CTM: the stop client is a stub, and the projection functions are exercised
// directly.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { resolveWorkerStopResult } = require('../llm/worker-mcp-routing');
const { projectWorkerResumeResult } = require('../worker-resume-result');
const { WORKER_STOP_OUTPUT_SCHEMA, RESUME_WORKER_OUTPUT_SCHEMA } = require('../mcp-worker-schemas');

const stopClient = (body) => ({ stopWorker: async () => body });

/**
 * A minimal structural check against a declared output schema: every declared property present in
 * the payload matches one of the schema's declared types, and every `required` key is present. The
 * repo has no JSON-schema dependency in the test tree, and this is exactly the "does the declared
 * schema accept this projected shape" question.
 */
function assertSchemaAccepts(schema, payload, label) {
  for (const key of schema.required || []) {
    assert.ok(Object.hasOwn(payload, key), `${label}: required key ${key} is present`);
  }
  for (const [key, spec] of Object.entries(schema.properties || {})) {
    if (!Object.hasOwn(payload, key)) continue;
    const value = payload[key];
    const types = Array.isArray(spec.type) ? spec.type : [spec.type];
    const matches = types.some((type) => (type === 'null' ? value === null
      : type === 'integer' ? Number.isInteger(value)
      : type === 'array' ? Array.isArray(value)
      : type === 'object' ? (value !== null && typeof value === 'object')
      : typeof value === type));
    assert.ok(matches, `${label}: ${key}=${JSON.stringify(value)} matches declared type ${JSON.stringify(spec.type)}`);
    if (Array.isArray(spec.enum)) assert.ok(spec.enum.includes(value), `${label}: ${key} is in its enum`);
  }
}

// The exact already_terminal body CTM returns.
test('resolveWorkerStopResult relays terminal_status and process_stopped, and omits a null repaired', async () => {
  const out = await resolveWorkerStopResult(stopClient({
    accepted: false, code: 'already_terminal', status: 'terminal', generation: 1,
    terminal_status: 'report_ready', process_stopped: true, repaired: null,
  }), { ctm_session_id: 'w1' });
  assert.equal(out.accepted, false);
  assert.equal(out.code, 'already_terminal');
  assert.equal(out.process_stopped, true);
  assert.equal(out.terminal_status, 'report_ready');
  assert.equal(Object.hasOwn(out, 'repaired'), false, 'a null repaired leaves the key absent');
});

test('a string repaired is relayed verbatim', async () => {
  const out = await resolveWorkerStopResult(stopClient({
    accepted: false, code: 'already_terminal', status: 'terminal', generation: 1,
    terminal_status: 'report_ready', process_stopped: false, repaired: 'retired',
  }), { ctm_session_id: 'w1' });
  assert.equal(out.repaired, 'retired');
  assert.equal(out.process_stopped, false, 'process_stopped false is relayed, not dropped');
});

test('an undefined repaired also leaves the key absent; a non-string marker becomes true', async () => {
  const absent = await resolveWorkerStopResult(stopClient({
    accepted: true, code: '', status: 'stopping', generation: 2, terminal_status: 'exited', process_stopped: true,
  }), { ctm_session_id: 'w1' });
  assert.equal(Object.hasOwn(absent, 'repaired'), false);
  const marker = await resolveWorkerStopResult(stopClient({ accepted: true, repaired: true }), { ctm_session_id: 'w1' });
  assert.equal(marker.repaired, true);
});

test('a non-string terminal_status or non-boolean process_stopped is dropped, not coerced', async () => {
  const out = await resolveWorkerStopResult(stopClient({
    accepted: false, code: 'already_terminal', terminal_status: 42, process_stopped: 'yes',
  }), { ctm_session_id: 'w1' });
  assert.equal(Object.hasOwn(out, 'terminal_status'), false);
  assert.equal(Object.hasOwn(out, 'process_stopped'), false);
});

// projectWorkerResumeResult keeps indeterminate:true from a worker_exit_unknown body.
test('projectWorkerResumeResult keeps indeterminate from a worker_exit_unknown body', () => {
  const out = projectWorkerResumeResult({
    accepted: false, code: 'worker_exit_unknown', message: 'The prior worker exit is not confirmed.',
    ctm_session_id: 'w1', generation: 1, retryable: false, indeterminate: true,
  }, { ctmSessionId: 'w1' });
  assert.equal(out.indeterminate, true);
  assert.equal(out.code, 'worker_exit_unknown');
  assert.equal(out.retryable, false);
});

test('indeterminate is only relayed when it is a boolean, and its absence adds no key', () => {
  assert.equal(Object.hasOwn(projectWorkerResumeResult({ accepted: true }), 'indeterminate'), false);
  assert.equal(Object.hasOwn(projectWorkerResumeResult({ accepted: true, indeterminate: 'yes' }), 'indeterminate'), false);
  assert.equal(projectWorkerResumeResult({ accepted: true, indeterminate: false }).indeterminate, false);
});

// The output schema validates both projected shapes.
test('the stop output schema declares and accepts both projected shapes', async () => {
  for (const key of ['process_stopped', 'repaired', 'terminal_status']) {
    assert.ok(WORKER_STOP_OUTPUT_SCHEMA.properties[key], `stop outputSchema declares ${key}`);
  }
  const repaired = await resolveWorkerStopResult(stopClient({
    accepted: false, code: 'already_terminal', status: 'terminal', generation: 1,
    terminal_status: 'report_ready', process_stopped: true, repaired: 'retired',
  }), { ctm_session_id: 'w1' });
  const unrepaired = await resolveWorkerStopResult(stopClient({
    accepted: false, code: 'already_terminal', status: 'terminal', generation: 1,
    terminal_status: 'report_ready', process_stopped: true, repaired: null,
  }), { ctm_session_id: 'w1' });
  assertSchemaAccepts(WORKER_STOP_OUTPUT_SCHEMA, repaired, 'repaired shape');
  assertSchemaAccepts(WORKER_STOP_OUTPUT_SCHEMA, unrepaired, 'unrepaired shape');
});

test('the resume output schema declares and accepts the indeterminate shape', () => {
  assert.ok(RESUME_WORKER_OUTPUT_SCHEMA.properties.indeterminate, 'resume outputSchema declares indeterminate');
  const out = projectWorkerResumeResult({
    accepted: false, code: 'worker_exit_unknown', message: 'The prior worker exit is not confirmed.',
    ctm_session_id: 'w1', generation: 1, retryable: false, indeterminate: true,
  }, { ctmSessionId: 'w1' });
  assertSchemaAccepts(RESUME_WORKER_OUTPUT_SCHEMA, out, 'worker_exit_unknown shape');
});
