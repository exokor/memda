'use strict';

// SYMBOL PINS and SLICE PINS: a changed function's NAME pins the tests that name it, and a test that
// EVALUATES SOURCE TEXT (a VM/Function sandbox) ranks first. Without this, a test that slices a
// changed function can carry only a `read:` reason -- whose key is spread across far more `run` rows
// than PIN_FANOUT_MAX allows -- so the file budget defers it. Split into its own file (rather than
// appended to tests/fast-precommit-pin-rank.test.js) so each stays well under the 1500-line ratchet.
//
// Every assertion here runs against pure functions alone -- no git, no spawn, no planner: the diff is
// a fixture string, and the one real file (session-class.test.js) is read through fs inside the test.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const fast = require('../tools/fast-precommit');
const libSel = require('../tools/lib-focused-select.js');
const { changedSymbols, symbolMentions, collectSymbolMentions, evaluatesSource } = require('../tools/lib-focused-symbol-pins.js');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
// Layout names come from the tree's own table (tools/lib-repo-layout.js), never a literal: the
// tools -> memda-oss export moves `packages/ctm/` to `packages/ctm/`, `packages/agent/` to
// `packages/agent/` and `packages/installer/` to `packages/installer/` (tools/layout-literal-lint.js). The
// agent and installer directories are read through the name table so their project ids -- which are
// also this tree's directory names -- are never spelled. House style: tests/docs-index.test.js.
const DIRS = projectDirs(REPO_ROOT);
const CTM = DIRS.ctm;
const AGENT = DIRS[NAME_TO_PROJECT.get('@memda/agent')];
const INSTALLER = DIRS[NAME_TO_PROJECT.get('@memda/installer')];
const CHANGED = `${CTM}/server/parts/54-start-deferred.js`;
const SESSION = `${CTM}/tests/session-class.test.js`;

// ── changedSymbols ────────────────────────────────────────────────────────────────────────────────

// The REAL `git diff -U0 ^ -- packages/ctm/server/parts/54-start-deferred.js`,
// copied verbatim (the unit test never shells out to git). Hunk 1 inserts a new function after the end
// of `_announceDeferredRestoreRetry`; hunk 2 inserts the guard inside `_startDeferredRestoreSession`.
const REAL_DIFF = [
  `diff --git a/${CHANGED} b/${CHANGED}`,
  'index 1234567890a..0fedcba9876 100644',
  `--- a/${CHANGED}`,
  `+++ b/${CHANGED}`,
  '@@ -25,0 +26,18 @@ function _announceDeferredRestoreRetry(session, opts) {',
  '+// A lead-model switch OWNS the placeholder it parked from the moment it claims the request',
  '+// (`relaunching`, claimed synchronously just before the park) until its own restore starts: no OTHER',
  '+// wake may start it. A wake that started here would run on the OLD model and the switch\'s own restore',
  '+// would then dedupe onto that in-flight `_activationStartPromise` and fail `relaunch_failed`. A',
  '+// retried backstop message can race a switch inside its park window and steal the wake, so no',
  '+// refusal is recorded anywhere. The switch\'s OWN restore is exempt: it carries `source:\'lead-model\'`',
  '+// plus the non-enumerable',
  '+// `leadModelTransition` claim. The switch\'s own SOURCE RECOVERY is exempt through the service',
  '+// predicate itself (`ownsParkedSession` is false while a recovery is running or waiting for idle).',
  '+function _leadModelSwitchBlocksWake(session, opts) {',
  '+  if (opts && opts.source === \'lead-model\' && opts.leadModelTransition) return false;',
  '+  let service = null;',
  '+  try { service = S.leadModelSwitch; } catch { service = null; } // HANDLE: a partial server state has no switch',
  '+  if (!service || typeof service.ownsParkedSession !== \'function\') return false;',
  '+  try { return service.ownsParkedSession(session?.id) === true; }',
  '+  catch { return false; } // HANDLE: a switch predicate that throws must never wedge a wake',
  '+}',
  '+',
  '@@ -28,0 +47,5 @@ function _startDeferredRestoreSession(session, opts = {}) {',
  '+  if (_leadModelSwitchBlocksWake(session, opts)) {',
  '+    try { wsOutbound.recordSessionDiagnostic(session.id, \'deferred-restore-skip\', { reason: \'lead_model_relaunching\', source: String(opts.source || \'\') }); }',
  '+    catch { /* expected: session diagnostics ring is not constructed in sliced unit harnesses */ }',
  '+    return false;',
  '+  }',
  '',
].join('\n');

