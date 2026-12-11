'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));

function functionSource(name, nextName) {
  const start = html.indexOf(`function ${name}(`);
  const end = html.indexOf(`\nfunction ${nextName}(`, start);
  assert.ok(start >= 0 && end > start, `missing function ${name}`);
  return html.slice(start, end);
}

function sanitizerSource() {
  const legacyName = html.includes('function _stripCodexStaleSubmittedPromptRowsFromFrameLegacy(')
    ? '_stripCodexStaleSubmittedPromptRowsFromFrameLegacy'
    : '_stripCodexStaleSubmittedPromptRowsFromFrame';
  return functionSource(
    legacyName,
    '_reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput',
  );
}

function legacySanitize(raw, submitted, helpers) {
  if (!helpers.isCodex || !raw) return raw;
  if (!helpers.hasBusy(helpers.strip(raw))) return raw;
  const rowWrites = [];
  raw.replace(/\x1b\[(\d+);1H\x1b\[2K([^\x1b]*)/g, (match, rowText, text) => {
    rowWrites.push({ match, row: Number(rowText || 0), text: String(text || '') });
    return match;
  });
  const workingRow = rowWrites.reduce((best, item) => (
    helpers.hasBusy(helpers.strip(item.text)) ? Math.max(best, item.row) : best
  ), -1);
  if (workingRow < 0 && !helpers.terminalBusy) return raw;
  const hasPromptAtOrAboveWorking = rowWrites.some((item) => (
    (workingRow < 0 || item.row <= workingRow) &&
    /^\s*[›>]\s+/.test(helpers.strip(item.text))
  ));
  let sanitized = raw;
  for (const item of rowWrites) {
    if (workingRow >= 0 && item.row <= workingRow) continue;
    const promptBelowWorking = hasPromptAtOrAboveWorking &&
      /^\s*[›>]\s+/.test(helpers.strip(item.text));
    if (!promptBelowWorking && (!submitted || !helpers.matches(submitted, item.text))) continue;
    sanitized = sanitized.replace(item.match, `\x1b[${item.row};1H\x1b[2K`);
  }
  return sanitized;
}

function loadSanitizer({ terminalBusy = false, scanBounds = true } = {}) {
  let stripCalls = 0;
  let viewportBusyCalls = 0;
  const helpers = {
    isCodex: true,
    terminalBusy,
    strip(value) {
      stripCalls += 1;
      return String(value || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ' ');
    },
    hasBusy(value) {
      return /\bWorking\b/i.test(String(value || ''));
    },
    matches(submitted, value) {
      return String(value || '').includes(submitted);
    },
  };
  const context = {
    _isClientCodexSession: () => helpers.isCodex,
    _ctmPromptDraftText: value => String(value || '').trim(),
    _stripAnsiForStatusLines: helpers.strip,
    _translatedTerminalTextHasCodexBusyStatus: helpers.hasBusy,
    _terminalViewportHasCodexBusyStatus: () => {
      viewportBusyCalls += 1;
      return helpers.terminalBusy;
    },
    _codexSubmittedPromptMatchesVisibleDraft: helpers.matches,
    _ctmCodexScanBoundsEnabled: () => scanBounds,
  };
  vm.createContext(context);
  vm.runInContext(
    sanitizerSource() + '\nthis.sanitize = _stripCodexStaleSubmittedPromptRowsFromFrame;',
    context,
    { filename: indexPath },
  );
  return {
    sanitize: context.sanitize,
    helpers,
    stripCalls: () => stripCalls,
    viewportBusyCalls: () => viewportBusyCalls,
  };
}

function row(number, text) {
  return `\x1b[${number};1H\x1b[2K${text}`;
}

test('single-pass Codex frame sanitation is equivalent to the previous behavior', () => {
  const fixtures = [
    row(1, 'answer') + row(2, 'Working (2s)') + row(3, '› /compact') + row(4, '/compact'),
    row(1, '› prompt') + row(2, 'Working') + row(3, 'other') + row(4, '› stale'),
    row(1, 'no busy') + row(2, '/compact'),
    '\x1b[?2026h' + row(2, 'Working') + row(5, '› /compact') + '\x1b[?2026l',
  ];
  for (const raw of fixtures) {
    const harness = loadSanitizer();
    const session = { _codexNativeComposerSubmittedDraft: '/compact' };
    const expected = legacySanitize(raw, '/compact', harness.helpers);
    assert.equal(harness.sanitize(session, raw), expected);
  }
});

test('large Codex frame sanitation derives each row status at most once', () => {
  const harness = loadSanitizer();
  const rows = [row(1, '› active prompt'), row(2, 'Working')];
  for (let i = 3; i <= 600; i += 1) {
    rows.push(row(i, i % 3 === 0 ? '› stale prompt' : `answer-${i}`));
  }
  const raw = rows.join('');
  const output = harness.sanitize(
    { _codexNativeComposerSubmittedDraft: 'never-matches' },
    raw,
  );

  assert.ok(output.length < raw.length);
  assert.ok(
    harness.stripCalls() <= 601,
    `expected one frame strip plus one strip per row, got ${harness.stripCalls()}`,
  );
});

test('sanitation skips work without a pending submitted row', () => {
  const harness = loadSanitizer();
  const raw = row(1, 'Working') + row(2, '› stale prompt');
  assert.equal(harness.sanitize({ _codexNativeComposerSubmittedDraft: '' }, raw), raw);
  assert.equal(harness.stripCalls(), 0);
  assert.equal(harness.viewportBusyCalls(), 0);
});

test('sanitation scans only the last 16KB of an oversized frame', () => {
  const harness = loadSanitizer();
  const prefix = `${row(1, 'answer')}${'x'.repeat(32 * 1024)}`;
  const tail = row(2, 'Working') + row(3, '› /compact');
  const raw = prefix + tail;
  const output = harness.sanitize({ _codexNativeComposerSubmittedDraft: '/compact' }, raw);
  assert.equal(output.startsWith(prefix), true);
  assert.equal(output.endsWith(row(2, 'Working') + '\x1b[3;1H\x1b[2K'), true);
  assert.ok(harness.stripCalls() < 10);
});

test('frame-local busy evidence avoids a redundant terminal viewport scan', () => {
  const harness = loadSanitizer();
  const raw = row(1, '› active prompt') + row(2, 'Working') + row(3, '› stale prompt');

  harness.sanitize({ _codexNativeComposerSubmittedDraft: '' }, raw);

  assert.equal(harness.viewportBusyCalls(), 0);
});

test('CTM_CODEX_SCAN_BOUNDS=0 executes the exact legacy sanitizer behavior', () => {
  const raw = row(1, '› active prompt') +
    row(2, 'Working') +
    row(3, '› stale prompt') +
    row(4, '/compact');
  const expectedHarness = loadSanitizer();
  const actualHarness = loadSanitizer({ scanBounds: false });
  const expected = legacySanitize(raw, '/compact', expectedHarness.helpers);

  assert.equal(
    actualHarness.sanitize({ _codexNativeComposerSubmittedDraft: '/compact' }, raw),
    expected,
  );
  assert.equal(actualHarness.stripCalls(), expectedHarness.stripCalls());
  assert.equal(
    actualHarness.viewportBusyCalls(),
    1,
    'the parent algorithm probes the viewport before its working-row short circuit',
  );

  const legacySource = functionSource(
    '_stripCodexStaleSubmittedPromptRowsFromFrameLegacy',
    '_stripCodexStaleSubmittedPromptRowsFromFrame',
  );
  const boundedSource = functionSource(
    '_stripCodexStaleSubmittedPromptRowsFromFrame',
    '_reconcileCodexStaleSubmittedPromptRowsAfterAppliedOutput',
  );
  assert.match(legacySource, /raw\.replace\([\s\S]*rowWrites\.push/);
  assert.match(legacySource, /rowWrites\.reduce/);
  assert.match(legacySource, /rowWrites\.some/);
  assert.match(legacySource, /sanitized = sanitized\.replace\(item\.match/);
  assert.match(
    boundedSource,
    /if \(!_ctmCodexScanBoundsEnabled\(\)\) return _stripCodexStaleSubmittedPromptRowsFromFrameLegacy\(s, data\)/,
  );
});

test('state-sync sanitizes the complete frame synchronously before applyFrame', () => {
  // onStateSyncFrame now builds the
  // sanitized frame via _transformStateSyncFramePatch, synchronously, before handing it to
  // StateSyncClient.handleFrame (which calls applyFrame) -- same invariant (sanitize completes,
  // with no await/microtask/timer, before the sanitized frame reaches apply), different call
  // shape than the old inline `window.StateSyncClient.applyFrame(...)`.
  const caller = html.slice(
    html.indexOf('function onStateSyncFrame('),
    html.indexOf('\nfunction onStateSyncReset(', html.indexOf('function onStateSyncFrame(')),
  );
  const transformCallAt = caller.indexOf('_transformStateSyncFramePatch(');
  const handleFrameCallAt = caller.indexOf('.handleFrame(');
  assert.ok(transformCallAt >= 0 && handleFrameCallAt > transformCallAt,
    'the sanitized frame must be built before handleFrame/applyFrame sees it');
  const stateSync = html.slice(
    html.indexOf('function _transformStateSyncFramePatch('),
    html.indexOf('\nfunction ', html.indexOf('function _transformStateSyncFramePatch(') + 1),
  );
  const sanitizeAt = stateSync.indexOf('_stripCodexStaleSubmittedPromptRowsFromFrame');
  assert.ok(sanitizeAt >= 0, 'the sanitize call must survive in the transform step');
  assert.doesNotMatch(
    stateSync,
    /\bawait\b|queueMicrotask|requestAnimationFrame|setTimeout/,
  );
});
