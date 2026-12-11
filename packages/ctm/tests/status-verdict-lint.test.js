'use strict';

// The verdict-ownership lint's own self-test. A fixture that builds a session verdict
// outside the ledger fails; spine reads and client derivations are count-ceilinged; and raising a ceiling outside an
// isolated commit is refused by the gate (tools/check-isolated-commit.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../bin/status-verdict-lint.js');
const projectRoot = path.join(__dirname, '..');
const realConfig = JSON.parse(fs.readFileSync(path.join(projectRoot, 'lint', 'status-verdict.config.json'), 'utf8'));

// The three real-tree tests below would otherwise scan the whole project three times (CPU-bound, ~23 s of the file's
// unit-tier budget). `lint.run` parses exactly the file at `realConfigPath` and calls `scanProject(projectRoot, config)`
// with it, so the scan it returns is identical to a fresh `lint.scanProject(projectRoot, realConfig)` -- and it returns
// `scan` in every mode. Memoize it lazily, so whichever real-tree test runs first pays for the single scan and test
// order stays irrelevant.
const realConfigPath = path.join(projectRoot, 'lint', 'status-verdict.config.json');
let realTreeCheckResult;
const realTreeCheck = () => (realTreeCheckResult ??= lint.run({ projectRoot, configPath: realConfigPath, mode: 'check' }));

