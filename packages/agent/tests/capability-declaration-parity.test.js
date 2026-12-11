'use strict';

// Declaration/enforcement parity.
//
// No capability may be ENFORCED (gate a tool, skip a validator, block a
// verification rung) without being DECLARED to the model in the
// "## Host capabilities" prompt block (coding/prompt-capabilities.js
// buildHostCapabilitiesSection()). This file checks parity in both
// directions plus the enforcement-site scan the brief asks for.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { buildCapabilityContext } = require('../coding/prompt-capabilities');
const hostCapabilities = require('../coding/host-capabilities');

const HOST_CAPABILITIES_PATH = require.resolve('../coding/host-capabilities.js');

// coding/prompt-capabilities.js's defaultCapabilityGaps() does
// `safeRequire('./host-capabilities')` INSIDE the function body, on every
// call — not once at its own module-load time. That means whichever module
// object currently sits at require.cache[HOST_CAPABILITIES_PATH] is exactly
// what buildCapabilityContext({}) (no injected capabilityGaps) will read.
//
// Tests that need to force a verdict get a FRESH host-capabilities module
// per test (delete-cache-then-require), and mutate ONLY that fresh
// instance. This deliberately never tries to hand a forced-then-restored
// probe back onto the pre-existing shared singleton (`hostCapabilities`
// above) — reassigning what's in require.cache without also updating every
// module-scope reference already holding the old object is exactly the
// footgun that produces "my override silently stopped taking effect" bugs.
// Deleting the cache entry again in afterEach is enough: the NEXT test (or
// the next test file, if run together) gets a pristine reload with all
// real built-in probes, and this file's own read-only assertions below use
// `hostCapabilities` (the module object captured once at file-require
// time), which stays fully functional as a registry even after the cache
// entry pointing at it is gone.
function freshHostCapabilities() {
  delete require.cache[HOST_CAPABILITIES_PATH];
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(HOST_CAPABILITIES_PATH);
}

test.afterEach(() => {
  delete require.cache[HOST_CAPABILITIES_PATH];
});

function forceVerdict(hc, id, verdict) {
  const known = hc.knownCapabilities().find((c) => c.id === id);
  assert.ok(known, `precondition: '${id}' must already be a registered capability`);
  hc.registerCapability({
    id,
    tools: known.tools,
    evidenceClasses: known.evidenceClasses,
    eager: known.eager,
    probe: async () => verdict,
  });
}

function idsInBlock(text) {
  // Every declared capability line is `- \`<id>\` — STATE: ...` per
  // formatCapabilityGapLine() in coding/prompt-capabilities.js.
  const ids = [];
  const re = /^- `([^`]+)`/gm;
  let m;
  while ((m = re.exec(text))) ids.push(m[1]);
  return ids;
}

test('every capability id named in the "## Host capabilities" block resolves to a real registry id', async () => {
  const hc = freshHostCapabilities();
  forceVerdict(hc, 'browser.headless', {
    state: 'unavailable', reason: 'binary_missing',
    detail: 'No Chromium-based browser found.', remedy: 'Install Chrome.',
    evidence: [], limitations: [],
  });
  forceVerdict(hc, 'pdf.poppler', {
    state: 'degraded', reason: 'artifact_not_produced',
    detail: 'Some poppler tools are unusable.', remedy: 'Install poppler.',
    evidence: [], limitations: [],
  });
  // Probe once so knownCapabilities() (which only reports ALREADY-probed
  // verdicts) actually carries the forced verdict.
  await hc.getCapability('browser.headless');
  await hc.getCapability('pdf.poppler');

  const context = buildCapabilityContext({});
  const block = context.slice(context.indexOf('## Host capabilities'));
  const declaredIds = idsInBlock(block);
  assert.ok(declaredIds.length >= 2, `expected at least the 2 forced gaps in the block, got: ${JSON.stringify(declaredIds)}`);

  const registryIds = new Set(hc.knownCapabilities().map((c) => c.id));
  for (const id of declaredIds) {
    assert.ok(registryIds.has(id), `prompt block names '${id}', which does not resolve to a registered capability`);
  }
});

test('every unavailable/degraded registry verdict (once probed) appears in the block', async () => {
  const hc = freshHostCapabilities();
  forceVerdict(hc, 'net.egress', {
    state: 'unavailable', reason: 'egress_disabled',
    detail: 'Network policy blocks external egress.', remedy: 'Allowlist this host.',
    evidence: [], limitations: [],
  });
  forceVerdict(hc, 'lsp.typescript', {
    state: 'unavailable', reason: 'broken',
    detail: "LSP server 'typescript' is marked broken.", remedy: '',
    evidence: [], limitations: [],
  });
  await hc.getCapability('net.egress');
  await hc.getCapability('lsp.typescript');

  const context = buildCapabilityContext({});
  for (const id of ['net.egress', 'lsp.typescript']) {
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(context, new RegExp('`' + escaped + '`'), `expected '${id}' (probed, unavailable) to be declared in the prompt block`);
  }
});

test('no capability is enforced (gates a tool/validator/rung by hardcoded id) without being a registered capability id', () => {
  // Scan the known enforcement sites for hardcoded capability-id string
  // literals used to gate behaviour, and require each one to be a real,
  // registered capability id. This is the concrete "enforced implies
  // declared" check: since declaration (buildCapabilityContext) is driven
  // 1:1 off the SAME registry (knownCapabilities()), any id that is a real
  // registry id is automatically declarable — the risk this test guards
  // against is a hardcoded enforcement string that TYPOS or DRIFTS away
  // from the registry (e.g. 'browser.headles'), which would silently never
  // fire the enforcement AND never be declared, so nothing else would ever
  // catch it.
  const registryIds = new Set(hostCapabilities.knownCapabilities().map((c) => c.id));
  assert.ok(registryIds.size > 0, 'expected a non-empty registry');

  const repoRoot = path.join(__dirname, '..');
  const enforcementFiles = [
    'coding-orchestrator.js',
    'coding/verification-ladder.js',
    'coding/finalization-service.js',
    'coding/stream-processor.js',
    'coding/tool-execution-controller.js',
  ].map((rel) => path.join(repoRoot, rel));

  // Matches string literals passed to getCapability(...) or to a
  // *Capabilities.has(...) check — the two concrete enforcement shapes
  // found in this codebase today: coding-orchestrator.js's
  // `getCapability('browser.headless')` and verification-ladder.js's
  // `unavailableCapabilities.has('browser.headless')`. Deliberately NOT a
  // generic `.has(`/`===` scan: this repo uses `.has()`/`===` on plenty of
  // unrelated string sets (e.g. tool-execution-controller.js's
  // `hook === 'tool.before'`), and matching those would produce false
  // "enforced without being declared" findings unrelated to host
  // capabilities.
  const idLiteralRe = /(?:getCapability\(|[A-Za-z]*[Cc]apabilit(?:y|ies)\.has\()\s*['"]([a-z][a-z0-9_-]*\.[a-z0-9_.-]+)['"]/g;

  const found = [];
  for (const file of enforcementFiles) {
    const text = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = idLiteralRe.exec(text))) {
      found.push({ file: path.relative(repoRoot, file), id: m[1] });
    }
  }

  assert.ok(found.length > 0, 'expected to find at least one hardcoded capability-id enforcement site to prove this scan is not vacuous');

  for (const { file, id } of found) {
    assert.ok(registryIds.has(id), `${file} hardcodes enforcement against capability id '${id}', which is NOT a registered capability — enforced without being declared`);
  }
});
