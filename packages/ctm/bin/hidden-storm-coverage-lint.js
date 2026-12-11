#!/usr/bin/env node
'use strict';

// Coverage guard for the
// hidden-render storm fixture.
//
// The hidden-render storm (tests/rendering/scenarios/hidden-render-storm.spec.js) replays
// tests/rendering/fixtures/hidden-storm.js through the page's REAL WebSocket receive path, so the
// fixture is only as good as its agreement with the dispatcher it feeds. This check slices
// `_createWebSocketMessageDispatcher` out of the dashboard client source, collects every
// `case '<type>'` label of the dispatch switch inside `_dispatchWebSocketMessage`, and requires
// each one to be in exactly one bucket:
//   * a type produced by buildStorm(['s1','s2'])  (replayed by the storm), or
//   * a key of EXEMPT                            (deliberately not replayed, with a reason).
// It also fails on a STALE EXEMPT key (a type the dispatcher no longer has), on an empty or
// multi-line reason, and on a storm that is short, malformed, nondeterministic, carries a terminal
// data plane, or stops addressing the ids it is given.
//
// It lives in bin/ (not tests/) on purpose: test-hygiene rule H-5 classifies a "test" that only
// parses production source text as a lint, not a test. The instrumentation is a lint, so it is a
// lint — tests/hidden-render-storm-coverage.test.js was deleted and this file is its replacement.
//
// Out of scope by design: the wake-digest dispatcher (`_applyWakeDigestEvent`) and
// `window.CtmWsWakeDigestDispatch` have their own case lists; only the main dispatcher is audited.
//
// Usage: node bin/hidden-storm-coverage-lint.js

const path = require('node:path');
const { readDashboardClientSource } = require('./dashboard-client-source');
const { extractFunctionSource, maskStringsAndComments } = require('../../../tools/source-slice');
const { buildStorm, EXEMPT, STORM_MIN_MESSAGES } = require('../tests/rendering/fixtures/hidden-storm');

const PROJECT_ROOT = path.join(__dirname, '..');
// Small ids on purpose: buildStorm fills to >= STORM_MIN_MESSAGES for any caller, and the two-id
// storm is the smallest one that must still cover the whole dispatch table.
const STORM_IDS = ['s1', 's2'];
const ADDRESSING_IDS = ['alpha', 'beta'];
const ID_KEYS = ['id', 'sessionId', 'ctmSessionId'];
const TERMINAL_PLANES = ['output', 'frame', 'frame-v2', 'snapshot'];
// A dispatcher with fewer labels than this means the slice broke (renamed factory, moved switch):
// fail loudly instead of reporting a vacuous pass over an empty case list.
const MIN_DISPATCHER_CASES = 50;

const failures = [];
const fail = (message) => failures.push(message);

// The switch inside `_dispatchWebSocketMessage` (a nested function of the dispatcher factory) —
// NOT the first `switch (msg.type)` anywhere in the source, which also has the wake-digest one.
function dispatchSwitchBody(source) {
  const dispatcher = extractFunctionSource(source, '_createWebSocketMessageDispatcher', { kind: 'function' }).text;
  const switchAt = dispatcher.indexOf('switch (msg.type) {');
  if (switchAt <= 0) throw new Error('expected a `switch (msg.type)` inside _createWebSocketMessageDispatcher');
  const open = dispatcher.indexOf('{', switchAt);
  // Walk the masked text so a `{`/`}` inside a string, template or comment cannot desync the depth.
  const masked = maskStringsAndComments(dispatcher);
  if (masked.length !== dispatcher.length) throw new Error('maskStringsAndComments must preserve offsets');
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) return dispatcher.slice(switchAt, i + 1);
    }
  }
  throw new Error('unterminated `switch (msg.type)` in _createWebSocketMessageDispatcher');
}

function dispatcherCaseLabels(source) {
  const body = dispatchSwitchBody(source);
  return [...body.matchAll(/case\s+'([^']+)'\s*:/g)].map((match) => match[1]);
}

// JSON.stringify throws on a cycle or a BigInt; walk for exactly those two so the check needs no
// try/catch (the fixture is a literal tree, so a throwing toJSON is not a case worth carrying).
function unserialisableIssue(value, trail = '$', stack = new Set()) {
  if (typeof value === 'bigint') return `${trail} is a BigInt`;
  if (typeof value !== 'object' || value === null) return null;
  if (stack.has(value)) return `${trail} is a circular reference`;
  stack.add(value);
  for (const [key, child] of Object.entries(value)) {
    const issue = unserialisableIssue(child, `${trail}.${key}`, stack);
    if (issue) { stack.delete(value); return issue; }
  }
  stack.delete(value);
  return null;
}