function fixture(files = {}, baselineFiles = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-status-verdict-lint-'));
  fs.mkdirSync(path.join(root, 'lint'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  const config = {
    ...realConfig,
    roots: ['server.js', 'lib', 'public/js', 'public/index.html', 'public/m'],
    exclude: [],
    baselinePath: 'status-verdict-baseline.json',
  };
  fs.writeFileSync(path.join(root, 'lint', 'status-verdict.config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(root, 'lint', 'status-verdict-baseline.json'), JSON.stringify({ version: 1, files: baselineFiles }));
  return root;
}

// In-process (no child process: this stays a unit-tier test). `status` mirrors the CLI exit code, `stdout`/`stderr`
// the stream the CLI would print to.
function run(root, args = []) {
  const mode = args.includes('--report') ? 'report' : args.includes('--ratchet') ? 'ratchet' : 'check';
  const result = lint.run({ projectRoot: root, configPath: path.join(root, 'lint', 'status-verdict.config.json'), mode });
  return {
    status: result.ok ? 0 : 1,
    stdout: result.ok ? result.output : '',
    stderr: result.ok ? '' : result.output,
  };
}

const baselineOf = (root) => JSON.parse(fs.readFileSync(path.join(root, 'lint', 'status-verdict-baseline.json'), 'utf8')).files;

test('a fixture that returns {status:"running"} outside the ledger fails with file:line', () => {
  const root = fixture({
    'server.js': "function pick(s) {\n  return { status: 'running', reason: 'pty-activity' };\n}\n",
  });
  const result = run(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /server\.js:2 /);
  assert.match(result.stderr, /verdict-literal 1 exceeds ceiling 0/);
});

test('every verdict string is caught, including the legacy waiting_input alias and a ternary literal', () => {
  for (const verdict of ['running', 'needs_you', 'waiting_input', 'stalled', 'idle', 'unknown', 'resuming', 'exited']) {
    const root = fixture({ 'lib/x.js': `const r = ok ? { status: '${verdict}', reason: 'r' } : null;\n` });
    assert.equal(run(root).status, 1, verdict);
  }
});

test('the ledger, the Memda branch, and reason-less job statuses are allowed', () => {
  const root = fixture({
    'lib/session-status-ledger.js': "function v() { return { status: 'running', reason: 'turn:hook-start' }; }\n",
    'server.js': "function w(s) { return s.abortController ? { status: 'running', reason: 'memda:generating' } : { status: 'idle', reason: 'memda:idle' }; }\n",
    'lib/jobs.js': "function j() { return { status: 'running', error: '' }; }\n",
  });
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
});

test('a verdict literal in a comment or a string is not a site', () => {
  const root = fixture({
    'lib/x.js': "// return { status: 'running', reason: 'x' };\nconst text = \"{ status: 'idle', reason: 'y' }\";\nmodule.exports = { text };\n",
  });
  assert.equal(run(root).status, 0);
});

test('spine reads count only inside functions named status|verdict|standup|phase, and are ceilinged', () => {
  const source = [
    'function computeStatus(session) {',
    '  return session._activeTurnOpen && session.lastPtyActivity > 0;',
    '}',
    'const phaseOf = (session) => {',
    '  return session._turnStalledAt;',
    '};',
    'function unrelated(session) {',
    '  return session._activeTurnOpen || session.lastActivity;',
    '}',
    'const s = {',
    '  standupSummary(session) { return session.lastActivity; },',
    '};',
    '',
  ].join('\n');
  const root = fixture({ 'lib/reads.js': source });
  const report = JSON.parse(run(root, ['--report']).stdout);
  assert.deepEqual(report['lib/reads.js'], { 'spine-read': 4 });
  assert.equal(run(root).status, 1, 'no baseline: 4 reads exceed a ceiling of 0');

  const ok = fixture({ 'lib/reads.js': source }, { 'lib/reads.js': { 'spine-read': 4 } });
  assert.equal(run(ok).status, 0);

  const grown = fixture({ 'lib/reads.js': `${source}function verdictNow(s) { return s._activeTurnOpen; }\n` }, { 'lib/reads.js': { 'spine-read': 4 } });
  const result = run(grown);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /_activeTurnOpen in verdictNow\(\)/);
});

// The widened pattern covers *readiness* functions, so no future
// readiness code can read the legacy spine fields outside the single baseline-ceilinged diagnostic read.
test('spine reads count inside functions named readiness: buildFooReadinessSignals is reported, unrelated helpers are not', () => {
  assert.equal(new RegExp(realConfig.spineFunctionPattern, 'i').test('buildFooReadinessSignals'), true, 'the real config pattern must keep matching readiness functions');
  const source = [
    'function buildFooReadinessSignals(session) { return session._activeTurnOpen === true; }',
    'function unrelatedHelper(session) { return session._activeTurnOpen; }',
    '',
  ].join('\n');
  const root = fixture({ 'lib/readiness.js': source });
  const report = JSON.parse(run(root, ['--report']).stdout);
  assert.deepEqual(report['lib/readiness.js'], { 'spine-read': 1 }, 'only the readiness function counts');
  const failing = run(root);
  assert.equal(failing.status, 1, 'no baseline: the readiness read exceeds a ceiling of 0');
  assert.match(failing.stderr, /_activeTurnOpen in buildFooReadinessSignals\(\)/);
});

test('client derivations are per-pattern ceilings: RECENT_OUTPUT_TTL_MS and CODEX_RUNNING_HOLD_MS have none', () => {
  const root = fixture({ 'public/js/x.js': 'const a = RECENT_OUTPUT_TTL_MS;\nconst b = CODEX_RUNNING_HOLD_MS;\nconst c = s._lastOutputAt;\n' },
    { 'public/js/x.js': { 'client-derivation:_lastOutputAt': 1 } });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /client-derivation:RECENT_OUTPUT_TTL_MS 1 exceeds ceiling 0/);
  assert.match(result.stderr, /client-derivation:CODEX_RUNNING_HOLD_MS 1 exceeds ceiling 0/);
  assert.doesNotMatch(result.stderr, /client-derivation:_lastOutputAt/);
});

test('a lowered count passes with a note; --ratchet lowers the ceiling and refuses growth', () => {
  const root = fixture({ 'lib/reads.js': 'function statusOf(s) { return s._activeTurnOpen; }\n' }, { 'lib/reads.js': { 'spine-read': 3 } });
  const result = run(root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /1 ceiling\(s\) dropped/);
  assert.equal(run(root, ['--ratchet']).status, 0);
  assert.deepEqual(baselineOf(root), { 'lib/reads.js': { 'spine-read': 1 } });

  const grown = fixture({ 'lib/reads.js': 'function statusOf(s) { return s._activeTurnOpen && s._turnStalledAt; }\n' }, { 'lib/reads.js': { 'spine-read': 1 } });
  const refused = run(grown, ['--ratchet']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /--ratchet refuses growth/);
  assert.deepEqual(baselineOf(grown), { 'lib/reads.js': { 'spine-read': 1 } }, 'a refused ratchet writes nothing');
});

test('raising the baseline outside an isolated commit fails the commit gate; alone it passes', () => {
  const { checkIsolatedCommit } = require('../../../tools/check-isolated-commit.js');
  const baselineFile = 'packages/ctm/lint/status-verdict-baseline.json';
  const bundled = checkIsolatedCommit([baselineFile, 'packages/ctm/server.js']);
  assert.equal(bundled.ok, false);
  assert.deepEqual(bundled.offenders, ['packages/ctm/server.js']);
  assert.equal(checkIsolatedCommit([baselineFile]).ok, true);
});

test('the real tree: the lint is registered in the chain, passes, and the ledger/server/client-derivation ceilings are zero', () => {
  const chain = JSON.parse(fs.readFileSync(path.join(projectRoot, 'lint', 'lint-chain.json'), 'utf8'));
  assert.ok(chain.scripts.some((row) => row.includes('bin/status-verdict-lint.js') && row.includes('lint/status-verdict.config.json')));
  const result = realTreeCheck();
  assert.equal(result.ok, true, result.output);
  const baseline = JSON.parse(fs.readFileSync(path.join(projectRoot, 'lint', 'status-verdict-baseline.json'), 'utf8')).files;
  const serverRules = Object.keys(baseline['server.js'] || {}).filter((rule) => !rule.startsWith('wait-write:') && !rule.startsWith('wait-eval:') && !rule.startsWith('background-evidence:'));
  assert.deepEqual(serverRules, [], 'server.js builds no verdict and reads no spine input inside a status function');
  assert.equal(baseline['lib/session-status-ledger.js'], undefined);
  for (const counts of Object.values(baseline)) {
    assert.equal(counts['client-derivation:RECENT_OUTPUT_TTL_MS'], undefined);
    assert.equal(counts['client-derivation:CODEX_RUNNING_HOLD_MS'], undefined);
  }
});

// The eight session-verdict literals were routed through
// lib/session-status-ledger.js's sessionVerdict() constructor, so these three files build no verdict object
// inline any more. A regression (a new inline `{ status: '<verdict>', ..., reason: ... }`) fails here against
// the real source, using the lint's own exported scanSource().
test('the refactored files carry zero verdict-literal sites in the real tree', () => {
  for (const rel of ['lib/session-capture.js', 'lib/session-status-runtime.js', 'lib/worktree-active-sync.js']) {
    const source = fs.readFileSync(path.join(projectRoot, rel), 'utf8');
    const hits = lint.scanSource(rel, source, realConfig)['verdict-literal'];
    assert.deepEqual(hits, [], `${rel} must build no verdict literal (routed through sessionVerdict())`);
  }
});

test('wait-write: `_waitingForInput = ` writes are per-file ceilings; comparisons and *At/*Reason fields do not count', () => {
  const source = [
    'function raise(s) {',
    '  s._waitingForInput = true;',
    '  s._waitingForInputReason = "approval";',
    '  s._waitingForInputAt = 1;',
    '  if (s._waitingForInput === true) return;',
    '  // s._waitingForInput = false;',
    '  s._waitingForInput = false;',
    '}',
    '',
  ].join('\n');
  const root = fixture({ 'server.js': source });
  assert.deepEqual(JSON.parse(run(root, ['--report']).stdout)['server.js'], { 'wait-write:_waitingForInput = ': 2 });
  const failing = run(root);
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /wait-write:_waitingForInput =  2 exceeds ceiling 0/);
  assert.equal(run(fixture({ 'server.js': source }, { 'server.js': { 'wait-write:_waitingForInput = ': 2 } })).status, 0);
  const grown = fixture({ 'server.js': `${source}function more(s) { s._waitingForInput = true; }\n` }, { 'server.js': { 'wait-write:_waitingForInput = ': 2 } });
  assert.equal(run(grown).status, 1);
});

test('wait-eval: a direct reconcileSessionWaitState( call raises the count and fails; a definition is not counted', () => {
  const definition = 'async function reconcileSessionWaitState(id, opts) { return id; }\nfunction reconcileSessionWaitState(id) { return id; }\n';
  const root = fixture({ 'server.js': definition });
  assert.equal(run(root).status, 0, 'definitions only: no call site');
  assert.equal(JSON.parse(run(root, ['--report']).stdout)['server.js'], undefined);
  const call = `${definition}// reconcileSessionWaitState(x)\nfunction tick(id) { return reconcileSessionWaitState(id); }\n`;
  const planted = fixture({ 'server.js': call });
  assert.deepEqual(JSON.parse(run(planted, ['--report']).stdout)['server.js'], { 'wait-eval:reconcileSessionWaitState(': 1 });
  const failing = run(planted);
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /wait-eval:reconcileSessionWaitState\( 1 exceeds ceiling 0/);
  assert.equal(run(fixture({ 'server.js': call }, { 'server.js': { 'wait-eval:reconcileSessionWaitState(': 1 } })).status, 0);
  const grown = fixture({ 'server.js': `${call}function more(id) { return reconcileSessionWaitState(id); }\n` }, { 'server.js': { 'wait-eval:reconcileSessionWaitState(': 1 } });
  assert.equal(run(grown).status, 1);
});

test('wait-eval: the configured pattern still matches real call sites in server.js (a rename cannot silently disable the ratchet)', () => {
  assert.deepEqual(realConfig.waitEvalPatterns, ['reconcileSessionWaitState(']);
  const scan = realTreeCheck().scan;
  // server.js is a split loader; its code lives in server/state.js, server/parts/*.js and
  // server/init/*.js, which the lint keys file-by-file (it walks the `server` root too). The
  // ratchet's intent -- the configured pattern still matches a REAL call site in the server
  // source, so a rename cannot silently disable it -- is over the union of those emitted files.
  const serverSplitFiles = require('../../../tools/logical-source.js')
    .manifestFor('packages/ctm/server.js', { root: path.join(projectRoot, '../..') })
    ?.files.filter((file) => file !== 'packages/ctm/server.js')
    .map((file) => file.replace(/^packages\/ctm\//, '')) ?? ['server.js'];
  const calls = serverSplitFiles.reduce(
    (total, rel) => total + (scan.files[rel]?.['wait-eval:reconcileSessionWaitState('] || 0),
    0,
  );
  assert.ok(calls >= 1, `the configured pattern must match a server-source call site (saw ${calls})`);
});

test('background-evidence: a third AGENT_BACKGROUND_WORK record site fails; the ledger definition and comments do not count', () => {
  const ledger = "const EVIDENCE = { AGENT_BACKGROUND_WORK: 'agent:background' };\nconst SET = [EVIDENCE.AGENT_BACKGROUND_WORK];\n";
  const server = "// rec(EVIDENCE.AGENT_BACKGROUND_WORK)\nfunction mark(s) { rec(s, STATUS_EVIDENCE.AGENT_BACKGROUND_WORK, 1, 'background-agents'); }\n";
  const runtime = "function wake(s) { recordEvidence(s, EVIDENCE.AGENT_BACKGROUND_WORK, 1, 'looping:scheduled-wake'); }\n";
  const baseline = { 'server.js': { 'background-evidence:AGENT_BACKGROUND_WORK': 1 }, 'lib/session-status-runtime.js': { 'background-evidence:AGENT_BACKGROUND_WORK': 1 } };
  const files = { 'lib/session-status-ledger.js': ledger, 'server.js': server, 'lib/session-status-runtime.js': runtime };
  assert.equal(run(fixture(files, baseline)).status, 0, 'two sites + the ledger definition pass');
  const third = fixture({ ...files, 'lib/other.js': "function more(s) { rec(s, EVIDENCE.AGENT_BACKGROUND_WORK, 1, 'screen-x'); }\n" }, baseline);
  const failing = run(third);
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /lib\/other\.js: background-evidence:AGENT_BACKGROUND_WORK 1 exceeds ceiling 0/);
  const grown = fixture({ ...files, 'server.js': `${server}function again(s) { rec(s, STATUS_EVIDENCE.AGENT_BACKGROUND_WORK, 2, 'y'); }\n` }, baseline);
  assert.equal(run(grown).status, 1, 'a second site in an already-counted file also fails');
});

test('background-evidence: a call of the retired Codex hold fails; a definition is not counted', () => {
  const definition = 'function _codexBackgroundTerminalActive(s) { return !!s; }\n';
  assert.equal(run(fixture({ 'server.js': definition })).status, 0);
  const call = `${definition}function row(s) { return _codexBackgroundTerminalActive(s); }\n`;
  const failing = run(fixture({ 'server.js': call }));
  assert.equal(failing.status, 1);
  assert.match(failing.stderr, /background-evidence:_codexBackgroundTerminalActive\( 1 exceeds ceiling 0/);
});

test('background-evidence: the real tree has at most two AGENT_BACKGROUND_WORK sites and no Codex hold call, and the patterns still match', () => {
  assert.deepEqual(realConfig.backgroundEvidencePatterns, ['AGENT_BACKGROUND_WORK', '_codexBackgroundTerminalActive(']);
  const scan = realTreeCheck().scan;
  let sites = 0;
  for (const counts of Object.values(scan.files)) {
    sites += counts['background-evidence:AGENT_BACKGROUND_WORK'] || 0;
    assert.equal(counts['background-evidence:_codexBackgroundTerminalActive('], undefined);
  }
  assert.equal(sites, 2, 'background-agents (server.js) and looping:scheduled-wake (lib/session-status-runtime.js)');
});

// phone-home: a phone row's lane and bucket are computed in applyVerdictToCard and nowhere else.
test('a phone fixture that assigns card.lane outside applyVerdictToCard fails; inside it passes', () => {
  const bad = fixture({ 'public/m/app.js': "function onFrame(card) {\n  card.lane = 'running';\n}\n" });
  const result = run(bad);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /public\/m\/app\.js:2 /);
  assert.match(result.stderr, /phone-lane-assign 1 exceeds ceiling 0/);
  const badBucket = fixture({ 'public/m/app.js': "function f(c) { c.bucket = 'running'; }\n" });
  assert.equal(run(badBucket).status, 1);
  const good = fixture({
    'public/m/app.js': "function applyVerdictToCard(card) {\n  card.bucket = 'running';\n  card.lane = 'running';\n  return card;\n}\nconst same = card.lane === 'running';\n",
  });
  assert.equal(run(good).status, 0, run(good).stderr);
});

test('the retired phone live-status derivation identifiers may not come back', () => {
  for (const name of ['applyLiveStatus', 'laneForLiveStatus', 'reconcileMobileStandupCard', 'TERMINAL_PROMPT_PLACEHOLDERS', 'extractNumberedLiveChoice', 'extractInlineLiveChoice', 'mobileChoiceFingerprint']) {
    const root = fixture({ 'public/m/app.js': `function ${name}() {}\n` });
    const result = run(root);
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, new RegExp(`phone-retired-identifier:${name} 1 exceeds ceiling 0`));
  }
  // the phone rules apply to public/m only
  assert.equal(run(fixture({ 'lib/x.js': "function f(card) { card.lane = 'running'; }\n" })).status, 0);
});

test('the retired phone wait-text classifiers may not come back', () => {
  for (const name of ['isApprovalWaitingSession', 'isChoiceWaitingSession', 'approvalAttentionState']) {
    const root = fixture({ 'public/m/app.js': `function ${name}(card) { return true; }\n` });
    const result = run(root);
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, new RegExp(`phone-retired-identifier:${name} 1 exceeds ceiling 0`));
  }
});

