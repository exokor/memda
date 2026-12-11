'use strict';

// The phone's Memda service-health card is a one-line collapsible banner. Its markup, escaping and
// open-signature now live in public/m/memda-health.js, loaded before /m/app.js. This file drives the
// shipped module directly: it is a classic script, so the source is evaluated in a fresh VM context
// exactly as the phone page loads it (and required through its module.exports tail), and app.js is
// only read as text to prove it no longer defines the moved renderer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'm', 'memda-health.js');
const MODULE_SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

// The module's own escaper contract is `opts.esc` — the caller passes app.js's `esc`. This is that
// function's implementation (public/m/app.js), so a test here exercises the same escaping the page
// does.
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

// Load the classic script the way public/m/index.html does: a fresh global object as `window`, the
// IIFE attaches `window.CTMMemdaHealth`.
function loadViaWindow() {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(MODULE_SOURCE, sandbox, { filename: 'public/m/memda-health.js' });
  return sandbox.CTMMemdaHealth;
}

const MemdaHealth = loadViaWindow();

const ISSUE = {
  id: 'ai_provider:deepseek:timeout:1',
  type: 'timeout',
  provider: 'deepseek',
  model: 'deepseek-v4-pro',
  title: 'AI provider timed out',
};
const SKILL_ALERT = {
  id: 'mcp-scan:skill_disabled:1',
  service: 'mcp-scan',
  type: 'skill_disabled',
  skill: 'mcp-scan',
  message: 'Skill "mcp-scan" disabled after failures.',
};
const SLACK_ALERT = {
  id: 'slack:owner_identity:1',
  service: 'slack',
  type: 'owner_identity',
  action: 'repair_slack_owner',
  message: 'Slack owner identity needs repair.',
};

function healthWith(overrides = {}) {
  return {
    level: 'error',
    title: 'AI provider timed out',
    message: 'DeepSeek timed out recently.',
    current_issue: ISSUE,
    active_provider: { provider: 'deepseek', model: 'deepseek-v4-pro' },
    disabled_skills: [],
    integration_alerts: [],
    provider_history: [],
    system_alerts: [],
    counts: { total: 1, current: 1, disabled_skills: 0, integration: 0, provider_history: 0, system: 0 },
    ...overrides,
  };
}

test('the module exports its API both on window (classic script) and via module.exports', () => {
  const viaRequire = require('../public/m/memda-health.js');
  for (const api of [MemdaHealth, viaRequire]) {
    assert.equal(typeof api.html, 'function');
    assert.equal(typeof api.countMeta, 'function');
    assert.equal(typeof api.signature, 'function');
    assert.equal(typeof api.providerLabel, 'function');
    assert.equal(typeof api.skillName, 'function');
    assert.equal(typeof api.summaryMeta, 'function');
  }
});

test('the banner is closed by default and carries the open attribute only when asked', () => {
  const health = healthWith();
  const closed = MemdaHealth.html(health, [SKILL_ALERT], { esc });
  assert.match(closed, /<details id="memda-health-card"[^>]*>/);
  assert.doesNotMatch(closed, /id="memda-health-card"[^>]*\sopen/);

  const open = MemdaHealth.html(health, [SKILL_ALERT], { esc, open: true });
  assert.match(open, /id="memda-health-card"[^>]*\sopen>/);
});

test('the summary holds the title plus the per-kind breakdown, never a bare +N', () => {
  const health = healthWith({
    current_issue: null,
    title: 'Background services need review',
    counts: { total: 16, current: 0, disabled_skills: 1, integration: 3, provider_history: 6, system: 6 },
    disabled_skills: [SKILL_ALERT],
  });
  const html = MemdaHealth.html(health, [SKILL_ALERT, SLACK_ALERT], { esc });

  assert.match(html, /<span class="memda-health-summary-title">Background services need review<span class="mobile-health-meta"> · 1 skill · 3 integrations · 6 older provider · 6 system<\/span><\/span>/);
  assert.match(html, /<summary class="memda-health-summary">/);
  // countMeta() renders in the chip's place.
  assert.equal(MemdaHealth.countMeta(health), '1 skill · 3 integrations · 6 older provider · 6 system');
  // No class-specific title is paired with a bare +N — the chip class is gone entirely.
  assert.doesNotMatch(html, /memda-health-summary-more/);
  assert.doesNotMatch(html, /\+1[0-9]/);
  // The breakdown is part of the title's single ellipsized line, not a second flex item: a long
  // sibling collapses the title to 0 px under the fixed `.memda-health-summary-title{flex:1}` rule.
  assert.match(html, /<span class="memda-health-summary-title">[^<]*<span class="mobile-health-meta">/);
  assert.match(html, /<\/span><\/span>\s*<span class="memda-health-summary-chevron"/);

  // alertCount is unchanged (it is now only a fallback input).
  assert.equal(MemdaHealth.alertCount(healthWith(), []), 1);
  assert.equal(MemdaHealth.alertCount(healthWith(), [SKILL_ALERT]), 1);
  assert.equal(MemdaHealth.alertCount(healthWith(), [SKILL_ALERT, SLACK_ALERT]), 2);
});