test('changedSymbols: the real -U0 diff names _startDeferredRestoreSession', () => {
  const symbols = changedSymbols(REAL_DIFF);
 // The whole point: the function whose BODY the change touches (`_startDeferredRestoreSession`, from
 // hunk 2's header) is a symbol -- that is the name session-class.test.js slices.
  assert.ok(symbols.includes('_startDeferredRestoreSession'), `expected _startDeferredRestoreSession, got ${JSON.stringify(symbols)}`);
 // ...and the new function the change ADDS (hunk 1's added declaration line) is a symbol too.
  assert.ok(symbols.includes('_leadModelSwitchBlocksWake'), 'the added function declaration is a symbol');
 // The insertion point of hunk 1 sits INSIDE `_announceDeferredRestoreRetry`, so `git diff -U0`'s hunk
 // header names it as well -- a known, harmless property of the header rule (a symbol pin can only
 // re-rank rows the planner already reached, never add one).
  assert.ok(symbols.includes('_announceDeferredRestoreRetry'), 'the hunk-header context of hunk 1 is read');
  assert.deepEqual(symbols, [...symbols].sort(), 'the result is sorted');
  assert.equal(new Set(symbols).size, symbols.length, 'the result is unique');
});

// A one-source-file `-U0` diff whose single hunk adds `lines`.
function sourceDiff(file, lines, context = '') {
  const header = `@@ -1,0 +1,${lines.length} @@${context ? ` ${context}` : ''}`;
  return [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    header,
    ...lines.map((line) => `+${line}`),
    '',
  ].join('\n');
}

test('changedSymbols: every recognised declaration form is read', () => {
  const symbols = changedSymbols(sourceDiff(`${CTM}/server/part.js`, [
    'function alphaOne(a) {',
    'async function betaTwo(b) {',
    'function* gammaThree(c) {',
    'deltaFour(a) {',
    'epsilonFive = function () {};',
    'zetaSix = (x) => x;',
    'etaSeven: function () {},',
    'thetaEight: (x) => x,',
    'const iotaNine = async (y) => y;',
    'let kappaTen = function () {};',
    'var lambdaEleven = () => 1;',
  ]));
  assert.deepEqual(symbols, [
    'alphaOne', 'betaTwo', 'gammaThree', 'deltaFour', 'epsilonFive', 'zetaSix',
    'etaSeven', 'thetaEight', 'iotaNine', 'kappaTen', 'lambdaEleven',
  ].sort());
});

test('changedSymbols: a hunk-header function context is read; a headerless hunk contributes nothing', () => {
  assert.deepEqual(changedSymbols(sourceDiff(`${CTM}/server/part.js`, ['  doThing();'], 'function contextTwelve(x) {')), ['contextTwelve']);
  assert.deepEqual(changedSymbols(sourceDiff(`${CTM}/server/part.js`, ['  doThing();'])), []);
});

test('changedSymbols: removed declaration lines count, and the length floor and stop-list apply', () => {
  const removed = [
    'diff --git a/src/removed.js b/src/removed.js',
    '--- a/src/removed.js',
    '+++ b/src/removed.js',
    '@@ -1,3 +1,0 @@',
    '-function removedThirteen(a) {',
    '-fn(a) {',
    '-abcd(a) {',
    '',
  ].join('\n');
  assert.deepEqual(changedSymbols(removed), ['removedThirteen'], 'removed lines count; <5-char names do not');

  const stopped = changedSymbols(sourceDiff(`${CTM}/server/part.js`, [
    'render(a) {',            // stop-list
    'constructor(a) {',       // stop-list
    'exports = function () {}', // stop-list
    'handler: (x) => x,',     // stop-list
    'callback = (x) => x;',   // stop-list
    'keepMeNow(a) {',         // a real name, kept
  ]));
  assert.deepEqual(stopped, ['keepMeNow'], 'the generic stop-list is applied');
});

