'use strict';
// @test-inputs: ../lib/provider-user-context.js ../public/m/app.js ../public/m/index.html ../public/js/core/provider-user-context-patterns.js ../public/js/pasted-content.js

// ONE source for the provider-injected `role=user` context patterns.
//
// Before this change the list existed twice — lib/provider-user-context.js (the server's
// `_cleanUserText` lane) and public/m/app.js, whose hand copy had drifted: it lacked
// `This session is being continued…` / `Continue from where you left off` / `Compacted`, and its
// `[Image: source:` row was looser. The phone therefore painted a continuation or compaction preamble
// as the OWNER's prompt. The list now lives once, in the shared dual-mode module the server and the
// phone both read; this spec pins that there is exactly one of it and that the phone's shipped
// classifier is the code that reads it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'm', 'app.js'), 'utf8');
const SHARED_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'provider-user-context-patterns.js'), 'utf8');
const PASTED_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'pasted-content.js'), 'utf8');

/** Claude Code's wrapper: `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n`. */
const WRAP = (body) => `\n\n<pasted_content id="0b1c">\n${body}\n</pasted_content id="0b1c">\n`;

/** The app.js function under test, run in a realm that has the shared module (and the paste recogniser). */
function loadPhoneClassifier({ shared = true } = {}) {
  const context = { console };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(PASTED_SOURCE, context, { filename: 'public/js/pasted-content.js' });
  if (shared) {
    vm.runInContext(SHARED_SOURCE, context, { filename: 'public/js/core/provider-user-context-patterns.js' });
  }
  const source = extractFunctionSource(APP_SOURCE, 'isProviderGeneratedUserContext', { kind: 'function' }).text;
  vm.runInContext(source, context, { filename: 'public/m/app.js#isProviderGeneratedUserContext' });
  const fn = vm.runInContext('isProviderGeneratedUserContext', context);
  assert.equal(typeof fn, 'function', 'public/m/app.js still ships isProviderGeneratedUserContext');
  return fn;
}

// ── (a) the server's export IS the shared module's array, by reference ────────────────────────────
test('(a) lib/provider-user-context.js re-exports the shared module array itself (same reference)', () => {
  const lib = require('../lib/provider-user-context');
  const shared = require('../public/js/core/provider-user-context-patterns.js');

  assert.ok(Array.isArray(shared.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS), 'the shared list is an array');
  assert.equal(
    lib.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS,
    shared.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS,
    'the server export and the shared export are one array, never two copies'
  );
  assert.ok(Object.isFrozen(shared.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS), 'the shared list is frozen');

  // The four rows the phone's hand copy had drifted on (three missing + the loosened image row).
  const serverText = shared.PROVIDER_GENERATED_USER_CONTEXT_PATTERNS.map((re) => String(re));
  assert.ok(serverText.includes(String(/^This session is being continued from a previous conversation\b/i)));
  assert.ok(serverText.includes(String(/^Continue from where you left off\b/i)));
  assert.ok(serverText.includes(String(/^Compacted\b/i)));
  assert.ok(serverText.includes(String(/^\[Image:\s*source:\s*(?:"[^"]+"|'[^']+'|[^\]]+)\]$/i)), 'the strict image-source row survives');

  // `<turn_aborted>` is a whole-text marker, not a prefix pattern, so it is exported separately.
  assert.ok(shared.TURN_ABORTED_PATTERN instanceof RegExp);
  assert.equal(shared.TURN_ABORTED_PATTERN.test('<turn_aborted>user</turn_aborted>'), true);
  assert.equal(shared.TURN_ABORTED_PATTERN.test('<turn_aborted>no closer'), false, 'the marker must be the WHOLE text');
});

// ── (b) the phone keeps no second copy ───────────────────────────────────────────────────────────
test('(b) public/m/app.js no longer declares its own regex-literal pattern list', () => {
  assert.doesNotMatch(APP_SOURCE, /PROVIDER_GENERATED_USER_CONTEXT_PATTERNS\s*=\s*\[/,
    'no local `PROVIDER_GENERATED_USER_CONTEXT_PATTERNS = [` array');
  for (const literal of ['/^<environment_context>/', '/^<permissions instructions>/', '/^<skills_instructions>/', '/^Compacted\\b/', '/^<turn_aborted>']) {
    assert.equal(APP_SOURCE.includes(literal), false, `app.js must not carry the regex literal ${literal}`);
  }
  assert.match(APP_SOURCE, /window\.ProviderUserContextPatterns/, 'the phone reads the shared global');
});

// ── (c) the SHIPPED app.js function, against the shared list ─────────────────────────────────────
test('(c) the shipped phone classifier drops continuation/compaction/context rows the server drops', () => {
  const isProviderGeneratedUserContext = loadPhoneClassifier();

  // The three rows the stale hand copy lacked, plus a wrapped provider envelope.
  assert.equal(isProviderGeneratedUserContext('This session is being continued from a previous conversation that ran out of context.'), true);
  assert.equal(isProviderGeneratedUserContext('Continue from where you left off.'), true);
  assert.equal(isProviderGeneratedUserContext('Compacted (ctrl+o to see full summary)'), true);
  assert.equal(isProviderGeneratedUserContext(WRAP('<environment_context>\n<os>linux</os>\n</environment_context>')), true);

  // The owner's own words are never hidden — anchored prefix rules, and a sole paste body only.
  assert.equal(isProviderGeneratedUserContext('fix the header please'), false);
  assert.equal(isProviderGeneratedUserContext('please Continue from where you left off'), false);
  assert.equal(isProviderGeneratedUserContext(WRAP('fix the header please')), false);
});

test('(c) a shell booted without the shared global classifies on an empty list instead of throwing', () => {
  const bare = loadPhoneClassifier({ shared: false });
  assert.equal(bare('This session is being continued from a previous conversation'), false, 'no shared list, no drop');
  assert.equal(bare('fix the header please'), false);
});

// ── (d) the page loads the module before the script that reads it ────────────────────────────────
test('(d) public/m/index.html loads the shared module as a classic script before app.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'm', 'index.html'), 'utf8');
  const shared = html.indexOf('<script src="/js/core/provider-user-context-patterns.js?v=__CTM_MOBILE_ASSET__"></script>');
  const app = html.indexOf('<script src="/m/app.js?v=__CTM_MOBILE_ASSET__"></script>');
  assert.ok(shared > 0, 'index.html loads the shared pattern module');
  assert.ok(app > shared, 'and loads it before app.js');
});
