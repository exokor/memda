'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  RESUME_NARRATION_SUITE_TIMEOUT_MS,
  RESUME_NARRATION_TEST_TIMEOUTS_MS,
  HISTORY_RENDER_GROUPS,
  HISTORY_RENDER_SUITE_TIMEOUT_MS,
  CURATED_CORE_SUITE_TIMEOUT_MS,
  CURATED_RENDER_SUITE_TIMEOUT_MS,
  CONVERSATION_PHANTOM_SPACE_TEST_TIMEOUT_MS,
  CONVERSATION_SCROLL_TO_BEGINNING_TEST_TIMEOUT_MS,
  PHONE_RENDER_SUITE_TIMEOUT_MS,
  resolveRenderGlobalTimeout,
} = require('./rendering/render-suite-budget');
const { resolveRenderGlobalTimeoutMs } = require('./rendering/helpers/release-run-preload');

test('resume narration receives its declared suite budget while smoke remains gate-bounded', () => {
  assert.equal(RESUME_NARRATION_SUITE_TIMEOUT_MS, 450000);
  assert.deepEqual(RESUME_NARRATION_TEST_TIMEOUTS_MS, { N1: 120000, N2: 150000, N3: 120000 });
  assert.equal(RESUME_NARRATION_SUITE_TIMEOUT_MS, Object.values(RESUME_NARRATION_TEST_TIMEOUTS_MS).reduce((sum, value) => sum + value, 0) + 60000);
  assert.equal(resolveRenderGlobalTimeout({ env: { CTM_RENDER_GLOBAL_TIMEOUT_MS: '240000' } }), 240000);
  assert.equal(resolveRenderGlobalTimeout({ env: {} }), 20 * 60000);
  for (const value of ['invalid', '0', '-1', 'Infinity']) {
    assert.equal(resolveRenderGlobalTimeout({ env: { CTM_RENDER_GLOBAL_TIMEOUT_MS: value } }), 20 * 60000);
  }
});

test('release preload and config budget share legacy normal and soak semantics', () => {
  const matrix = [
    [{}, 20 * 60000],
    [{ CTM_RENDER_GLOBAL_TIMEOUT_MS: '240000' }, 240000],
    [{ CTM_RENDER_GLOBAL_TIMEOUT_MS: '-1' }, 20 * 60000],
    [{ CTM_RENDER_GLOBAL_TIMEOUT_MS: 'Infinity' }, 20 * 60000],
    [{ CTM_RENDER_GLOBAL_TIMEOUT_MS: '0x10' }, 16],
    [{ SOAK_DURATION_MINUTES: '5' }, 15 * 60000],
    [{ SOAK_DURATION_MINUTES: '5', CTM_RENDER_GLOBAL_TIMEOUT_MS: '-1' }, -1],
    [{ SOAK_DURATION_MINUTES: '5', CTM_RENDER_GLOBAL_TIMEOUT_MS: 'Infinity' }, Infinity],
    [{ SOAK_DURATION_MINUTES: '5', CTM_RENDER_GLOBAL_TIMEOUT_MS: '0x10' }, 16],
    [{ SOAK_DURATION_MINUTES: '0x10' }, 26 * 60000],
  ];
  for (const [env, expected] of matrix) {
    assert.equal(resolveRenderGlobalTimeout({ env }), expected, `config budget ${JSON.stringify(env)}`);
    assert.equal(resolveRenderGlobalTimeoutMs(env), expected, `preload budget ${JSON.stringify(env)}`);
  }
});

test('history render suite derives its group budget from case counts and seam overrides', () => {
  assert.deepEqual(HISTORY_RENDER_GROUPS, {
    historySeam: { cases: 7, defaultTimeoutMs: 60000, overridesMs: [120000, 120000] },
    nativeFirstWheel: { cases: 5, defaultTimeoutMs: 60000, overridesMs: [120000, 120000, 120000] },
    neverWiped: { cases: 2, defaultTimeoutMs: 60000, overridesMs: [] },
  });
  assert.equal(HISTORY_RENDER_SUITE_TIMEOUT_MS, 1200000);
  const seamSource = fs.readFileSync(path.join(__dirname, 'rendering/scenarios/terminal-history-top-edge-seam.spec.js'), 'utf8');
  const nativeSource = fs.readFileSync(path.join(__dirname, 'rendering/scenarios/terminal-scroll-native-first.spec.js'), 'utf8');
  const neverWipedSource = fs.readFileSync(path.join(__dirname, 'rendering/scenarios/terminal-scrollback-never-wiped.spec.js'), 'utf8');
  const configSource = fs.readFileSync(path.join(__dirname, 'rendering/playwright.config.js'), 'utf8');
  assert.equal((seamSource.match(/\n  test\(/g) || []).length, 7);
  assert.equal((seamSource.match(/test\.setTimeout\(120000\)/g) || []).length, 2);
  assert.match(nativeSource, /const AGENT_KINDS = \['codex', 'claude'\]/);
  assert.match(nativeSource, /for \(let run = 1; run <= 3; run \+= 1\)/);
  assert.equal((nativeSource.match(/\n  test\(/g) || []).length, 2);
  assert.equal((nativeSource.match(/test\.setTimeout\(120_000\)/g) || []).length, 1);
  assert.equal((neverWipedSource.match(/\n  test\('/g) || []).length, 2);
  assert.equal((neverWipedSource.match(/test\.setTimeout\(60000\)/g) || []).length, 2);
  assert.match(configSource, /timeout: 60000/);
});

test('resume narration retains hang timeouts without wall-clock performance assertions', () => {
  const source = fs.readFileSync(path.join(__dirname, 'rendering/scenarios/resume-narration.spec.js'), 'utf8');
  for (const key of ['N1', 'N2', 'N3']) assert.ok(source.includes('test.setTimeout(RESUME_NARRATION_TEST_TIMEOUTS_MS.' + key + ')'));
  assert.doesNotMatch(source, /toBeLessThan(?:OrEqual)?\((?:100|250|300|500|1500)\)/);
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const curated = packageJson.scripts['test:render:smoke:curated'];
  assert.equal(Number(curated.match(/CTM_RENDER_GLOBAL_TIMEOUT_MS=(\d+)/)[1]), CURATED_RENDER_SUITE_TIMEOUT_MS);
  assert.match(curated, /--project=curated --project=curated-latency-cat/);
  assert.doesNotMatch(curated, /curated-paused-indexer/);
  assert.doesNotMatch(curated, /&&|CTM_STATE_SYNC=1|verify-latency-assertion-bites|typing-supersede-chain/);
});


test('consolidated curated watchdog derives one serial budget from selected work and lifecycle slack', () => {
  assert.equal(CURATED_CORE_SUITE_TIMEOUT_MS, 21 * 60000);
  assert.equal(CURATED_RENDER_SUITE_TIMEOUT_MS,
    CURATED_CORE_SUITE_TIMEOUT_MS + RESUME_NARRATION_SUITE_TIMEOUT_MS + HISTORY_RENDER_SUITE_TIMEOUT_MS
    + CONVERSATION_PHANTOM_SPACE_TEST_TIMEOUT_MS // Spec in the curated project
    + CONVERSATION_SCROLL_TO_BEGINNING_TEST_TIMEOUT_MS // scroll-to-beginning spec in the curated project
    + PHONE_RENDER_SUITE_TIMEOUT_MS // The phone specs in the curated project (eight spec files, 123 cases, since the landscape spec was split in two)
    + (4 * 60000));
});