test('changedSymbols: tests/ diffs and non-JS files are ignored', () => {
  assert.deepEqual(changedSymbols(sourceDiff('tests/foo.test.js', ['function ignoredOne(a) {'])), []);
  assert.deepEqual(changedSymbols(sourceDiff(`${CTM}/tests/bar.test.js`, ['function ignoredTwo(a) {'])), []);
  assert.deepEqual(changedSymbols(sourceDiff('tests-integration/baz.test.js', ['function ignoredThree(a) {'])), []);
  assert.deepEqual(changedSymbols(sourceDiff('tests-e2e/qux.test.js', ['function ignoredFour(a) {'])), []);
  assert.deepEqual(changedSymbols(sourceDiff('tests-slow/quux.test.js', ['function ignoredFive(a) {'])), []);
  assert.deepEqual(changedSymbols(sourceDiff('src/thing.py', ['function ignoredSix(a) {'])), []);
  assert.deepEqual(changedSymbols(sourceDiff('src/thing.json', ['function ignoredSeven(a) {'])), []);
 // ...but a JS source file anywhere else is read, and names are collected across the WHOLE diff.
  const twoFiles = [
    sourceDiff(`${CTM}/server/one.js`, ['function firstSymbol(a) {']),
    sourceDiff(`${AGENT}/lib/two.mjs`, ['const secondSymbol = () => 1;']),
  ].join('');
  assert.deepEqual(changedSymbols(twoFiles), ['firstSymbol', 'secondSymbol']);
});

// ── symbolMentions ────────────────────────────────────────────────────────────────────────────────

test('symbolMentions: the real session-class.test.js names _startDeferredRestoreSession', () => {
  const text = fs.readFileSync(path.join(REPO_ROOT, SESSION), 'utf8');
  const seen = [];
  const mentions = symbolMentions({
    symbols: ['_startDeferredRestoreSession'],
    files: [SESSION],
    readFile: (file) => { seen.push(file); return text; },
  });
  assert.deepEqual(seen, [SESSION], 'the injected readFile is used');
  assert.deepEqual([...mentions.get(SESSION)], ['_startDeferredRestoreSession']);
});

test('symbolMentions: word boundaries hold, an unreadable row is skipped, and an absent symbol is not reported', () => {
  const files = { 'a.js': 'const prefix = _startDeferredRestoreSessionAttempt;', 'b.js': 'call(_startDeferredRestoreSession);', 'c.js': 'nothing here' };
  const mentions = symbolMentions({
    symbols: ['_startDeferredRestoreSession'],
    files: ['a.js', 'missing.js', 'c.js', 'b.js'],
    readFile: (file) => {
      if (file === 'missing.js') throw new Error('ENOENT');
      return files[file];
    },
  });
 // `a.js` names the LONGER identifier only -- the trailing `\b` rejects the prefix match.
  assert.equal(mentions.has('a.js'), false, 'a longer identifier is not a mention');
  assert.equal(mentions.has('missing.js'), false, 'an unreadable row is skipped, not thrown');
  assert.equal(mentions.has('c.js'), false, 'a file with no mention is absent from the Map');
  assert.deepEqual([...mentions.get('b.js')], ['_startDeferredRestoreSession']);
});

test('symbolMentions: no symbols means an empty Map (never an empty-alternation regex)', () => {
  assert.equal(symbolMentions({ symbols: [], files: ['a.js'], readFile: () => 'x' }).size, 0);
});

// ── evaluatesSource (the slice-pin signal) ────────────────────────────────────────────────────────

test('evaluatesSource: every VM/Function evaluation shape is recognised', () => {
  const positives = [
    "const ctx = vm.createContext({});",
    "vm.runInContext(source, ctx);",
    "vm.runInNewContext(text, sandbox);",
    "vm.runInThisContext(slice);",
    "vm.compileFunction(body, [], {});",
    "const s = new vm.Script(source);",
    "vm.Script(source);",
    "const fn = new Function('a', 'return a;');",
    "const fn = new Function(body);",
  ];
  for (const text of positives) assert.equal(evaluatesSource(text), true, `expected an evaluator: ${text}`);
});

