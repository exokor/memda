'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');
const { extractFunctionSource } = require('./helpers/source-slice');

function loadScheduler() {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const source = [
    html.match(/const STATUS_ORDER_MAX_DEFERRAL_MS\s*=\s*\d+\s*;/)?.[0] || '',
    'let _statusSensitiveRenderTimer = null;',
    'let _statusSensitiveRenderPendingAt = 0;',
    extractFunctionSource(html, 'activeTerminalOwnsInputFocus', { kind: 'function' }).text,
    extractFunctionSource(html, '_commitStatusSensitiveSessionListRender', { kind: 'function' }).text,
    extractFunctionSource(html, '_armStatusSensitiveSessionListRender', { kind: 'function' }).text,
    extractFunctionSource(html, 'scheduleInputSafeSessionListRender', { kind: 'function' }).text,
    extractFunctionSource(html, 'scheduleStatusSensitiveSessionListRender', { kind: 'function' }).text,
  ].join('\n');

  const timers = [];
  const calls = { refresh: 0, list: 0, tabs: 0 };
  const activeElement = {};
  let terminalFocused = true;
  let clock = 0;
  const context = {
    state: {
      activeTab: 'active',
      sessions: new Map([['active', { container: { contains: value => value === activeElement } }]]),
    },
    document: { activeElement },
    isTerminalFocusElement() { return terminalFocused; },
    Date: { now() { return clock; } },
    refreshSessionStatusTags(options) {
      calls.refresh += 1;
      assert.deepStrictEqual(
        { ...options },
        { suppressFullRender: true, allowGroupedClassUpdate: true },
      );
    },
    renderSessionList() { calls.list += 1; },
    renderTabs() { calls.tabs += 1; },
    setTimeout(callback, delay) {
      assert.strictEqual(delay, 1000);
      timers.push(callback);
      return timers.length;
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'dashboard-client#status-sensitive-render' });
  return {
    calls,
    context,
    runNextTimer() {
      const callback = timers.shift();
      assert.ok(callback, 'expected a deferred status render timer');
      callback();
    },
    setTerminalFocused(value) { terminalFocused = !!value; },
    advance(ms) { clock += ms; },
    timerCount() { return timers.length; },
  };
}

test('status changes patch badges but defer list ordering while terminal owns focus', () => {
  const scheduler = loadScheduler();

  scheduler.context.scheduleStatusSensitiveSessionListRender();
  assert.deepStrictEqual(scheduler.calls, { refresh: 1, list: 0, tabs: 0 });
  assert.strictEqual(scheduler.timerCount(), 1);

  scheduler.runNextTimer();
  assert.deepStrictEqual(scheduler.calls, { refresh: 1, list: 0, tabs: 0 });
  assert.strictEqual(scheduler.timerCount(), 1, 'focused retry remains coalesced to one timer');

  scheduler.setTerminalFocused(false);
  scheduler.runNextTimer();
  assert.deepStrictEqual(scheduler.calls, { refresh: 1, list: 1, tabs: 1 });
  assert.strictEqual(scheduler.timerCount(), 0);
});

test('activity ordering eventually converges during continuous terminal focus', () => {
  const scheduler = loadScheduler();
  scheduler.context.scheduleStatusSensitiveSessionListRender();
  scheduler.advance(5001);
  scheduler.runNextTimer();
  assert.deepStrictEqual(scheduler.calls, { refresh: 1, list: 1, tabs: 1 });
});

test('status changes rebuild immediately when terminal does not own focus', () => {
  const scheduler = loadScheduler();
  scheduler.setTerminalFocused(false);

  scheduler.context.scheduleStatusSensitiveSessionListRender();
  assert.deepStrictEqual(scheduler.calls, { refresh: 1, list: 1, tabs: 1 });
  assert.strictEqual(scheduler.timerCount(), 0);
});