function checkCoverage(labels, stormTypes, exemptKeys) {
  if (labels.length < MIN_DISPATCHER_CASES) {
    fail(`expected the dispatcher to still have its case list, found ${labels.length} labels`);
    return;
  }
  const duplicates = labels.filter((label, index) => labels.indexOf(label) !== index);
  if (duplicates.length) fail(`the dispatcher has duplicate case label(s): ${[...new Set(duplicates)].join(', ')}`);

  const uncovered = labels.filter((label) => !stormTypes.has(label) && !exemptKeys.includes(label));
  if (uncovered.length) {
    fail(`dispatcher case(s) land in neither the storm fixture nor EXEMPT: ${uncovered.join(', ')}`);
  }
  const both = labels.filter((label) => stormTypes.has(label) && exemptKeys.includes(label));
  if (both.length) fail(`dispatcher case(s) are both replayed and exempt (pick one): ${both.join(', ')}`);
}

function checkExempt(labels) {
  const labelSet = new Set(labels);
  const stale = Object.keys(EXEMPT).filter((key) => !labelSet.has(key));
  if (stale.length) fail(`EXEMPT names dispatcher case(s) that no longer exist: ${stale.join(', ')}`);

  for (const [key, reason] of Object.entries(EXEMPT)) {
    if (typeof reason !== 'string') { fail(`EXEMPT["${key}"] must be a string reason`); continue; }
    if (!reason.trim().length) fail(`EXEMPT["${key}"] must carry a non-empty reason`);
    if (reason.includes('\n')) fail(`EXEMPT["${key}"] reason must be one line`);
  }
}

function checkStorm(messages) {
  if (messages.length < STORM_MIN_MESSAGES) {
    fail(`expected >= ${STORM_MIN_MESSAGES} storm messages, got ${messages.length}`);
  }
  for (const [index, message] of messages.entries()) {
    if (typeof message !== 'object' || message === null) { fail(`storm[${index}] must be an object`); continue; }
    if (typeof message.type !== 'string' || !message.type.length) fail(`storm[${index}] must carry a non-empty string type`);
    const issue = unserialisableIssue(message);
    // The spec replays these through `JSON.stringify` into the real onmessage.
    if (issue) fail(`storm[${index}] must serialise: ${issue}`);
  }
  const covered = [...new Set(messages.map((message) => message.type))];
  const terminal = TERMINAL_PLANES.filter((plane) => covered.includes(plane));
  if (terminal.length) fail(`the storm must not carry the terminal data plane(s): ${terminal.join(', ')}`);

  // Deterministic: the same ids produce the same array (a failure must be reproducible).
  const replay = buildStorm(STORM_IDS).map((message) => message.type);
  const original = messages.map((message) => message.type);
  if (replay.length !== original.length || replay.some((type, index) => type !== original[index])) {
    fail('buildStorm is not deterministic: a second call with the same ids returned a different array');
  }
}

function checkAddressing(ids) {
  const addressed = new Set();
  for (const message of buildStorm(ids)) {
    for (const key of ID_KEYS) {
      if (ids.includes(message?.[key])) addressed.add(message[key]);
    }
    for (const row of Array.isArray(message?.sessions) ? message.sessions : []) {
      if (row && ids.includes(row.id)) addressed.add(row.id);
    }
  }
  const missing = ids.filter((id) => !addressed.has(id));
  if (missing.length) fail(`the storm never addresses these ids: ${missing.join(', ')}`);
}

function run() {
  let source;
  try {
    source = readDashboardClientSource(PROJECT_ROOT);
  } catch (error) {
    console.error('[hidden-storm-coverage-lint] FAIL');
    console.error(`  cannot read the dashboard client source: ${error.message}`);
    process.exit(1);
  }

  let labels;
  try {
    labels = dispatcherCaseLabels(source);
  } catch (error) {
    console.error('[hidden-storm-coverage-lint] FAIL');
    console.error(`  cannot locate the WebSocket dispatcher case table: ${error.message}`);
    process.exit(1);
  }

  const messages = buildStorm(STORM_IDS);
  checkCoverage(labels, new Set(messages.map((message) => message.type)), Object.keys(EXEMPT));
  checkExempt(labels);
  checkStorm(messages);
  checkAddressing(ADDRESSING_IDS);

  if (failures.length) {
    console.error('[hidden-storm-coverage-lint] FAIL');
    for (const failure of failures) console.error(`  ${failure}`);
    process.exit(1);
  }
  console.log(`[hidden-storm-coverage-lint] ok (${labels.length} dispatcher cases, `
    + `${messages.length} storm messages, ${Object.keys(EXEMPT).length} exempt)`);
}

run();