test('the summary falls back to "<n> more alert(s)" when counts yields nothing', () => {
  const noCounts = healthWith({ current_issue: null, counts: undefined, title: 'Memda services healthy' });
  const two = MemdaHealth.html(noCounts, [SKILL_ALERT, SLACK_ALERT], { esc });
  assert.match(two, /<span class="mobile-health-meta"> · 2 more alerts<\/span>/);
  assert.doesNotMatch(two, /memda-health-summary-more/);
  assert.equal(MemdaHealth.summaryMeta(noCounts, [SKILL_ALERT, SLACK_ALERT]), '2 more alerts');

  const one = MemdaHealth.html(noCounts, [SKILL_ALERT], { esc });
  assert.match(one, /<span class="mobile-health-meta"> · 1 more alert<\/span>/);

  // No alerts at all: nothing to say.
  assert.doesNotMatch(MemdaHealth.html(noCounts, [], { esc }), /mobile-health-meta/);

  // An explicitly empty counts object behaves like an absent one (the word "more" is still present).
  const emptyCounts = healthWith({ current_issue: null, counts: {} });
  assert.match(MemdaHealth.html(emptyCounts, [SKILL_ALERT], { esc }), /mobile-health-meta"> · 1 more alert</);
});

test('the summary title falls back to the generic "Memda services" when the payload names none', () => {
  const health = healthWith({ current_issue: null, title: '', counts: {} });
  // With nothing to say the summary is the bare generic title (no second half at all).
  assert.match(MemdaHealth.html(health, [], { esc }), /<span class="memda-health-summary-title">Memda services<\/span>/);
  // With an alert but no title, the generic title still leads the line.
  const html = MemdaHealth.html(health, [SKILL_ALERT], { esc });
  assert.match(html, /<span class="memda-health-summary-title">Memda services<span class="mobile-health-meta"> · 1 more alert<\/span><\/span>/);
  assert.doesNotMatch(html, /AI provider|timed out<\/span>/);
});

test('the body keeps every health action with its data-memda-health-action attribute', () => {
  const health = healthWith({
    disabled_skills: [SKILL_ALERT],
    system_alerts: [SLACK_ALERT],
    counts: { total: 3, current: 1, disabled_skills: 1, integration: 0, provider_history: 0, system: 1 },
  });
  const html = MemdaHealth.html(health, [ISSUE, SKILL_ALERT, SLACK_ALERT], { esc });

  assert.match(html, /<div class="memda-health-body">/);
  assert.match(html, /data-memda-health-action="test-provider"[^>]*>Test DeepSeek</);
  assert.match(html, /data-memda-health-action="dismiss-current"/);
  assert.match(html, /data-memda-health-action="enable-skill" data-memda-health-alert-id="mcp-scan:skill_disabled:1"[^>]*>Re-enable</);
  assert.match(html, /data-memda-health-action="repair-alert" data-memda-health-alert-id="slack:owner_identity:1"[^>]*>Fix</);
  // Setup is the plain /setup.html link in the current-issue actions and the row action.
  assert.match(html, /href="\/setup.html"/);
});

test('the current-issue Actions block is present only when there is a current issue', () => {
  const withIssue = MemdaHealth.html(healthWith(), [SKILL_ALERT], { esc });
  assert.match(withIssue, /mobile-health-current/);
  const withoutIssue = MemdaHealth.html(healthWith({ current_issue: null }), [SKILL_ALERT], { esc });
  assert.doesNotMatch(withoutIssue, /mobile-health-current/);
});

test('everything in the banner is escaped through opts.esc', () => {
  const health = healthWith({ title: '<script>alert(1)</script>', message: '<b>bold</b>' });
  const html = MemdaHealth.html(health, [SKILL_ALERT], { esc });
  assert.ok(!html.includes('<script>'), 'no raw <script> survives');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;bold&lt;\/b&gt;/);
});

test('signature is order-independent and changes when an alert is added', () => {
  const health = healthWith({ current_issue: null });
  const a = { id: 'alert-a' };
  const b = { id: 'alert-b' };
  assert.equal(MemdaHealth.signature(health, [a, b]), MemdaHealth.signature(health, [b, a]));
  assert.notEqual(MemdaHealth.signature(health, [a]), MemdaHealth.signature(health, [a, b]));
  // The level is part of the identity.
  assert.notEqual(MemdaHealth.signature(healthWith({ current_issue: null, level: 'error' }), [a]), MemdaHealth.signature(healthWith({ current_issue: null, level: 'warning' }), [a]));
});

test('app.js no longer defines the moved renderer, and index.html loads memda-health.js before app.js', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  for (const name of ['memdaHealthGroupHtml', 'memdaHealthCountMeta', 'memdaHealthItemActionHtml']) {
    assert.ok(!new RegExp(`function\\s+${name}\\s*\\(`).test(appJs), `app.js must not define ${name}`);
  }
  assert.match(appJs, /window\.CTMMemdaHealth/, 'app.js renders through the shared module');

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  const moduleIndex = indexHtml.indexOf('<script src="/m/memda-health.js');
  const appIndex = indexHtml.indexOf('<script src="/m/app.js');
  assert.ok(moduleIndex !== -1, 'index.html loads memda-health.js');
  assert.ok(appIndex !== -1, 'index.html loads app.js');
  assert.ok(moduleIndex < appIndex, 'memda-health.js loads before app.js');

  const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
  assert.ok(swJs.includes('/m/memda-health.js?v=__CTM_MOBILE_ASSET__'), 'sw.js precaches memda-health.js');
});

test('app.js remembers the banner open-state signature through a capture-phase toggle listener', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  // The open state is keyed on a signature (same set keeps it open, a new set closes it).
  assert.match(appJs, /state\.memda\.healthBannerOpenSig\s*=\s*event\.target\.open/);
  // `toggle` does not bubble, so it must be delegated in the capture phase.
  assert.match(appJs, /addEventListener\('toggle',[\s\S]*?\},\s*true\)/);
});
