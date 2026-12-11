'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { requireGitObject } = require('../tests/helpers/git-history');
const { extractFunctionSource } = require('../tests/helpers/source-slice');

const repoRoot = path.join(__dirname, '..', '..', '..');
const current = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');

// BASE_COMMIT pins the pre-fix source for the non-vacuity assertions below. It is a commit of the
// source layout (`claude-task-manager/server.js`), so it is absent from a fresh export history and
// those assertions skip there (the shared helper's documented contract). Insert the base commit's
// own sha to run them.
const BASE_COMMIT = '0000000000000000000000000000000000000000';

function baselineSource() {
  try {
    return childProcess.execFileSync('git', [
      '-C', repoRoot,
      'show', `${BASE_COMMIT}:claude-task-manager/server.js`,
    ], { env: sanitizedGitEnv(), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  } catch (error) {
    assert.fail(`Required non-vacuity base ${BASE_COMMIT} is unavailable. Fetch full local history before running this test.\n`
      + String(error && error.message || error));
  }
}

function suppressionBlock(source) {
  const start = source.indexOf('const CTM_UI_REFRESH_ACTIVITY_SUPPRESS_MS');
  const end = source.indexOf('const NON_BLOCKING_WAITING_INPUT_STALE_MS', start);
  assert.ok(start >= 0 && end > start, 'suppression block missing');
  return source.slice(start, end);
}

function suppressionHarness(source) {
  let now = 0;
  const context = {
    Date: { now: () => now },
    process: { env: {} },
    recordSessionDiagnostic() {},
  };
  vm.runInNewContext(
    suppressionBlock(source)
      + '\nthis.mark = _markCtmUiRefreshActivitySuppression;'
      + '\nthis.suppress = _suppressCtmUiRefreshActivity;',
    context,
  );
  return {
    setNow(value) { now = value; },
    mark: context.mark,
    suppress: context.suppress,
  };
}


test('E14 non-vacuity: pre-fix suppression starves indefinitely while current opens cooldown edges', (t) => {
  if (!requireGitObject(BASE_COMMIT, t)) return;
  const oldHarness = suppressionHarness(baselineSource());
  const newHarness = suppressionHarness(current);
  const oldSession = { id: 'e14-old' };
  const newSession = { id: 'e14-new' };
  let oldUnsuppressed = 0;
  let newUnsuppressed = 0;
  for (let now = 0; now <= 60_000; now += 2_000) {
    for (const [harness, session] of [[oldHarness, oldSession], [newHarness, newSession]]) {
      harness.setNow(now);
      harness.mark(session, 'resize');
    }
    if (!oldHarness.suppress(oldSession)) oldUnsuppressed += 1;
    if (!newHarness.suppress(newSession)) newUnsuppressed += 1;
  }
  assert.equal(oldUnsuppressed, 0, 'the pinned base must reproduce permanent starvation');
  assert.ok(newUnsuppressed > 0, 'current must restore activity during bounded cooldowns');
});

test('E14 non-vacuity: pre-fix prompt regex leaks queued lines while current has no Claude glyph pattern at all', (t) => {
  if (!requireGitObject(BASE_COMMIT, t)) return;
  const old = baselineSource();
  const patternBlock = old.slice(
    old.indexOf('const IDLE_PROMPT_PATTERNS = ['),
    old.indexOf('const IDLE_NOTIFY_DELAY_MS'),
  );
  assert.match(patternBlock, /\{ pattern: \/❯\//,
    'the pinned base must still contain the incident-causing unanchored matcher');
  assert.equal(/❯/.test('❯ /tl-commit'), true);

  // The anchored matcher was deleted too: current has no glyph-based idle pattern, and a
  // queued composer line is not a ready composer.
  const currentBlock = current.slice(
    current.indexOf('const IDLE_PROMPT_PATTERNS = ['),
    current.indexOf('const IDLE_NOTIFY_DELAY_MS'),
  );
  assert.doesNotMatch(currentBlock, /❯|›/);
  const claudeDetector = require('../workers/state-detectors/claude-code.js');
  assert.equal(claudeDetector.detectReadyComposer('❯ /tl-commit'), false);
  assert.equal(claudeDetector.detectReadyComposer('❯ commit it once the rerun confirms'), false);
});
