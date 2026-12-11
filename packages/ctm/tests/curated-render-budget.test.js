'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  RESUME_NARRATION_TEST_TIMEOUTS_MS,
  RESUME_NARRATION_SUITE_TIMEOUT_MS,
  HISTORY_RENDER_SUITE_TIMEOUT_MS,
  CURATED_RENDER_SUITE_TIMEOUT_MS,
  PHONE_RENDER_SPEC_CASES,
  PHONE_RENDER_SUITE_TIMEOUT_MS,
  resolveRenderGlobalTimeout,
} = require('./rendering/render-suite-budget');

test('curated render watchdog uses one serial budget for one browser lifecycle', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  const curated = packageJson.scripts['test:render:smoke:curated'];
  assert.equal(Number(curated.match(/CTM_RENDER_GLOBAL_TIMEOUT_MS=(\d+)/)[1]), CURATED_RENDER_SUITE_TIMEOUT_MS);
  assert.match(curated, /--project=curated --project=curated-latency-cat/);
  assert.doesNotMatch(curated, /curated-paused-indexer/);
  assert.doesNotMatch(curated, /&&|CTM_STATE_SYNC=1/);
  const gateSource = fs.readFileSync(path.join(__dirname, '../../../tools/test-gate.sh'), 'utf8');
  const curatedGateCommands = gateSource.split('\n')
    .filter(line => /^\s*run_render_phase "ctm-render-smoke-curated" /.test(line));
  assert.equal(curatedGateCommands.length, 1, 'the gate must have one curated render phase command');
  assert.match(curatedGateCommands[0], /test-render-lane\.js.*--project curated --project curated-latency-cat/,
    'the matched gate phase must invoke the curated render lane');
  const gateBudget = curatedGateCommands[0].match(/--budget-ms\s+(\d+)(?=["\s]|$)/);
  assert.ok(gateBudget, 'the curated gate phase must declare a numeric --budget-ms');
  assert.equal(Number(gateBudget[1]), CURATED_RENDER_SUITE_TIMEOUT_MS,
    'the curated gate phase budget must match the curated suite watchdog budget');
  assert.ok(CURATED_RENDER_SUITE_TIMEOUT_MS > HISTORY_RENDER_SUITE_TIMEOUT_MS);
  assert.ok(resolveRenderGlobalTimeout({ env: {} }) >= (14 * 60000) + 60000);
});

test('every curated Playwright command uses the rendering config without latency stress benchmarks', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  const commands = packageJson.scripts['test:render:smoke:curated'].split(' && ')
    .filter(command => /(?:^|\s)playwright test/.test(command));
  // Gate host: npm run puts node_modules/.bin first, so the script calls
  // `playwright` directly (the pinned runtime ships no npx). An empty filter would make this vacuous.
  assert.ok(commands.length > 0, 'test:render:smoke:curated must run at least one playwright command');
  for (const command of commands) {
    assert.match(command, /(?:^|\s)playwright test --config tests\/rendering\/playwright\.config\.js/);
  }
  assert.doesNotMatch(commands.join(' && '), /typing-supersede-chain|verify-latency-assertion-bites/);
});

// The conversation-view-no-phantom-space.spec.js pin:
// it must run in the pre-push
// curated lane, not just on a manual /ctm-dev pass. Main consolidated the lane
// into Playwright projects, so the pin is on the `curated` project's testMatch
// and on the budget formula carrying the spec's body timeout.
test('conversation-view-no-phantom-space.spec.js is in the curated Playwright project and its budget', () => {
  const config = require('./rendering/playwright.config.js');
  const curated = config.projects.find((project) => project.name === 'curated');
  assert.ok(curated, 'curated project exists');
  assert.ok(curated.testMatch.includes('scenarios/conversation-view-no-phantom-space.spec.js'),
    'the phantom-space spec is missing from the curated project testMatch');
  const budgetSource = fs.readFileSync(path.join(__dirname, 'rendering/render-suite-budget.js'), 'utf8');
  assert.match(budgetSource, /CURATED_RENDER_SUITE_TIMEOUT_MS = [^;]*CONVERSATION_PHANTOM_SPACE_TEST_TIMEOUT_MS/s,
    'the curated budget must carry the phantom spec body timeout');
});

// The turn-addressed history scroll-to-beginning spec (2 test() cases) is in
// the pre-push curated lane and its body timeouts are carried by the curated budget.
test('conversation-scroll-to-beginning.spec.js is in the curated Playwright project and its budget', () => {
  const config = require('./rendering/playwright.config.js');
  const curated = config.projects.find((project) => project.name === 'curated');
  assert.ok(curated.testMatch.includes('scenarios/conversation-scroll-to-beginning.spec.js'),
    'the scroll-to-beginning spec is missing from the curated project testMatch');
  const budgetSource = fs.readFileSync(path.join(__dirname, 'rendering/render-suite-budget.js'), 'utf8');
  assert.match(budgetSource, /CURATED_RENDER_SUITE_TIMEOUT_MS = [^;]*CONVERSATION_SCROLL_TO_BEGINNING_TEST_TIMEOUT_MS/s,
    'the curated budget must carry the scroll-to-beginning spec body timeouts');
});

// The four phone specs are in the curated lane and their case counts are in the budget.
test('the four phone specs are in the curated Playwright project and their case counts are in the budget', () => {
  const config = require('./rendering/playwright.config.js');
  const curated = config.projects.find((project) => project.name === 'curated');
  assert.ok(curated, 'curated project exists');
  for (const [spec, declared] of Object.entries(PHONE_RENDER_SPEC_CASES)) {
    assert.ok(curated.testMatch.includes(spec), `${spec} is missing from the curated project testMatch`);
    const source = fs.readFileSync(path.join(__dirname, 'rendering', spec), 'utf8');
    const counted = (source.match(/^\s*test\(/gm) || []).length;
    assert.equal(counted, declared, `${spec} declares ${declared} cases in the budget but has ${counted} test() calls`);
  }
  const defaultTimeoutMs = 60000;
  const sourceDerivedBudgetMs = Object.entries(PHONE_RENDER_SPEC_CASES).reduce((sum, [spec, cases]) => {
    const source = fs.readFileSync(path.join(__dirname, 'rendering', spec), 'utf8');
    const occurrences = source.match(/test\.setTimeout\s*\(/g) || [];
    const calls = [...source.matchAll(/test\.setTimeout\s*\(([^)]*)\)/g)];
    assert.equal(calls.length, occurrences.length, `${spec} has an unparsed test.setTimeout() call`);
    const overridesMs = calls.map((call) => {
      assert.match(call[1].trim(), /^\d+$/, `${spec} has a nonliteral test.setTimeout() override`);
      return Number(call[1].trim());
    });
    return sum + ((cases - overridesMs.length) * defaultTimeoutMs)
      + overridesMs.reduce((specSum, timeoutMs) => specSum + timeoutMs, 0);
  }, 0);
  const budgetSource = fs.readFileSync(path.join(__dirname, 'rendering/render-suite-budget.js'), 'utf8');
  assert.match(budgetSource, /CURATED_RENDER_SUITE_TIMEOUT_MS = [^;]*PHONE_RENDER_SUITE_TIMEOUT_MS/s,
    'the curated budget must carry the phone spec body timeouts');
  assert.equal(PHONE_RENDER_SUITE_TIMEOUT_MS, sourceDerivedBudgetMs,
    'the phone watchdog budget must match the referenced specs’ literal test.setTimeout() overrides');
});
