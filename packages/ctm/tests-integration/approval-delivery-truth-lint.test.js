'use strict';

// The approval-delivery-truth lint self-test:
// proves bin/approval-delivery-truth-lint.js actually tells a base
// revision apart from HEAD, and fails closed (RULE_TARGET_MISSING) rather than
// vacuously-passing when a named target disappears.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const {
  runRules,
  evaluate,
} = require('../bin/approval-delivery-truth-lint.js');

const REPO_ROOT = path.resolve(__dirname, '..');
// Synthetic base-revision placeholder: the publish tree has no such object, so
// the base-vs-HEAD comparison skips (see baseCommitAvailable). A maintainer
// checkout that still holds a real base commit can point this at it.
const BASE_SHA = '0000000';

// The commit BASE_SHA belongs to the top-level "tools" repo, which is one
// level above this checkout — resolve it the same way `git show <sha>:<path>`
// requires: paths under BASE_SHA are always relative to the repo root, not cwd.
function gitToplevel() {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: REPO_ROOT, env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
}

// Both base-revision assertions read the tree AS IT WAS at BASE_SHA, so they are only
// answerable in a repository that still holds that object. A checkout whose
// history starts at a single synthetic commit — the OSS export is `git init`ed
// fresh, and a squashed snapshot behaves the same way — can never resolve it:
// materializeAtBase() then leaves the base tree EMPTY, L-2 goes green because
// the latch identifiers were never copied in, and the rule list mismatches for a
// reason that says nothing about either revision. Skip instead of failing; the
// destination copy already guards the same assertions through
// tools/git-test-env's requireGitObject().
function baseCommitAvailable() {
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: REPO_ROOT, env: sanitizedGitEnv(), encoding: 'utf8' });
  if (top.error || top.status !== 0) return false;
  const present = spawnSync('git', ['cat-file', '-e', `${BASE_SHA}^{commit}`], { cwd: top.stdout.trim(), env: sanitizedGitEnv(), stdio: 'ignore' });
  return !present.error && present.status === 0;
}

