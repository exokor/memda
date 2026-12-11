'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));

function sourceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing source range ${startMarker}`);
  return html.slice(start, end);
}

const composerDeferralSource = [
  html.match(/const CODEX_COMPOSER_WRITER_RETRY_MIN_MS\s*=\s*\d+\s*;/)?.[0] || '',
  html.match(/const CODEX_COMPOSER_ACTIVE_BURST_MS\s*=\s*\d+\s*;/)?.[0] || '',
  ...[
    '_codexComposerWriterOrBurstActive',
    '_subscribeTerminalWriterFlushCompletion',
    '_notifyTerminalWriterFlushCompletion',
    '_deferCodexWriterMaintenance',
    '_deferCodexComposerMaintenanceForWriter',
    '_codexBackgroundReconcileWriterActive',
    '_deferCodexBackgroundReconcileForWriter',
  ].map(name => extractFunctionSource(html, name, { kind: 'function' }).text),
].join('\n');

function loadDeferralHarness() {
  const timers = [];
  const retries = [];
  const context = {
    window: { CTM_STREAM_CHROME_COALESCE: '1' },
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout() {},
    _streamChromeCoalesceEnabled: () => true,
    _maybeRecoverClaudeStaleWidthRender: () => false,
    _maybeRecoverIdleTerminalRender: () => false,
  };
  vm.createContext(context);
  vm.runInContext(
    `${composerDeferralSource}
    this.api = {
      defer: _deferCodexComposerMaintenanceForWriter,
      notify: _notifyTerminalWriterFlushCompletion,
      subscribe: _subscribeTerminalWriterFlushCompletion,
    };`,
    context,
    { filename: indexPath },
  );
  return { api: context.api, timers, retries };
}

function loadBackgroundDeferralHarness() {
  const timers = [];
  const context = {
    window: { CTM_STREAM_CHROME_COALESCE: '1' },
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout() {},
    _streamChromeCoalesceEnabled: () => true,
    _maybeRecoverClaudeStaleWidthRender: () => false,
    _maybeRecoverIdleTerminalRender: () => false,
  };
  vm.createContext(context);
  vm.runInContext(
    `${composerDeferralSource}
    this.api = {
      defer: _deferCodexBackgroundReconcileForWriter,
      notify: _notifyTerminalWriterFlushCompletion,
    };`,
    context,
    { filename: indexPath },
  );
  return { api: context.api, timers };
}

test('active writer composer maintenance backs off and resumes on flush completion', () => {
  const { api, timers } = loadDeferralHarness();
  const session = {
    writer: { scheduled: true, _chunking: false, queue: 'pending' },
  };
  let retries = 0;

  assert.equal(api.defer(session, () => { retries += 1; }, 'input'), true);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].delay >= 150, `retry delay was ${timers[0].delay}ms`);

  api.notify(session, 'flush-complete');
  assert.equal(retries, 1, 'flush completion resumes maintenance promptly');
  timers[0].fn();
  assert.equal(retries, 1, 'fallback timer is cancelled or generation-guarded');
});

test('flush completion subscribers are one-shot and do not lose multiple obligations', () => {
  const { api } = loadDeferralHarness();
  const session = { writer: {} };
  let first = 0;
  let second = 0;
  api.subscribe(session, () => { first += 1; });
  api.subscribe(session, () => { second += 1; });

  api.notify(session, 'complete');
  api.notify(session, 'duplicate');

  assert.equal(first, 1);
  assert.equal(second, 1);
});

test('recent output burst defers composer maintenance even after writer flags clear', () => {
  const { api, timers } = loadDeferralHarness();
  const session = {
    _lastAgentOutputAt: Date.now(),
    writer: { scheduled: false, _chunking: false, queue: '', followMode: true },
  };
  let retries = 0;

  assert.equal(api.defer(session, () => { retries += 1; }, 'burst'), true);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].delay >= 150);
  assert.equal(retries, 0);
});

test('background reconciles back off 150ms and independently resume on flush completion', () => {
  const { api, timers } = loadBackgroundDeferralHarness();
  const session = {
    writer: { scheduled: true, _chunking: false, queue: 'pending' },
  };
  let submittedRetries = 0;
  let transientRetries = 0;

  assert.equal(api.defer(
    session,
    '_codexSubmittedPromptRowsWriterDeferral',
    () => { submittedRetries += 1; },
    'submitted',
  ), true);
  assert.equal(api.defer(
    session,
    '_codexTransientStatusWriterDeferral',
    () => { transientRetries += 1; },
    'transient',
  ), true);
  assert.equal(timers.length, 2);
  assert.ok(timers.every(timer => timer.delay >= 150));

  api.notify(session, 'flush-complete');
  assert.equal(submittedRetries, 1);
  assert.equal(transientRetries, 1);
  for (const timer of timers) timer.fn();
  assert.equal(submittedRetries, 1);
  assert.equal(transientRetries, 1);
});

test('both background reconciliation paths defer to writer flush instead of 140ms polling', () => {
  const cases = [
    {
      name: 'submitted',
      start: 'function _reconcileCodexStaleSubmittedPromptRows(',
      end: '\nfunction _scheduleCodexSubmittedPromptRowReconcile(',
      functionName: '_reconcileCodexStaleSubmittedPromptRows',
      extraName: null,
    },
    {
      name: 'transient',
      start: 'function _reconcileCodexTransientStatusRows(',
      end: '\nfunction _scheduleCodexTransientStatusReconcile(',
      functionName: '_reconcileCodexTransientStatusRows',
      extraName: '_codexSubmittedPromptSettleActive',
    },
  ];

  for (const item of cases) {
    let deferred = null;
    const scheduled = [];
    const dependencyNames = [
      '_isClientCodexSession',
      '_codexSyntheticMaintenanceBlocked',
      ...(item.extraName ? [item.extraName] : []),
      '_streamChromeCoalesceEnabled',
      '_deferCodexBackgroundReconcileForWriter',
      item.name === 'submitted'
        ? '_scheduleCodexSubmittedPromptRowReconcile'
        : '_scheduleCodexTransientStatusReconcile',
    ];
    const reconcile = new Function(
      ...dependencyNames,
      `${sourceBetween(item.start, item.end)}
      return ${item.functionName};`,
    )(
      () => true,
      () => false,
      ...(item.extraName ? [() => false] : []),
      () => true,
      (session, slot, retry, reason) => {
        deferred = { session, slot, retry, reason };
        return true;
      },
      (id, reason, options) => {
        scheduled.push({ id, reason, options });
        return true;
      },
    );
    const session = {
      _id: `${item.name}-session`,
      term: { buffer: { active: {} } },
      writer: { scheduled: true, _chunking: false, queue: 'pending' },
    };

    assert.equal(reconcile(session, session._id, 'writer-active'), false);
    assert.ok(deferred, `${item.name} reconcile did not subscribe to writer completion`);
    assert.equal(scheduled.length, 0);
    deferred.retry();
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].options.delayMs, 0);

    deferred = null;
    const legacyDependencies = dependencyNames.map((name) => {
      if (name === '_streamChromeCoalesceEnabled') return () => false;
      if (name === '_deferCodexBackgroundReconcileForWriter') {
        return () => {
          throw new Error('flag-off path must not use writer completion deferral');
        };
      }
      if (name.startsWith('_scheduleCodex')) {
        return (id, reason, options) => {
          scheduled.push({ id, reason, options });
          return true;
        };
      }
      return () => name === '_isClientCodexSession';
    });
    const legacyReconcile = new Function(
      ...dependencyNames,
      `${sourceBetween(item.start, item.end)}
      return ${item.functionName};`,
    )(...legacyDependencies);
    scheduled.length = 0;
    assert.equal(legacyReconcile(session, session._id, 'writer-active'), false);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].options.delayMs, 140);
  }
});

test('stream chrome kill switch preserves the legacy immediate writer-busy gate', () => {
  const source = sourceBetween(
    'function _scheduleCodexNativeComposerMaintenance(',
    '\nfunction _scheduleInputFollowMaintenance(',
  );
  let deferred = 0;
  const schedule = new Function(
    'window',
    '_clientAgentTypeForSession',
    '_codexSyntheticMaintenanceBlocked',
    '_codexNativeComposerProviderNavigationActive',
    '_codexNativeComposerVisibleSkillPicker',
    '_codexComposerInputActive',
    '_activeTerminalHasFocus',
    '_codexNativeComposerDraftActive',
    '_streamChromeCoalesceEnabled',
    '_deferCodexComposerMaintenanceForWriter',
    'requestAnimationFrame',
    '_alignXtermHelperTextareaToViewport',
    `${source}
    return _scheduleCodexNativeComposerMaintenance;`,
  )(
    {},
    () => 'codex',
    () => false,
    () => false,
    () => false,
    () => true,
    () => true,
    () => false,
    () => false,
    () => { deferred += 1; },
    () => {},
    () => {},
  );
  const session = {
    term: {},
    writer: { scheduled: true, _chunking: false, _userScrollLocked: false },
  };

  assert.equal(schedule(session, 'input'), true);
  assert.equal(deferred, 0);
});
