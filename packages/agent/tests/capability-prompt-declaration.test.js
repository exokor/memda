'use strict';

// Prove `buildCapabilityContext` declares host capability gaps to the
// model every turn, without ever probing them itself. A live session
// reported `browser_screenshot` "unavailable on this host" with no warning
// and no instruction about what to do instead — these tests pin the fix.

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildCapabilityContext } = require('../coding/prompt-capabilities');
const hostCapabilities = require('../coding/host-capabilities');

function browserHeadlessGap(overrides = {}) {
  return {
    id: 'browser.headless',
    state: 'unavailable',
    reason: 'binary_missing',
    detail: 'No Chromium-based browser found at standard install paths.',
    remedy: 'Install Chrome, Chromium, Edge, or Brave, or set MEMDA_CHROME_PATH.',
    evidence: ['inspectChromeCapability() -> no executable'],
    limitations: [],
    tools: ['browser_screenshot', 'browser_smoke_test'],
    ...overrides,
  };
}

function netEgressGap(overrides = {}) {
  return {
    id: 'net.egress',
    state: 'degraded',
    reason: 'partial',
    detail: 'Outbound HTTP is allowlisted.',
    remedy: '',
    evidence: [],
    limitations: [],
    tools: ['web_fetch', 'web_search'],
    ...overrides,
  };
}

test('no gaps and no prompt-referenced skills/MCP returns empty string', () => {
  const context = buildCapabilityContext({}, { capabilityGaps: () => [] });
  assert.equal(context, '');
});

test('browser.headless unavailable names capability, reason/detail, remedy, and affected tools', () => {
  const context = buildCapabilityContext({}, { capabilityGaps: () => [browserHeadlessGap()] });

  assert.match(context, /## Host capabilities/);
  assert.match(context, /`browser\.headless`/);
  assert.match(context, /UNAVAILABLE/);
  assert.match(context, /No Chromium-based browser found at standard install paths\./);
  assert.match(context, /Remedy: Install Chrome, Chromium, Edge, or Brave, or set MEMDA_CHROME_PATH\./);
  assert.match(context, /Affects: browser_screenshot, browser_smoke_test\./);
});

test('the gap block states facts and DEFERS to the standing ladder — it must not restate it', () => {
  // Inverted on 2026-08-17. This block used to own the recourse ladder, so on a
  // healthy host (no gaps) the ladder was absent entirely and a live session
  // ended a turn reporting a one-line fix it had already diagnosed. The ladder
  // now lives unconditionally in coding-prompts.js; restating it here would
  // duplicate it on every gap turn.
  const withGap = buildCapabilityContext({}, { capabilityGaps: () => [browserHeadlessGap()] });
  const withoutGap = buildCapabilityContext(
    { skills: [{ name: 'focus-mode', available: true }] },
    { capabilityGaps: () => [] },
  );

  assert.match(withGap, /These are host facts, not your failure/);
  assert.match(withGap, /Apply the standing recourse order above/);
  assert.doesNotMatch(withGap, /Order of recourse/, 'the ladder itself belongs to coding-prompts.js');
  assert.doesNotMatch(withoutGap, /These are host facts/);
  assert.doesNotMatch(withoutGap, /## Host capabilities/);
});

test('constructing the prompt triggers no capability probe', (t) => {
  const spy = t.mock.method(hostCapabilities, 'getCapability');

  // Exercise the default (uninjected) path so it's the real module wiring
  // under test, not just the test's own fake.
  const context = buildCapabilityContext({});

  assert.equal(spy.mock.callCount(), 0);
  // Sanity: on a fresh process nothing has been probed yet, so this should
  // be the empty string (no gaps, no explicit skills/MCP).
  assert.equal(context, '');
});

test('regression: gaps present alongside referenced skills/MCP leaves those sections byte-for-byte unchanged', () => {
  const resolution = {
    skills: [{ name: 'focus-mode', available: true, description: 'Workflow', source: 'user' }],
    loadedSkills: [{
      name: 'focus-mode',
      source: 'user',
      instructions: 'Read the builder journal before starting.',
    }],
    mcp: { servers: ['memda'], tools: [{ server: 'memda', tool: 'memda-search-sessions' }] },
  };

  const withoutGaps = buildCapabilityContext(resolution, { capabilityGaps: () => [] });
  const withGaps = buildCapabilityContext(resolution, { capabilityGaps: () => [browserHeadlessGap(), netEgressGap()] });

  // The prior behaviour, byte-for-byte: everything up through
  // the MCP section is unchanged when gaps are appended after it.
  assert.ok(withGaps.startsWith(withoutGaps));
  assert.match(withoutGaps, /# Dynamic Capabilities/);
  assert.match(withoutGaps, /Loaded Requested Skill Instructions/);
  assert.doesNotMatch(withoutGaps, /## Host capabilities/);

  assert.match(withGaps, /## Host capabilities/);
  assert.match(withGaps, /`net\.egress`/);
  assert.match(withGaps, /DEGRADED/);
  // net.egress gap has no remedy in this fixture, so the "Remedy:" clause
  // must be omitted for that line specifically.
  const netEgressLine = withGaps.split('\n').find((line) => line.includes('net.egress'));
  assert.ok(netEgressLine, 'expected a net.egress line in the output');
  assert.doesNotMatch(netEgressLine, /Remedy:/);
  assert.match(netEgressLine, /Affects: web_fetch, web_search\./);
});

test('rule 6: gaps with no referenced skills/MCP still produce a sensible header', () => {
  const context = buildCapabilityContext({}, { capabilityGaps: () => [browserHeadlessGap()] });

  assert.match(context, /^# Dynamic Capabilities/);
  assert.match(context, /## Host capabilities/);
  // The "user prompt explicitly referenced..." intro line only applies to
  // the skills/MCP case and must not appear when only gaps are present.
  assert.doesNotMatch(context, /The user prompt explicitly referenced skills or MCP tools\./);
});
