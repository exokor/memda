'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadViewportHelpers() {
  const html = readDashboardClientSource(path.join(__dirname, '..'));
  const helperNames = [
    '_terminalBufferHasMeaningfulContent',
    '_terminalVisibleViewportContentStats',
    '_terminalVisibleViewportHasProtectableContent',
    '_terminalBufferLooksLikeRestorePlaceholder',
  ];
  const helperSource = helperNames
    .map((name) => extractFunctionSource(html, name, { kind: 'function' }).text)
    .join('\n');
  const context = {};
  vm.createContext(context);
  vm.runInContext(helperSource, context, { filename: 'dashboard-client#terminal-visible-viewport' });
  return context;
}

function fakeSession(lines, opts = {}) {
  const viewportY = Number(opts.viewportY || 0);
  const rows = Number(opts.rows || lines.length || 0);
  return {
    term: {
      rows,
      buffer: {
        active: {
          viewportY,
          baseY: Number(opts.baseY || 0),
          length: lines.length,
          getLine(row) {
            const text = lines[row];
            if (text == null) return null;
            return {
              translateToString(trimRight) {
                const value = String(text);
                return trimRight ? value.replace(/\s+$/g, '') : value;
              },
            };
          },
        },
      },
    },
  };
}

test('visible viewport health ignores old scrollback above a blank live viewport', () => {
  const h = loadViewportHelpers();
  const s = fakeSession([
    'old assistant answer with enough text to count as scrollback',
    'old command output with more than enough content',
    '',
    '›',
    '•',
    '',
    '',
  ], { viewportY: 2, rows: 5 });

  assert.equal(h._terminalBufferHasMeaningfulContent(s), true, 'full buffer has old scrollback');
  assert.equal(h._terminalVisibleViewportHasProtectableContent(s), false, 'visible viewport is not protectable');
  const stats = h._terminalVisibleViewportContentStats(s);
  assert.equal(stats.nonBlank, 2);
  assert.equal(stats.printableChars, 2);
  assert.equal(stats.rows, 5);
  assert.equal(stats.first, '›');
  assert.equal(stats.last, '•');
});

test('visible viewport health accepts a real Codex composer/status viewport', () => {
  const h = loadViewportHelpers();
  const s = fakeSession([
    '',
    '> continue',
    '',
    'gpt-5.5 xhigh · ~/ws/project',
  ], { viewportY: 0, rows: 4 });

  assert.equal(h._terminalVisibleViewportHasProtectableContent(s), true);
});

test('visible viewport health honors viewportY zero instead of falling back to baseY', () => {
  const h = loadViewportHelpers();
  const s = fakeSession([
    'top visible row with real content',
    'second visible row',
    '',
    '',
    '',
  ], { viewportY: 0, baseY: 3, rows: 2 });

  const stats = h._terminalVisibleViewportContentStats(s);
  assert.equal(stats.rows, 2);
  assert.equal(stats.first, 'top visible row with real content');
  assert.equal(stats.last, 'second visible row');
  assert.equal(h._terminalVisibleViewportHasProtectableContent(s), true);
});

// A viewport holding only CTM's own restore placeholder must never be classified
// "protectable content" — that misclassification is what made a composed snapshot
// arriving over an idle session's placeholder-only pane get treated as
// frames-own-the-viewport ('history') instead of applied ('cold'), stranding the pane
// permanently blank.
test('visible viewport health rejects a viewport holding only the restore placeholder text', () => {
  const h = loadViewportHelpers();
  const s = fakeSession([
    'Restoring session output...',
    'Loading the latest terminal snapshot. Content will appear automatically.',
    'If the snapshot is slow, CTM will retry and reflow in the background.',
    '',
    '',
  ], { viewportY: 0, rows: 5 });

  // Even without the explicit _restorePlaceholderActive flag, the text detector alone
  // must suppress the false positive (printableChars for this text is well over 18).
  assert.equal(h._terminalVisibleViewportHasProtectableContent(s), false);
});

test('visible viewport health rejects the placeholder via the _restorePlaceholderActive flag', () => {
  const h = loadViewportHelpers();
  const s = fakeSession([
    'Restoring session output...',
    'Loading the latest terminal snapshot. Content will appear automatically.',
  ], { viewportY: 0, rows: 2 });
  s._restorePlaceholderActive = true;

  assert.equal(h._terminalVisibleViewportHasProtectableContent(s), false);
});

test('visible viewport health still accepts real transcript text (not the placeholder)', () => {
  const h = loadViewportHelpers();
  const s = fakeSession([
    'Here is a real assistant answer with plenty of content to count.',
    '> next prompt',
  ], { viewportY: 0, rows: 2 });

  assert.equal(h._terminalVisibleViewportHasProtectableContent(s), true);
});