// Materializes `git show BASE_SHA:packages/ctm/<rel>` for each `rel`
// into `destRoot/<rel>`, creating parent dirs as needed. A rel that does not
// exist at BASE_SHA is silently skipped (leaving destRoot without that file —
// exactly what a RULE_TARGET_MISSING assertion needs).
function materializeAtBase(destRoot, relFiles) {
  const toplevel = gitToplevel();
  for (const rel of relFiles) {
    let content;
    try {
      content = execFileSync('git', ['show', `${BASE_SHA}:packages/ctm/${rel}`], {
        cwd: toplevel,
        env: sanitizedGitEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue; // genuinely absent at base -- leave it out
    }
    const dest = path.join(destRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

const DELIVERY_FILES = [
  'approval-agent.js',
  'lib/pty-approval-scheduler.js',
  'lib/approval-broker.js',
  'lib/headless-term-service.js',
  'lib/approval-admission.js',
  'lib/approval-deny-lane.js',
  'lib/feature-manifest.js',
  // lib/approval-reason-codes.js and lib/approval-breaker.js are
  // deliverables that do not exist at BASE_SHA at all -- deliberately NOT
  // listed here, so L-5/L-7 see them as genuinely absent (RULE_TARGET_MISSING).
];

let tmpDir;

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-base-'));
  materializeAtBase(tmpDir, DELIVERY_FILES);
});

test.after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

// The rule set red at BASE_SHA is exactly the rule set this test
// names as broken there -- L-1 (bare return false/null latch), L-2 (the
// latch identifiers), L-3 (writesPending drives state), L-4 (no
// contractVersion at all), L-5/L-7 (the enum/breaker files don't exist yet),
// L-6 (literal 2000ms), L-8 (pre-existing CTM_APPROVAL_* flags already lack
// feature-manifest.js entries at base -- not something this change introduced,
// but true both before and after), L-9 (base pre-dates the breaker entirely,
// so lib/pty-approval-scheduler.js has zero allow( spends -- "the single
// spend point is missing" -- not a RULE_TARGET_MISSING, since the file
// itself exists at base). L-10 is already green at base: no `Press enter to
// confirm` regex literal at base happens to be `\s*$/`-anchored.
// Copy the tree for the lint, skipping gitignored gate output (its snapshots make the copy ~1 GB); the lint reads only source and tests/fixtures/approval-reasons.
const SKIP_FRAGMENTS = ['node_modules', '.git', 'test-results', 'tests/.results', 'tests/.deflake', 'tests/.timings.json'].map(f => `${path.sep}${f.split('/').join(path.sep)}`);
function copyLintTree(copyDir) {
  fs.cpSync(REPO_ROOT, copyDir, { recursive: true, filter: (src) => !SKIP_FRAGMENTS.some(f => (src + path.sep).includes(f + path.sep)) });
}

test('the base revision is red on every rule this test names broken there', (t) => {
  if (!baseCommitAvailable()) { t.skip(`${BASE_SHA} is not in this checkout's history`); return; }
  const results = runRules(tmpDir);
  const redIds = Object.entries(results).filter(([, r]) => r.red).map(([id]) => id).sort();
  assert.deepEqual(redIds, ['L-1', 'L-2', 'L-3', 'L-4', 'L-5', 'L-6', 'L-7', 'L-8', 'L-9']);
  assert.equal(results['L-1'].red, true, 'base has bare return false/null/true in handleApprovalCheck and handleApprovalRescueCandidate');
  assert.equal(results['L-2'].red, true, 'base has the latch identifiers');
  assert.equal(results['L-3'].red, true, 'base derives state from writesPending');
  assert.equal(results['L-4'].red, true, 'base viewport-text reply has no contractVersion at all');
  assert.equal(results['L-5'].code, 'RULE_TARGET_MISSING', 'lib/approval-reason-codes.js does not exist at base');
  assert.equal(results['L-6'].red, true, 'base has the literal 2000ms deadline/TTL');
  assert.equal(results['L-7'].code, 'RULE_TARGET_MISSING', 'lib/approval-breaker.js does not exist at base');
  assert.equal(results['L-9'].red, true, 'base has no breaker at all, so the scheduler cannot have the single spend point yet');
  assert.equal(results['L-10'].red, false, 'base has no $-anchored footer regex literal');
});

// HEAD is a strict improvement over base -- every rule
// GREEN at base stays GREEN at HEAD (there are none here, since base is
// red everywhere), and the *set* of red rules only shrinks or stays flat,
// it must never gain a rule that was clean at base.
test('HEAD never regresses a rule that was green at base', (t) => {
  if (!baseCommitAvailable()) { t.skip(`${BASE_SHA} is not in this checkout's history`); return; }
  const baseResults = runRules(tmpDir);
  const headResults = runRules(REPO_ROOT);
  for (const [id, base] of Object.entries(baseResults)) {
    if (!base.red) {
      assert.equal(headResults[id].red, false, `${id} was green at base but is red at HEAD -- regression`);
    }
  }
});

// Verified truth: record which rules are actually red at HEAD right
// now, independent of any --expect-red list the gate uses. An earlier change
// left L-1/L-2/L-5/L-6/L-7/L-8 red (only L-3/L-4, fixed earlier, were
// green); the later breaker/budget/scheduler rewrite landed the fix that the
// lint's own exit criterion requires all 8 rules green for, and
// package.json's `lint` script no longer carries a `--expect-red` allowance
// for any of them — this test pins that fully-green HEAD state.
test('HEAD state: all 10 rules green (no --expect-red allowance remains)', () => {
  const results = runRules(REPO_ROOT);
  for (const id of ['L-1', 'L-2', 'L-3', 'L-4', 'L-5', 'L-6', 'L-7', 'L-8', 'L-9', 'L-10']) {
    assert.equal(results[id].red, false, `${id} must be green at HEAD (found: ${JSON.stringify(results[id].violations || results[id])})`);
  }
  assert.deepEqual(results['L-1'].byFunction.handleApprovalCheck, [], 'handleApprovalCheck has no findings');
  assert.deepEqual(results['L-1'].byFunction.handleApprovalRescueCandidate, [], 'handleApprovalRescueCandidate has no findings (the fix converted it)');
});

// Deleting a reasons fixture makes L-5 red on that finding. (L-5 is
// already red at HEAD for an unrelated, pre-existing reason -- the
// evidenceCode vocabulary used across the delivery files is broader than the
// closed reasonCode enum -- so this asserts the SPECIFIC
// "no fixture" finding appears/disappears, not L-5's aggregate red/green.)
test('deleting a used reasons fixture adds a "no fixture" violation to L-5', () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-fixture-'));
  const targetCode = 'headless_mirror_missing'; // enum key, used in approval-agent.js, ships with a fixture
  try {
    copyLintTree(copyDir);
    const hasNoFixtureViolation = (results) => results['L-5'].violations.some(v => v.includes(targetCode) && v.includes('no fixture'));

    const before = runRules(copyDir);
    assert.equal(hasNoFixtureViolation(before), false, `sanity: ${targetCode} must have a fixture before deletion`);

    fs.rmSync(path.join(copyDir, 'tests/fixtures/approval-reasons', `${targetCode}.json`));
    const after = runRules(copyDir);
    assert.equal(after['L-5'].red, true, 'must be red once a used enum key loses its fixture');
    assert.equal(hasNoFixtureViolation(after), true, 'the specific "no fixture" finding must name the deleted code');
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

// Renaming handleApprovalCheck in a temp copy makes L-1 fail with
// RULE_TARGET_MISSING (fails closed, never a vacuous pass).
test('renaming handleApprovalCheck fails L-1 closed with RULE_TARGET_MISSING', () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-rename-'));
  try {
    materializeAtBase(copyDir, []); // no-op; just reuse the temp-dir pattern
    fs.mkdirSync(copyDir, { recursive: true });
    const source = fs.readFileSync(path.join(REPO_ROOT, 'approval-agent.js'), 'utf8');
    const renamed = source.replace(
      /\basync function handleApprovalCheck\(/,
      'async function handleApprovalCheckRenamed(',
    );
    assert.notEqual(renamed, source, 'sanity: the rename regex must actually match handleApprovalCheck');
    fs.writeFileSync(path.join(copyDir, 'approval-agent.js'), renamed);

    const results = runRules(copyDir);
    assert.equal(results['L-1'].code, 'RULE_TARGET_MISSING');
    assert.ok(results['L-1'].target.includes('handleApprovalCheck'));
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

// INTERNAL_EVIDENCE_CODES: a code is
// accepted if it is EITHER an APPROVAL_REASON key OR listed in
// lib/approval-reason-codes.js's INTERNAL_EVIDENCE_CODES Set. Verifies both
// directions: adding a real non-enum code (episode_joined, used in
// lib/pty-approval-scheduler.js) to that set clears its specific finding;
// a code in neither set stays flagged.
// INTERNAL_EVIDENCE_CODES is populated for real (see
// lib/approval-reason-codes.js), so this test can no longer reuse a real
// production code as its "not yet internal" fixture -- it injects two
// synthetic, made-up codes into a temp copy instead, decoupling the test
// from whatever the real inventory happens to contain.
test('a code in INTERNAL_EVIDENCE_CODES passes; a code in neither set fails', () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-internal-'));
  const targetCode = 'synthetic_internal_code_fixture'; // fake code, injected below, not a real production string
  const untouchedCode = 'synthetic_untouched_code_fixture'; // fake code, injected, deliberately left uncovered
  try {
    copyLintTree(copyDir);
    const findingFor = (results, code) => results['L-5'].violations.some(v => v.includes(`"${code}"`));

    const schedulerPath = path.join(copyDir, 'lib/pty-approval-scheduler.js');
    const schedulerSource = fs.readFileSync(schedulerPath, 'utf8');
    fs.writeFileSync(schedulerPath, `${schedulerSource}\n// fixture injection (never called):\nfunction __fixtureNeverCalled() {\n  return [{ reasonCode: '${targetCode}' }, { evidenceCode: '${untouchedCode}' }];\n}\n`);

    const before = runRules(copyDir);
    assert.equal(findingFor(before, targetCode), true, `sanity: ${targetCode} must be flagged before it is listed as internal`);
    assert.equal(findingFor(before, untouchedCode), true, `sanity: ${untouchedCode} must be flagged (control)`);

    const reasonCodesPath = path.join(copyDir, 'lib/approval-reason-codes.js');
    const reasonCodesSource = fs.readFileSync(reasonCodesPath, 'utf8');
    const patched = reasonCodesSource.replace(
      'const INTERNAL_EVIDENCE_CODES = Object.freeze(new Set([',
      `const INTERNAL_EVIDENCE_CODES = Object.freeze(new Set([\n  '${targetCode}',`,
    );
    assert.notEqual(patched, reasonCodesSource, 'sanity: the INTERNAL_EVIDENCE_CODES replacement must actually match');
    fs.writeFileSync(reasonCodesPath, patched);

    const after = runRules(copyDir);
    assert.equal(findingFor(after, targetCode), false, `${targetCode} must stop being flagged once it is listed as internal`);
    assert.equal(findingFor(after, untouchedCode), true, `${untouchedCode} must still be flagged -- it is in neither set`);
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

// quoting: reasonCode/evidenceCode values in single, double, and
// non-interpolated backtick-quoted string literals are all recognized.
test('recognizes single-, double-, and backtick-quoted reasonCode/evidenceCode literals', () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-quoting-'));
  try {
    copyLintTree(copyDir);
    const schedulerPath = path.join(copyDir, 'lib/pty-approval-scheduler.js');
    const source = fs.readFileSync(schedulerPath, 'utf8');
    const patched = source
      .replace("evidenceCode: 'episode_joined'", 'evidenceCode: "double_quoted_marker"')
      .replace("evidenceCode: 'approval_deadline_exceeded'", 'evidenceCode: `backtick_marker`');
    assert.notEqual(patched, source, 'sanity: both replacements must match');
    fs.writeFileSync(schedulerPath, patched);

    const results = runRules(copyDir);
    const findings = results['L-5'].violations.join('\n');
    assert.match(findings, /"double_quoted_marker"/, 'a double-quoted literal must be recognized');
    assert.match(findings, /"backtick_marker"/, 'a non-interpolated backtick literal must be recognized');
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

// The single spend
// point. A clean tree has
// exactly one `allow(` (in lib/pty-approval-scheduler.js); re-adding a
// second spend point anywhere else on the delivery surface (the exact
// livelock this change fixes -- a local bookkeeping rejection burning a
// bucket token before the terminal mirror is ever consulted) must go red.
test('a clean tree has exactly one allow( spend, in lib/pty-approval-scheduler.js', () => {
  const results = runRules(REPO_ROOT);
  assert.equal(results['L-9'].red, false, `expected L-9 green, got: ${JSON.stringify(results['L-9'])}`);
});

test('red fixture: re-adding an allow( spend to approval-agent.js fails the rule', () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-l9-'));
  try {
    copyLintTree(copyDir);
    const before = runRules(copyDir);
    assert.equal(before['L-9'].red, false, 'sanity: the untouched copy is clean');

    const agentPath = path.join(copyDir, 'approval-agent.js');
    const source = fs.readFileSync(agentPath, 'utf8');
    const patched = source.replace(
      'function _approvalCheckResult(handled, reasonCode, extra = {}) {',
      "function _approvalCheckResult(handled, reasonCode, extra = {}) {\n  void _approvalBreaker.allow('l9-fixture-session', 'l9-fixture-prompt');",
    );
    assert.notEqual(patched, source, 'sanity: the injection point must actually match');
    fs.writeFileSync(agentPath, patched);

    const after = runRules(copyDir);
    assert.equal(after['L-9'].red, true, 'a second allow( spend outside the scheduler must fail L-9');
    assert.ok(after['L-9'].violations.some(v => v.startsWith('approval-agent.js:')),
      `expected an approval-agent.js finding, got: ${JSON.stringify(after['L-9'].violations)}`);
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

test('red fixture: a second allow( inside lib/pty-approval-scheduler.js itself also fails the rule', () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-l9b-'));
  try {
    copyLintTree(copyDir);
    const schedulerPath = path.join(copyDir, 'lib/pty-approval-scheduler.js');
    const source = fs.readFileSync(schedulerPath, 'utf8');
    const patched = `${source}\n// fixture injection (never called):\nfunction __fixtureNeverCalled(breaker) { return breaker.allow('s', 'p'); }\n`;
    fs.writeFileSync(schedulerPath, patched);

    const results = runRules(copyDir);
    assert.equal(results['L-9'].red, true, 'a SECOND allow( in the sole-spender file must also fail -- exactly one is allowed');
    assert.ok(results['L-9'].violations.some(v => v.includes('2 allow( calls')));
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

// No literal footer anchor. A `$`-anchored
// "Press enter to confirm" regex is exactly the host-skew trap -- a footer
// that never lands on the very last line (wrapped, trailing chrome, a
// sub-agent-thread footer) silently fails to match forever.
test('a clean tree has no $-anchored "Press enter to confirm" regex literal', () => {
  const results = runRules(REPO_ROOT);
  assert.equal(results['L-10'].red, false, `expected L-10 green, got: ${JSON.stringify(results['L-10'])}`);
});

test('red fixture: a $-anchored footer regex literal in providers/codex.js fails the rule', () => {
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-delivery-truth-lint-l10-'));
  try {
    copyLintTree(copyDir);
    const before = runRules(copyDir);
    assert.equal(before['L-10'].red, false, 'sanity: the untouched copy is clean');

    const codexPath = path.join(copyDir, 'providers/codex.js');
    const source = fs.readFileSync(codexPath, 'utf8');
    const patched = `${source}\n// fixture injection (never called):\nconst __FOOTER_FIXTURE = /Press enter to confirm\\s*$/;\nvoid __FOOTER_FIXTURE;\n`;
    fs.writeFileSync(codexPath, patched);

    const results = runRules(copyDir);
    assert.equal(results['L-10'].red, true, 'a $-anchored footer regex literal must fail L-10');
    assert.ok(results['L-10'].violations.some(v => v.startsWith('providers/codex.js:')),
      `expected a providers/codex.js finding, got: ${JSON.stringify(results['L-10'].violations)}`);
  } finally {
    fs.rmSync(copyDir, { recursive: true, force: true });
  }
});

// evaluate(): the --expect-red contract itself -- a rule listed as expected-red
// that is actually GREEN is an error ("expected red but green"), forcing
// removing the allowance once the rule is fixed rather than leaving
// a stale exemption in the gate forever.
test('evaluate(): a rule expected red that is actually green is reported as a problem', () => {
  const results = { 'L-9': { id: 'L-9', red: false } };
  const problems = evaluate(results, new Set(['L-9']));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /expected RED but GREEN/);
});

test('evaluate(): a rule red that is not in --expect-red is reported as a problem', () => {
  const results = { 'L-9': { id: 'L-9', red: true } };
  const problems = evaluate(results, new Set());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unexpected RED/);
});

test('evaluate(): a rule red and expected red, or green and not expected, is clean', () => {
  const results = {
    'L-9': { id: 'L-9', red: true },
    'L-10': { id: 'L-10', red: false },
  };
  const problems = evaluate(results, new Set(['L-9']));
  assert.deepEqual(problems, []);
});


test('L4 reads the supplied split fixture and still rejects a lost reply contract or body', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-l4-split-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const project = path.basename(REPO_ROOT);
  const root = path.join(parent, project);
  const entry = project + '/lib/headless-term-service.js';
  const layout = project + '/lib/headless-term-service';
  const part = layout + '/parts/01-reply.js';
  const state = layout + '/state.js';
  const write = (file, text) => {
    const target = path.join(parent, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const plan = { entry, kind: 'cjs', layout: { dir: layout, state: 'state.js' }, state: { bound: [], mutable: [] },
    parts: [{ id: '01-reply', names: ['reply'], ranges: [[0, 3]] }], init: [] };
  const planText = JSON.stringify(plan);
  write('lint/split-plans/' + entry.replace(/\//g, '-').replace(/\.js$/, '') + '.json', planText);
  write('lint/split-manifests/' + entry.replace(/\//g, '-') + '.json', JSON.stringify({
    version: 1, entry, kind: 'cjs', state, files: [entry, state, part],
    planSha256: require('node:crypto').createHash('sha256').update(planText).digest('hex'),
    names: { reply: part }, splices: [{ file: part, name: 'reply', originalLine: 1 }],
  }));
  write(entry, "// Split entry loader for fixture\n'use strict';\nconst S = require('./headless-term-service/state');\nrequire('./headless-term-service/parts/01-reply');\n");
  write(state, "'use strict';\nmodule.exports = Object.create(null);\n");
  const reply = (extra) => "'use strict';\nconst S = require('../state');\nfunction reply(parentPort) {\n  parentPort.postMessage({ type: 'viewport-text', missing: false" + extra + " });\n}\nexports.reply = reply;\n";
  write(part, reply(', contractVersion: 1'));
  assert.equal(runRules(root)['L-4'].red, false);
  write(part, reply(''));
  assert.equal(runRules(root)['L-4'].red, true);
  write(part, reply(', contractVersion: 1, pending: writeQueues.has(id)'));
  assert.equal(runRules(root)['L-4'].red, true);
  fs.unlinkSync(path.join(parent, part));
  assert.equal(runRules(root)['L-4'].code, 'RULE_TARGET_MISSING');
});
