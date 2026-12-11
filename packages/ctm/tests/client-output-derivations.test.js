'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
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

function loadClassifier(flag) {
  const counts = { activity: 0, status: 0, printable: 0 };
  const context = {
    window: { CTM_STREAM_CHROME_COALESCE: flag },
    _CODEX_STATUS_FRAGMENT_RE: /^[\s\dWwOoRrKkIiNnGg]+$/,
    _CODEX_BUSY_STATUS_LINE_RE: /^working(?:\s*\([^)]*\))?$/i,
    _isCodexBusyStatusLineText: (text) => /^working(?:\s*\([^)]*\))?$/i.test(String(text || '').trim()), // strict busy-line matcher (replaced the deleted fragment matcher)
    _CODEX_BUSY_HINT_RE: /esc\s+to\s+interrupt/i,
    _CODEX_BUSY_WORD: 'working',
    _CODEX_SKILL_WARNING_RE: /^warning:/i,
    _CODEX_SKILL_DESCRIPTION_RE: /^skill:/i,
    _GEMINI_STATUS_FRAGMENT_RE: /^thinking/i,
    _OPENCODE_FOOTER_LINE_RE: /^$/,
    _OPENCODE_PROMPT_LINE_RE: /^$/,
    _OPENCODE_PASSIVE_STATUS_LINE_RE: /^$/,
    _OPENCODE_CONTROL_HINT_RE: /^$/,
    _OPENCODE_SKILL_WARNING_RE: /^$/,
    _OPENCODE_SKILL_DESCRIPTION_RE: /^$/,
    _CURSOR_BUSY_LINE_RE: /^$/,
    _CURSOR_FOOTER_LINE_RE: /^$/,
    _CURSOR_STATIC_HEADER_LINE_RE: /^$/,
    _CURSOR_VERSION_LINE_RE: /^$/,
    _CURSOR_IDLE_HELP_LINE_RE: /^$/,
    _CURSOR_IDLE_PLACEHOLDER_RE: /^$/,
    _CURSOR_MODEL_LINE_RE: /^$/,
    _CURSOR_WORKSPACE_LINE_RE: /^$/,
    _CURSOR_PROMPT_LINE_RE: /^$/,
    _CURSOR_PASSIVE_STATUS_LINE_RE: /^$/,
    _CURSOR_CONTROL_HINT_RE: /^$/,
    _clientAgentTypeForSession: session => session.agentType,
    _stripAnsiForActivity(value) {
      counts.activity += 1;
      return String(value || '')
        .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
        .replace(/[\x00-\x1f\x7f]/g, '');
    },
    _stripAnsiForStatusLines(value) {
      counts.status += 1;
      return String(value || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    },
    _isCodexStatusFooterLine: line => /gpt-5|for shortcuts/i.test(line),
    _isClientClaudeStatusOnlyOutput: () => false,
    _isClientCodexSession: session => session.agentType === 'codex',
    _terminalInputDraftHasContent: () => false,
    _codexNativeComposerPredictedActive: () => false,
    _latestTerminalInputAt: () => 0,
  };
  vm.createContext(context);
  const runtime = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-07.js'), 'utf8');
  const classifierStart = runtime.indexOf('function _clientOutputDerivations');
  const classifierEnd = runtime.indexOf('function _ctmCodexPromptCanonicalSpaces', classifierStart);
  assert.ok(classifierStart >= 0 && classifierEnd > classifierStart, 'runtime classifier family must stay contiguous');
  const classifierSource = [
    extractFunctionSource(html, '_streamChromeCoalesceEnabled', { kind: 'function' }).text,
    runtime.slice(classifierStart, classifierEnd),
  ].join('\n');
  vm.runInContext(
    classifierSource +
      '\nthis.api = {' +
      '_clientOutputDerivations,' +
      '_isClientCodexStatusOnlyOutput,' +
      '_isClientCodexPassiveDiagnosticOutput,' +
      '_isClientCodexIdlePromptRedraw,' +
      '_isClientActiveOutput,' +
      '_shouldSkipClientCodexStatusSurfaceRefresh' +
      '};',
    context,
    { filename: indexPath },
  );
  const originalPrintable = context._codexPrintableLines;
  context._codexPrintableLines = (value) => {
    counts.printable += 1;
    return originalPrintable(value);
  };
  return { api: context.api, counts };
}