test('evaluatesSource: ordinary requires, vm-free sandboxes and lookalikes are NOT evaluators', () => {
  const negatives = [
    "const { Sandbox } = require('./sandbox');\nnew Sandbox(source);",
    "const vmodel = createContext({});",
    "xvm.runInContext(a, b);",                              // no word boundary before `vm`
    "function newFunction(a) { return a; }",                // `new` immediately followed by `Function` is not `new Function(`
    "require('./vm-runner.js');",
    "const script = new Script(source);",                   // `Script` alone is not `vm.Script`
    "",
  ];
  for (const text of negatives) assert.equal(evaluatesSource(text), false, `expected no evaluator: ${text}`);
  assert.equal(evaluatesSource(null), false);
  assert.equal(evaluatesSource(undefined), false);
 // ...but a bare `vm.createContext` property read still proves the file owns a VM context, and so is a hit.
  assert.equal(evaluatesSource("const vm = require('node:vm');\nvm.createContext;"), true);
});

test('collectSymbolMentions: sourceEvaluators is filled from the SAME read as mentions (one read per file)', () => {
  const reads = [];
  const result = collectSymbolMentions({
    plan: {
      dispositions: [
        { file: 'a.test.js', disposition: 'run' },
        { file: 'b.test.js', disposition: 'run' },
        { file: 'c.test.js', disposition: 'run' },
        { file: 'src/not-a-run-row.js', disposition: 'not-impacted' },
      ],
    },
    base: 'HEAD~1',
    execGit: () => sourceDiff(`${CTM}/server/part.js`, ['function changedSymbolName(a) {']),
    readFile: (file) => {
      reads.push(file);
      if (file === 'a.test.js') return "const vm = require('node:vm');\nvm.runInNewContext('changedSymbolName(1)', {});";
      if (file === 'b.test.js') return 'changedSymbolName(2);';
      return 'nothing relevant';
    },
  });
  assert.equal(result.error, null);
  assert.deepEqual(result.symbols, ['changedSymbolName']);
  assert.deepEqual(reads.sort(), ['a.test.js', 'b.test.js', 'c.test.js'], 'each run row is read exactly once, and a non-run row is not read');
  assert.deepEqual([...result.sourceEvaluators], ['a.test.js'], 'only the file that evaluates source is an evaluator');
  assert.deepEqual([...result.mentions.keys()].sort(), ['a.test.js', 'b.test.js'], 'both naming rows are mentions');
});

test('collectSymbolMentions: no changed symbols skips the reads and reports an empty evaluator Set', () => {
  const reads = [];
  const result = collectSymbolMentions({
    plan: { dispositions: [{ file: 'a.test.js', disposition: 'run' }] },
    base: 'HEAD~1',
    execGit: () => '',
    readFile: (file) => { reads.push(file); return 'x'; },
  });
  assert.equal(result.error, null);
  assert.deepEqual(result.symbols, []);
  assert.equal(result.sourceEvaluators.size, 0);
  assert.equal(reads.length, 0, 'no symbols -> no reads at all');
});

test('collectSymbolMentions: a git failure degrades to null mentions AND null evaluators (one line, no throw)', () => {
  const result = collectSymbolMentions({
    plan: { dispositions: [] },
    base: 'HEAD~1',
    execGit: () => { throw new Error('git exploded'); },
    readFile: () => '',
  });
  assert.equal(result.mentions, null);
  assert.equal(result.sourceEvaluators, null);
  assert.equal(result.error, 'git exploded');
});

// ── selection (the measured shape) ────────────────────────────────────────────────────────────────