// ---- folded from mobile-css-floor-lint.test.js (own scope; its own imports and helpers) ----
(function mobileCssFloorLintTests() {
  const { describe, it } = require('node:test');
  const assert = require('node:assert/strict');
  const path = require('node:path');
  const fs = require('node:fs');
  const { checkCss, run } = require('../bin/mobile-css-floor-lint');

  const config = {
    minFontPx: 12,
    minTargetPx: 44,
    interactiveSelectors: ['.nav-item', 'button'],
  };

  describe('mobile-css-floor-lint', () => {
    it('passes CSS that keeps the floor', () => {
      const css = `
  :root { --tap-min: 44px; }
  .nav-item { min-height: var(--tap-min); font-size: 12px; }
  button.big { height: 48px; }
  .session-chip { min-height: 22px; font-size: 0.75rem; }
  .nav-item::before { height: 6px; }
  @media (max-width: 400px) { .nav-item { min-height: 44px; font-size: 13px; } }
  `;
      assert.deepEqual(checkCss(css, config), []);
    });

    it('fails a font-size below 12px with its line, in px and in rem/em', () => {
      const css = '.a {\n  color: red;\n  font-size: 11px;\n}\n.b { font-size: 0.7rem; }\n.c { font-size: 0.75em; }\n';
      const found = checkCss(css, config, 'app.css');
      assert.deepEqual(found.map((v) => v.line), [3, 5]);
      assert.match(found[0].rule, /font-size 11px is below 12px/);
      assert.match(found[1].rule, /font-size 0\.7rem is below 12px/);
    });

    it('fails a min-height or height below 44px on an interactive selector only', () => {
      const css = [
        '.nav-item { min-height: 40px; }',
        'a.x, button.y { height: 30px; }',
        '.plain-chip { min-height: 20px; height: 20px; }',
        '.nav-item:active { height: 43px; }',
      ].join('\n');
      const found = checkCss(css, config, 'app.css');
      assert.deepEqual(found.map((v) => v.line), [1, 2, 4]);
      assert.match(found[0].rule, /min-height 40px is below 44px/);
      assert.match(found[1].rule, /height 30px is below 44px/);
    });

    it('resolves a px custom property and ignores comments', () => {
      const css = ':root { --tap-min: 36px; }\n/* .nav-item { min-height: 1px; } */\n.nav-item { min-height: var(--tap-min); }';
      const found = checkCss(css, config);
      assert.equal(found.length, 1);
      assert.equal(found[0].line, 3);
    });

    it('the shipped phone CSS passes with zero exemptions', () => {
      const result = run(path.join(__dirname, '..'));
      assert.equal(result.ok, true, result.output);
      const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'mobile-css-floor.config.json'), 'utf8'));
      assert.ok(cfg.interactiveSelectors.length > 10);
      assert.equal(Object.keys(cfg).some((key) => /baseline|exempt|allow/i.test(key)), false);
    });
  });
})();