function classify(harness, data) {
  const session = { agentType: 'codex' };
  const derivations = harness.api._clientOutputDerivations(data);
  return {
    passive: harness.api._isClientCodexPassiveDiagnosticOutput(session, data, derivations),
    idle: harness.api._isClientCodexIdlePromptRedraw(session, data, derivations),
    status: harness.api._isClientCodexStatusOnlyOutput(session, data, derivations),
    active: harness.api._isClientActiveOutput(session, data, derivations),
  };
}

test('shared per-message Codex derivations preserve classifier results', () => {
  const fixtures = [
    '\x1b[1;1H\x1b[2KWorking',
    '\x1b[?2026h\x1b[1;1H› draft  gpt-5 high ? for shortcuts\x1b[?2026l',
    'warning: one\nskill: two',
    'ordinary answer text',
  ];
  for (const fixture of fixtures) {
    const legacy = classify(loadClassifier('0'), fixture);
    const bounded = classify(loadClassifier('1'), fixture);
    assert.deepEqual(bounded, legacy, fixture);
  }
});

test('Codex predicates derive each exact payload representation once', () => {
  const harness = loadClassifier('1');
  classify(
    harness,
    '\x1b[?2026h\x1b[1;1H\x1b[2K› draft  gpt-5 high ? for shortcuts\x1b[?2026l',
  );
  assert.deepEqual(harness.counts, {
    activity: 1,
    status: 0,
    printable: 1,
  });

  const derived = harness.api._clientOutputDerivations('\x1b[2KWorking');
  derived.statusStripped();
  derived.statusStripped();
  assert.equal(harness.counts.status, 1);
});

test('only hidden Codex sessions without a rendered surface skip status-surface work', () => {
  const harness = loadClassifier('1');
  const hidden = { agentType: 'codex', term: null, container: null };
  assert.equal(
    harness.api._shouldSkipClientCodexStatusSurfaceRefresh(hidden, 'hidden', 'active', false),
    true,
  );
  assert.equal(
    harness.api._shouldSkipClientCodexStatusSurfaceRefresh(hidden, 'active', 'active', false),
    false,
  );
  assert.equal(
    harness.api._shouldSkipClientCodexStatusSurfaceRefresh(
      { agentType: 'codex', term: {}, container: {} },
      'hidden',
      'active',
      false,
    ),
    false,
  );
  assert.equal(
    harness.api._shouldSkipClientCodexStatusSurfaceRefresh(
      { agentType: 'claude', term: null, container: null },
      'hidden',
      'active',
      false,
    ),
    false,
  );
});

// This test was pure source-text/ordering assertion (no execution) against onOutput's
// stub/full-path wiring plus the CTM_STREAM_CHROME_COALESCE flag-default; migrated to
// lint/source-pins.json as b4-client-output-onoutput-wiring and b4-stream-chrome-coalesce-default.

test('_normalizeCodexPromptBackground strips muted 237/238 prompt backgrounds and keeps text and model line', () => {
  const runtime = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-07.js'), 'utf8');
  const context = {
    _CODEX_MUTED_PROMPT_BG: new Set(['237', '238']),
    _clientAgentTypeForSession: (session) => session.agentType,
    _codexNativeComposerProviderNavigationActive: () => false,
    _codexNativeComposerVisibleSkillPicker: () => false,
    _codexNativeComposerOutputLooksLikeProviderNavigation: () => false,
  };
  vm.createContext(context);
  vm.runInContext(
    extractFunctionSource(runtime, '_normalizeCodexPromptBackground', { kind: 'function' }).text +
      '\nthis.fn = _normalizeCodexPromptBackground;',
    context,
  );
  const raw = '\x1b[0;48;5;237m› Run /review on my current changes\x1b[K\x1b[0m\r\n' +
    '\x1b[48;5;238m› run the tests\x1b[K\x1b[0m\r\n' +
    'gpt-5.5 xhigh fast · ~/ws/project\r\n';
  const out = context.fn({ agentType: 'codex' }, raw);
  assert.equal(
    out,
    '\x1b[0m› Run /review on my current changes\x1b[K\x1b[0m\r\n' +
      '› run the tests\x1b[K\x1b[0m\r\n' +
      'gpt-5.5 xhigh fast · ~/ws/project\r\n',
  );
  assert.doesNotMatch(out, /48;5;23[78]/);
  assert.equal(context.fn({ agentType: 'claude' }, raw), raw, 'non-Codex sessions are untouched');
});
