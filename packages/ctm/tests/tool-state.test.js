'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const ts = require('../public/js/tool-state');

test('tool-state: the full happy path tool_call -> running -> completed', () => {
  let s = ts.nextStatus('', { type: 'tool_call', id: 'a', tool: 'run_shell' });
  assert.equal(s, 'running');
  s = ts.nextStatus(s, { type: 'tool_result', id: 'a', summary: 'Completed run_shell' });
  assert.equal(s, 'completed');
  assert.ok(ts.isTerminal(s));
});

test('tool-state: permission gate goes running -> awaiting_permission -> running, distinct from running', () => {
  let s = ts.nextStatus('', { type: 'tool_call', id: 'a', tool: 'run_shell' });
  assert.equal(s, 'running');
  s = ts.nextStatus(s, { type: 'permission_request', toolCallId: 'a', tool: 'run_shell', permId: 'p1' });
  assert.equal(s, 'awaiting_permission');
  assert.ok(ts.isActive(s) && s !== 'running', 'awaiting is active but NOT running');
  // a stray tool_call while waiting must not knock it back to running
  assert.equal(ts.nextStatus(s, { type: 'tool_call', id: 'a', tool: 'run_shell' }), 'awaiting_permission');
  s = ts.nextStatus(s, { type: 'permission_resolved', toolCallId: 'a', decision: 'allow' });
  assert.equal(s, 'running');
});

test('tool-state: denied permission -> error', () => {
  let s = ts.nextStatus('awaiting_permission', { type: 'permission_resolved', decision: 'deny' });
  assert.equal(s, 'error');
});

test('tool-state: failures (error, failed flag, error status, Blocked/Failed summary) -> error', () => {
  assert.equal(ts.nextStatus('running', { type: 'tool_result', error: 'boom' }), 'error');
  assert.equal(ts.nextStatus('running', { type: 'tool_done', failed: true }), 'error');
  assert.equal(ts.nextStatus('running', { type: 'tool_result', status: 'error' }), 'error');
  assert.equal(ts.nextStatus('running', { type: 'tool_result', summary: 'Blocked run_shell' }), 'error');
  assert.equal(ts.nextStatus('running', { type: 'tool_result', summary: 'Completed run_shell' }), 'completed');
});

test('tool-state: non-lifecycle events return null (ignored for tool state)', () => {
  for (const type of ['thinking', 'skill_loaded', 'cancelled', 'usage', 'memda_service']) {
    assert.equal(ts.nextStatus('running', { type }), null, type + ' is not a tool-lifecycle event');
  }
});

test('tool-state: name extraction returns empty for a bare id-only event (phantom-kill signal)', () => {
  assert.equal(ts.toolEventName({ type: 'tool_call', id: 'x' }), '');
  assert.equal(ts.toolEventName({ type: 'tool_call', id: 'x', tool: 'read_file' }), 'read_file');
  assert.equal(ts.toolEventName({ name: 'edit_file' }), 'edit_file');
});

test('tool-state: id extraction covers every variant', () => {
  assert.equal(ts.toolEventId({ id: 'a' }), 'a');
  assert.equal(ts.toolEventId({ toolCallId: 'b' }), 'b');
  assert.equal(ts.toolEventId({ tool_call_id: 'c' }), 'c');
  assert.equal(ts.toolEventId({}), '');
});

test('tool-state: status maps into each projection vocabulary', () => {
  assert.equal(ts.toRegistryStatus('error'), 'failed');
  assert.equal(ts.toRegistryStatus('completed'), 'completed');
  assert.equal(ts.toRegistryStatus('awaiting_permission'), 'awaiting_permission');
  assert.equal(ts.toLegacyToolStatus('completed'), 'done');
  assert.equal(ts.toLegacyToolStatus('error'), 'error');
  assert.equal(ts.toLegacyToolStatus('running'), 'working');
  assert.equal(ts.toLegacyToolStatus('awaiting_permission'), 'awaiting_permission');
});

test('tool-state: labels are shared and command-aware for approvals', () => {
  assert.equal(ts.statusLabel('running', 'run_shell'), 'Running run_shell');
  assert.equal(ts.statusLabel('completed', 'read_file'), 'Completed read_file');
  assert.equal(ts.statusLabel('awaiting_permission', 'run_shell', 'du -sh x'), 'Awaiting approval: du -sh x');
  assert.equal(ts.statusLabel('awaiting_permission', 'run_shell'), 'Awaiting approval for run_shell');
});
