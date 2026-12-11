'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const html = readDashboardClientSource(path.join(__dirname, '..'));

function loadMasks() {
  const start = html.indexOf('function _maskCodexSubmittedPromptLine(');
  const end = html.indexOf('\nfunction _reconcileCodexStaleSubmittedPromptRows(', start);
  assert.ok(start >= 0 && end > start, 'Codex mask source anchors must remain discoverable');
  return new Function(
    '_codexSubmittedPromptMatchesVisibleDraft',
    '_stripAnsiForStatusLines',
    '_isClientCodexSession',
    '_translatedTerminalTextHasCodexBusyStatus',
    '_ctmCodexScanBoundsEnabled',
    '_ctmCodexScanMemoRecord',
    'CTM_CODEX_SCAN_CACHE_LEASE_MS',
    'Date',
    'window',
    `${html.slice(start, end)}
    return {
      installBusy: _installCodexBusyPromptBelowWorkingMask,
      maskSubmitted: _maskCodexStaleSubmittedPromptBufferRows,
      disarmBusy: typeof _disarmCodexBusyPromptBelowWorkingMask === 'function'
        ? _disarmCodexBusyPromptBelowWorkingMask
        : null,
      clearSubmitted: typeof _clearCodexSubmittedPromptMasks === 'function'
        ? _clearCodexSubmittedPromptMasks
        : null,
      acceptIdleHeartbeat: typeof _acceptCodexPromptMaskIdleHeartbeat === 'function'
        ? _acceptCodexPromptMaskIdleHeartbeat
        : null,
    };`
  )(
    (submitted, text) => String(text || '').includes(String(submitted || '')),
    value => String(value || ''),
    () => true,
    value => String(value || '').includes('Working'),
    () => true,
    (session, hit) => {
      const stats = session._ctmCodexScanMemoStats || { hits: 0, misses: 0 };
      if (hit) stats.hits += 1;
      else stats.misses += 1;
      session._ctmCodexScanMemoStats = stats;
    },
    120,
    Date,
    { CTM_CODEX_SCAN_BOUNDS: '1' },
  );
}

function fakeMaskSession() {
  let translations = 0;
  const values = ['> active prompt', 'Working - esc to interrupt', '> stale prompt', 'submitted prompt'];
  const lines = values.map((_value, index) => ({
    translateToString() {
      translations += 1;
      return values[index];
    },
  }));
  const originalGetLine = abs => lines[abs] || null;
  const buffer = {
    length: lines.length,
    viewportY: 0,
    baseY: 0,
    getLine: originalGetLine,
  };
  const session = {
    term: {
      cols: 80,
      rows: lines.length,
      buffer: { active: buffer },
    },
    _terminalMutationSeq: 7,
  };
  return {
    session,
    buffer,
    lines,
    translations: () => translations,
    setLine(index, value) { values[index] = value; },
  };
}

function churnMaskSession(lineCount = 100) {
  const values = Array.from({ length: lineCount }, (_, index) => `submitted prompt ${index}`);
  const lines = values.map((_value, index) => ({
    translateToString() {
      return values[index];
    },
  }));
  const buffer = {
    length: lines.length,
    viewportY: 0,
    baseY: 0,
    getLine(abs) {
      return lines[abs] || null;
    },
  };
  const session = {
    term: {
      cols: 80,
      rows: 5,
      buffer: { active: buffer },
    },
    _terminalMutationSeq: 1,
  };
  return {
    session,
    buffer,
    lines,
    replaceLine(abs) {
      const replacement = {
        translateToString() {
          return values[abs];
        },
      };
      const previous = lines[abs];
      lines[abs] = replacement;
      session._terminalMutationSeq += 1;
      return { previous, replacement };
    },
    trimTo(length) {
      lines.length = length;
      buffer.length = length;
      session._terminalMutationSeq += 1;
    },
  };
}

test('busy and submitted prompt masks share one composed getLine wrapper', () => {
  const api = loadMasks();
  const { session, buffer } = fakeMaskSession();

  assert.equal(api.installBusy(session), true);
  const composedGetLine = buffer.getLine;
  assert.equal(api.maskSubmitted(session, [{ startAbs: 3, endAbs: 3 }], 'submitted'), true);

  assert.equal(buffer.getLine, composedGetLine);
  assert.equal(buffer._ctmSubmittedPromptOriginalGetLine, undefined);
  assert.equal(buffer.getLine(2).translateToString(true), '');
  assert.equal(buffer.getLine(3).translateToString(true), '');
});

test('busy prompt mask leases a viewport scan for 120ms across output mutations', () => {
  const api = loadMasks();
  const fixture = fakeMaskSession();
  api.installBusy(fixture.session);

  fixture.buffer.getLine(2);
  fixture.buffer.getLine(2);
  assert.equal(fixture.translations(), 4);

  fixture.session._terminalMutationSeq += 1;
  fixture.buffer.getLine(2);
  assert.equal(fixture.translations(), 4);

  fixture.buffer.viewportY = 1;
  fixture.buffer.getLine(2);
  assert.equal(fixture.translations(), 7);
  assert.deepEqual(fixture.session._ctmCodexScanMemoStats, { hits: 2, misses: 2 });
});

test('re-installing the busy mask does not invalidate a live scan lease', () => {
  const api = loadMasks();
  const fixture = fakeMaskSession();
  api.installBusy(fixture.session);
  fixture.buffer.getLine(2);
  assert.equal(fixture.translations(), 4);
  fixture.session._terminalMutationSeq += 1;
  api.installBusy(fixture.session);
  fixture.buffer.getLine(2);
  assert.equal(fixture.translations(), 4);
});