test('selection: a symbol pin rescues the session-class row a 356-row read key deferred', () => {
 // The measured shape: the change is in a split part, so readLogicalSource's read
 // key is carried by 356 `run` rows -- far above PIN_FANOUT_MAX (8) -- and 26 competing precise pins
 // (fan-out 1-4) fill the pin cap. The session row is one of the 356 and is NOT a pin by reason alone.
  const readReason = { via: CHANGED, depth: 0, read: true };
  const flood = Array.from({ length: 355 }, (_, i) => ({
    file: `${CTM}/tests/flood-${String(i).padStart(3, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [readReason],
  }));
 // 5 shared keys x 4 rows = 20 rows at fan-out 4; 6 unique keys = 6 rows at fan-out 1.
  const sharedPins = Array.from({ length: 20 }, (_, i) => ({
    file: `${CTM}/tests/shared-${String(i).padStart(2, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [{ via: `${CTM}/lib/shared-${i % 5}.js`, depth: 0, read: true }],
  }));
  const uniquePins = Array.from({ length: 6 }, (_, i) => ({
    file: `${CTM}/tests/unique-${String(i).padStart(2, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [{ via: `${CTM}/lib/uniq-${i}.js`, depth: 0, read: true }],
  }));
  const sessionRow = { file: SESSION, project: 'ctm', disposition: 'run', reasons: [readReason] };
  const dispositions = [...flood, ...sharedPins, ...uniquePins, sessionRow];
  const plan = { fallback: false, changes: [{ status: 'M', to: CHANGED }], uncertainty: [], dispositions };
  const inventory = dispositions.map((row) => row.file);
  assert.ok(dispositions.length > 380, 'about 400 run rows, matching the measured plan');

  const withoutSymbols = fast.selectFocusedTests({ plan, inventory });
  assert.ok(!withoutSymbols.pins.includes(SESSION), 'the 356-row read key is not a precise pin');
  assert.ok(!withoutSymbols.files.includes(SESSION), 'so the session row is outside the file budget');
  assert.ok(withoutSymbols.deferred.includes(SESSION), 'and it is deferred by name, never dropped');
  assert.deepEqual(withoutSymbols.symbolPins, [], 'no symbol pins without a mention Map');

 // The mention Map names the session row for a symbol NO OTHER row names -> fan-out 1 -> rank 1.
  const symbolMentionsMap = new Map([[SESSION, new Set(['_startDeferredRestoreSession'])]]);
  const withSymbols = fast.selectFocusedTests({ plan, inventory, symbolMentions: symbolMentionsMap });
  assert.ok(withSymbols.pins.includes(SESSION), 'the symbol makes the session row a precise pin');
  assert.ok(withSymbols.files.includes(SESSION), 'and it is inside the file budget');
  assert.deepEqual(withSymbols.symbolPins, [SESSION], 'the selected symbol pin is reported');
  assert.equal(withSymbols.files.length, libSel.DEFAULT_TEST_FILE_BUDGET, 'the budget is still respected');
});

test('selection: an absent, null or empty symbolMentions leaves the result byte-identical', () => {
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: CHANGED }],
    uncertainty: [],
    dispositions: [
      { file: `${CTM}/tests/a.test.js`, project: 'ctm', disposition: 'run', reasons: [{ via: CHANGED, depth: 1 }] },
      { file: `${CTM}/tests/b.test.js`, project: 'ctm', disposition: 'run', reasons: [{ via: `${CTM}/lib/x.js`, depth: 0, read: true }] },
      { file: SESSION, project: 'ctm', disposition: 'run', reasons: [{ via: CHANGED, depth: 0, read: true }] },
    ],
  };
  const inventory = plan.dispositions.map((row) => row.file);
  const base = fast.selectFocusedTests({ plan, inventory });
  assert.deepEqual(fast.selectFocusedTests({ plan, inventory, symbolMentions: null }), base);
  assert.deepEqual(fast.selectFocusedTests({ plan, inventory, symbolMentions: new Map() }), base);
  assert.deepEqual(base.symbolPins, []);
  assert.deepEqual(base.slicePins, []);
 // `sourceEvaluators` absent, null or empty is likewise byte-identical -- and so is a populated Set
 // with NO symbolMentions (a slice pin needs a named changed symbol, not just a sandbox).
  assert.deepEqual(fast.selectFocusedTests({ plan, inventory, sourceEvaluators: null }), base);
  assert.deepEqual(fast.selectFocusedTests({ plan, inventory, sourceEvaluators: new Set() }), base);
  assert.deepEqual(fast.selectFocusedTests({ plan, inventory, sourceEvaluators: new Set([SESSION]) }), base);
  assert.deepEqual(fast.selectFocusedTests({ plan, inventory, symbolMentions: new Map(), sourceEvaluators: new Set([SESSION]) }), base);
});

// ── selection: SLICE pins rank first ──────────────────────────────────────────────────────────────

test('selection: a source-evaluating row becomes a slice pin and takes the pin slot ahead of a bare mention', () => {
 // Two rows name the same changed symbol: `a` evaluates source text, `b` only mentions it. With no
 // `sourceEvaluators` both are ordinary symbol pins (tier/path order); with the Set, `a` is a SLICE pin
 // and sorts first.
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: CHANGED }],
    uncertainty: [],
    dispositions: [
      { file: `${CTM}/tests/zzz-mentions-only.test.js`, project: 'ctm', disposition: 'run', reasons: [{ via: CHANGED, depth: 0, read: true }] },
      { file: `${CTM}/tests/aaa-slices.test.js`, project: 'ctm', disposition: 'run', reasons: [{ via: CHANGED, depth: 0, read: true }] },
    ],
  };
  const inventory = plan.dispositions.map((row) => row.file);
  const mentions = new Map([
    [`${CTM}/tests/zzz-mentions-only.test.js`, new Set(['_startDeferredRestoreSession'])],
    [`${CTM}/tests/aaa-slices.test.js`, new Set(['_startDeferredRestoreSession'])],
  ]);
  const bare = fast.selectFocusedTests({ plan, inventory, symbolMentions: mentions });
  assert.deepEqual(bare.pins, [`${CTM}/tests/aaa-slices.test.js`, `${CTM}/tests/zzz-mentions-only.test.js`], 'without evaluators both are plain symbol pins (path order)');
  assert.deepEqual(bare.slicePins, [], 'and no slice pins are reported');

  const sliced = fast.selectFocusedTests({ plan, inventory, symbolMentions: mentions, sourceEvaluators: new Set([`${CTM}/tests/zzz-mentions-only.test.js`]) });
  assert.deepEqual(sliced.pins, [`${CTM}/tests/zzz-mentions-only.test.js`, `${CTM}/tests/aaa-slices.test.js`], 'the slice pin sorts first even though its path sorts last');
  assert.deepEqual(sliced.slicePins, [`${CTM}/tests/zzz-mentions-only.test.js`], 'only the evaluator is a slice pin');
  assert.deepEqual(sliced.symbolPins.slice().sort(), [...inventory].sort(), 'both are still symbol pins');
});

// ── meta-test: the MEASURED real counts ───────────────────────────────────────────────
//
// The tests above are synthetic. This one replays the counts measured on the real plan
// (1385 `run` rows; git show of each file), so the numbers cannot drift away from the finding silently:
//
// * `_startDeferredRestoreSession` -- the function `session-class.test.js` slices -- is named by 12
// `run` rows. That is ABOVE `PIN_FANOUT_MAX` (8), so the reason-only rule scores nothing for it; and
// at or below `SYMBOL_FANOUT_MAX` (16), so the symbol edge does score it (12). All 12 score 12 and
// sort by path, so the symbol rule alone still leaves session-class 23rd of `pinCap` 20.
// * 16 OTHER rows clear the pin gate at fan-out 1-5 -- the measured top-of-list set, histogram
// 1,2,2,3,3,3,3,3,4,4,4,4,5,5,5,5 -- and fill 16 of the 20 pin slots (`pinCap = floor(30 * 2/3)`).
// * 7 of those 12 rows EVALUATE SOURCE TEXT (they slice the function into a VM sandbox): session-class,
// resume-restore-quarantine, session-resume-residuals-v6, resume-preflight-observability,
// lifecycle-wake-failure-verdict, tests-integration/dal-parity and tests-integration/host-adoption-gate.
//
// With the 7 slice pins ranked first they take pin ranks 1-7, well inside `pinCap` 20, so session-class
// IS selected -- the fix the finding asked for.
//
// The scratch replay of the real plan measured slightly more: 8 of the 12 naming rows match the
// evaluator regex (host-death-drain.test.js evaluates source via `new Function(`), and the plan carries
// 9 slice pins in all -- terminal-bootstrap-deferred-serves-snapshot and api-sessions-delegate also
// evaluate source and name OTHER changed symbols (`_announceDeferredRestoreRetry`, `createLeadModelSwitch`).
// session-class is pin rank 7 there and is in `files`. This test uses the 7 the measurement named, so its
// synthetic slice count is 7, not 9.
test('meta: on the measured counts the 7 source evaluators are slice pins and session-class IS in files', () => {
 // The plan's own read key: fan-out 356 (356 rows carry it) -- far above PIN_FANOUT_MAX, so it is never
 // a pin by itself. This is the whole reason a derived symbol edge is needed.
  const readReason = { via: CHANGED, depth: 0, read: true };
 // The 12 `run` rows that name the symbol, on their real paths. Sorted by (tier, path) the group is
 // agent-bundle..., host-death..., lead-route-dead..., lifecycle..., resume-preflight..., resume-restore...,
 // session-class, session-resume-residuals-v6, windows-terminal-host, then the two integration and one
 // e2e row.
  const symbolRows = [
    `${CTM}/tests/agent-bundle-drift-closed-lane.test.js`,
    `${CTM}/tests/host-death-drain.test.js`,
    `${CTM}/tests/lead-route-dead-relaunch.test.js`,
    `${CTM}/tests/lifecycle-wake-failure-verdict.test.js`,
    `${CTM}/tests/resume-preflight-observability.test.js`,
    `${CTM}/tests/resume-restore-quarantine.test.js`,
    SESSION,
    `${CTM}/tests/session-resume-residuals-v6.test.js`,
    `${CTM}/tests/windows-terminal-host.test.js`,
    `${CTM}/tests-integration/dal-parity.test.js`,
    `${CTM}/tests-integration/host-adoption-gate.test.js`,
    `${CTM}/tests-e2e/perf-smoke.test.js`,
  ].map((file) => ({ file, project: 'ctm', disposition: 'run', reasons: [readReason] }));
 // The 7 rows measured to evaluate source text (a VM sandbox), by their real paths.
  const EVALUATORS = [
    SESSION,
    `${CTM}/tests/resume-restore-quarantine.test.js`,
    `${CTM}/tests/session-resume-residuals-v6.test.js`,
    `${CTM}/tests/resume-preflight-observability.test.js`,
    `${CTM}/tests/lifecycle-wake-failure-verdict.test.js`,
    `${CTM}/tests-integration/dal-parity.test.js`,
    `${CTM}/tests-integration/host-adoption-gate.test.js`,
  ];
 // The 16 competing pins, on their real paths, built so each row's score equals the measured one. A
 // row's score is the SMALLEST fan-out among its keys, so `shared5` (fan-out 5) is given a 5th carrier
 // (row 4) whose own `shared3a` keeps its score at 3 -- reproducing the histogram exactly.
  const pinRow = (file, keys) => ({ file, project: 'ctm', disposition: 'run', reasons: keys.map((via) => ({ via, depth: 0, read: true })) });
  const shared1 = `${CTM}/lib/shared-1.js`;
  const shared2 = `${CTM}/lib/shared-2.js`;
  const shared3a = `${CTM}/lib/shared-3a.js`;
  const shared3b = `${CTM}/lib/shared-3b.js`;
  const shared4 = `${CTM}/lib/shared-4.js`;
  const shared5 = `${CTM}/lib/shared-5.js`;
  const competing = [
    pinRow(`${CTM}/tests/lead-switch-pivot.test.js`, [shared1]),
    pinRow(`${CTM}/tests/restore-retry-announce.test.js`, [shared2]),
    pinRow(`${CTM}/tests/terminal-bootstrap-deferred-serves-snapshot.test.js`, [shared2]),
    pinRow(`${CTM}/tests/native-agent-model-args.test.js`, [shared3a, shared5]),
    pinRow(`${INSTALLER}/tests/lockfiles-ship.test.js`, [shared3a]),
    pinRow(`${CTM}/tests-integration/db-access-boundaries.test.js`, [shared3a, shared3b]),
    pinRow('tests-integration/ledger-merge-drivers.test.js', [shared3b]),
    pinRow('tests-integration/platform-skips.test.js', [shared3b]),
    pinRow(`${CTM}/tests/adopted-launch-environment.test.js`, [shared4]),
    pinRow(`${CTM}/tests/dsh-model-switch.test.js`, [shared4]),
    pinRow(`${CTM}/tests/lead-route-preflight.test.js`, [shared4]),
    pinRow(`${CTM}/tests/opencode-launch-model.test.js`, [shared4]),
    pinRow(`${CTM}/tests/codex-source-handoff.test.js`, [shared5]),
    pinRow(`${CTM}/tests/lead-switch-history-mode.test.js`, [shared5]),
    pinRow(`${CTM}/tests/park-composer-dialog.test.js`, [shared5]),
    pinRow(`${CTM}/tests-integration/api-sessions-delegate.test.js`, [shared5]),
  ];
 // Another 344 rows carry only the wide read key, so the plan's read key fans out to 356 rows.
  const flood = Array.from({ length: 344 }, (_, i) => ({
    file: `${CTM}/tests/flood-${String(i).padStart(3, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [readReason],
  }));
  const dispositions = [...symbolRows, ...competing, ...flood];
  const plan = { fallback: false, changes: [{ status: 'M', to: CHANGED }], uncertainty: [], dispositions };
  const inventory = dispositions.map((row) => row.file);
  assert.equal(dispositions.length, 372, '356 wide-read rows + the 16 competing pins');
  assert.equal(dispositions.filter((row) => (row.reasons || []).some((reason) => reason.via === CHANGED)).length, 356, 'the read key fans out to 356 rows');

  const withoutSymbols = fast.selectFocusedTests({ plan, inventory });
  assert.ok(!withoutSymbols.pins.includes(SESSION), 'reason-only: the 356-row read key is not a pin');
  assert.ok(withoutSymbols.deferred.includes(SESSION), 'reason-only: session-class is deferred');

 // 12 rows name the symbol -> fan-out 12 -> above PIN_FANOUT_MAX (8) but at/below SYMBOL_FANOUT_MAX (16).
  const mentions = new Map(symbolRows.map((row) => [row.file, new Set(['_startDeferredRestoreSession'])]));
  assert.equal(mentions.size, 12, '12 run rows name _startDeferredRestoreSession');
  assert.ok(libSel.SYMBOL_FANOUT_MAX === 16 && libSel.PIN_FANOUT_MAX === 8, 'the two gates are 16 and 8');

 // The symbol rule ALONE is not enough: all 12 rows score 12, so only four fit ranks 17-20 and
 // session-class (7th by path) is still outside the 20-pin cap. This is the state the correction fixes.
  const symbolsOnly = fast.selectFocusedTests({ plan, inventory, symbolMentions: mentions });
  assert.equal(symbolsOnly.pins.length, 20, 'the pin bucket is capped at floor(30 * 2/3) = 20');
  assert.equal(symbolsOnly.pins.indexOf(SESSION), -1, 'symbol pins alone do not reach session-class (rank 23 > cap 20)');
  assert.ok(!symbolsOnly.files.includes(SESSION), 'so it is still deferred without the slice rule');

 // ...and WITH the evaluator Set the 7 slice pins take ranks 1-7, so session-class is selected.
  const sliced = fast.selectFocusedTests({ plan, inventory, symbolMentions: mentions, sourceEvaluators: new Set(EVALUATORS) });
  assert.ok(sliced.files.includes(SESSION), 'WITH the slice rule session-class IS in `files`');
  assert.ok(sliced.slicePins.includes(SESSION), 'and it is reported in `slicePins`');
  assert.equal(sliced.slicePins.length, 7, 'all 7 measured evaluators are slice pins');
  assert.deepEqual([...sliced.slicePins].sort(), [...EVALUATORS].sort(), 'the slice pins are exactly the measured evaluators');
  assert.equal(sliced.pins.indexOf(SESSION), 3, 'the slice pins sort first: session-class is pin rank 4');
  assert.equal(sliced.pins.length, 20, 'the pin bucket is still capped at 20');
 // A row that names the symbol but does NOT evaluate source is a plain symbol pin, never a slice pin.
  const nonEvaluator = `${CTM}/tests/agent-bundle-drift-closed-lane.test.js`;
  assert.ok(mentions.has(nonEvaluator), 'the non-evaluator does name the symbol');
  assert.ok(!EVALUATORS.includes(nonEvaluator));
  assert.ok(!sliced.slicePins.includes(nonEvaluator), 'a non-evaluator naming the symbol is not a slice pin');
  assert.ok(sliced.files.includes(nonEvaluator), 'it is still pinned (symbol pin) and selected');
});
