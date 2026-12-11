'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function functionSource(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = brace; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

test('revision maintenance frame analysis is capped to a small tail', () => {
  const source = functionSource('_codexRevisionMaintenanceFrameTail');
  const helper = new Function(`${source}; return _codexRevisionMaintenanceFrameTail;`)();
  const input = 'prefix' + 'x'.repeat(32 * 1024);
  assert.equal(helper(input).length, 16 * 1024);
  assert.equal(helper('small'), 'small');
});

test('state-sync revision maintenance uses only the bounded frame tail', () => {
  const source = functionSource('_scheduleCodexRevisionMaintenance');
  assert.match(source, /const boundedData = _codexRevisionMaintenanceFrameTail\(data\)/);
  assert.doesNotMatch(source, /\(s, data\)/, 'full state-sync frame must not reach maintenance leaves');
  for (const name of [
    'busy-prompt-mask',
    'composer-reflow-nudge',
    'submitted-prompt-reconcile',
    'busy-viewport-reconcile',
    'composer-cursor-repair',
    'provider-navigation-ack',
  ]) assert.match(source, new RegExp(`name: '${name}'`));
});

test('prompt-row reconciliation never executes inline from the QoS leaf', () => {
  const source = functionSource('_scheduleCodexSubmittedPromptRowReconcileForOutput');
  assert.doesNotMatch(source, /_reconcileCodexStaleSubmittedPromptRows\(/);
  assert.match(source, /_scheduleCodexSubmittedPromptRowReconcile\(/);
});

test('browser-QoS over-budget leaves report their operation name', () => {
  const setup = html.slice(
    html.indexOf('const _codexRevisionRepairScheduler'),
    html.indexOf('function _scheduleCodexRevisionMaintenance'),
  );
  assert.match(setup, /onOverBudget:/);
  assert.match(setup, /metadata\.label/);
});