test('getLine wrapper uninstalls only after both prompt mask families are off', () => {
  const api = loadMasks();
  const { session, buffer } = fakeMaskSession();
  assert.equal(typeof api.disarmBusy, 'function');
  assert.equal(typeof api.clearSubmitted, 'function');

  api.installBusy(session);
  api.maskSubmitted(session, [{ startAbs: 3, endAbs: 3 }], 'submitted');
  const composedGetLine = buffer.getLine;

  api.disarmBusy(session, 'accepted-idle-heartbeat');
  assert.equal(buffer.getLine, composedGetLine);

  api.clearSubmitted(session, 'accepted-idle-heartbeat');
  assert.equal(buffer.getLine, buffer._ctmBusyPromptOriginalGetLine);
});

test('idle heartbeat disarms masks only after the busy-clear check is accepted', () => {
  const api = loadMasks();
  const fixture = fakeMaskSession();
  assert.equal(typeof api.acceptIdleHeartbeat, 'function');
  api.installBusy(fixture.session);
  api.maskSubmitted(fixture.session, [{ startAbs: 3, endAbs: 3 }], 'submitted');
  const composedGetLine = fixture.buffer.getLine;

  assert.equal(api.acceptIdleHeartbeat(fixture.session), false);
  assert.equal(fixture.buffer.getLine, composedGetLine);

  fixture.setLine(1, 'Idle');
  fixture.session._terminalMutationSeq += 1;
  assert.equal(api.acceptIdleHeartbeat(fixture.session), true);
  assert.equal(fixture.buffer.getLine, fixture.buffer._ctmBusyPromptOriginalGetLine);
});

test('composed getLine wrapper can re-arm after an accepted idle uninstall', () => {
  const api = loadMasks();
  const fixture = fakeMaskSession();

  api.installBusy(fixture.session);
  fixture.setLine(1, 'Idle');
  fixture.session._terminalMutationSeq += 1;
  assert.equal(api.acceptIdleHeartbeat(fixture.session), true);
  assert.equal(fixture.buffer.getLine, fixture.buffer._ctmBusyPromptOriginalGetLine);

  fixture.setLine(1, 'Working - esc to interrupt');
  fixture.session._terminalMutationSeq += 1;
  assert.equal(api.installBusy(fixture.session), true);
  assert.notEqual(fixture.buffer.getLine, fixture.buffer._ctmBusyPromptOriginalGetLine);
  assert.equal(fixture.buffer.getLine(2).translateToString(true), '');
});

test('long-scroll mask churn retains only active rows and restores trimmed or replaced lines', () => {
  const api = loadMasks();
  const fixture = churnMaskSession();

  for (let abs = 0; abs < fixture.lines.length; abs += 1) {
    fixture.buffer.viewportY = abs;
    fixture.session._terminalMutationSeq += 1;
    assert.equal(
      api.maskSubmitted(fixture.session, [{ startAbs: abs, endAbs: abs }], 'submitted'),
      true,
    );
  }

  assert.ok(
    fixture.buffer._ctmPromptMaskedLines.size <= 24,
    `retained ${fixture.buffer._ctmPromptMaskedLines.size} historical lines`,
  );
  for (let abs = 0; abs < 50; abs += 1) {
    assert.equal(fixture.lines[abs]._ctmPromptMaskState, null);
    assert.equal(fixture.lines[abs].translateToString(true), `submitted prompt ${abs}`);
  }

  const { previous, replacement } = fixture.replaceLine(99);
  assert.equal(fixture.buffer.getLine(99), replacement);
  assert.equal(previous._ctmPromptMaskState, null);
  assert.equal(replacement.translateToString(true), '');

  const retainedBeforeTrim = fixture.buffer._ctmPromptMaskedLines.size;
  fixture.trimTo(5);
  fixture.buffer.getLine(0);
  assert.ok(retainedBeforeTrim > 0);
  assert.equal(fixture.buffer._ctmPromptMaskedLines.size, 0);
  assert.equal(replacement._ctmPromptMaskState, null);
  assert.equal(replacement.translateToString(true), 'submitted prompt 99');
});

test('single-call submitted mask overflow patches only retained ranges and fully restores on clear', () => {
  const api = loadMasks();
  const fixture = churnMaskSession(30);
  const ranges = fixture.lines.map((_line, abs) => ({ startAbs: abs, endAbs: abs }));

  assert.equal(api.maskSubmitted(fixture.session, ranges, 'submitted'), true);
  assert.equal(fixture.buffer._ctmSubmittedPromptMasks.length, 24);
  assert.equal(fixture.buffer._ctmPromptMaskedLines.size, 24);

  for (let abs = 0; abs < 6; abs += 1) {
    assert.equal(fixture.lines[abs]._ctmPromptMaskState, undefined);
    assert.equal(fixture.lines[abs].translateToString(true), `submitted prompt ${abs}`);
  }
  for (let abs = 6; abs < fixture.lines.length; abs += 1) {
    assert.equal(fixture.lines[abs].translateToString(true), '');
  }

  assert.equal(api.clearSubmitted(fixture.session, 'overflow-test'), true);
  assert.equal(fixture.buffer.getLine, fixture.buffer._ctmBusyPromptOriginalGetLine);
  assert.equal(fixture.buffer._ctmPromptMaskedLines.size, 0);
  for (let abs = 0; abs < fixture.lines.length; abs += 1) {
    assert.equal(fixture.lines[abs]._ctmPromptMaskState, abs < 6 ? undefined : null);
    assert.equal(fixture.lines[abs].translateToString(true), `submitted prompt ${abs}`);
  }
});
