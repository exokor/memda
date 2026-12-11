'use strict';

// SYMBOL PINS: a changed function's NAME pins the tests that slice it.
//
// Finding, replayed over a run of landed commits (a lead-model switch that owns the session it parked,
// the usage-limit program surface, the sandboxed review-worker Bash, the phone prompt card) and their
// follow-up fixes:
// The change touched the body of `_startDeferredRestoreSession` in
// `packages/ctm/server/parts/54-start-deferred.js`; `packages/ctm/tests/session-class.test.js`
// slices that exact function into a VM sandbox, so it went red. The planner DID reach that test, but
// only through a `{via:<part>, read:true}` reason produced by `readLogicalSource('packages/ctm/server.js')`,
// which expands to EVERY split part: the key `read:packages/ctm/server/parts/54-start-deferred.js`
// is carried by 356 `run` rows, far above `PIN_FANOUT_MAX` (8), so tools/lib-focused-select.js treated it
// as imprecise and the 30-file budget deferred the test (measured rank 191 of that plan's pins).
// ~340 CTM test files slice functions this way, so a per-test contract is the wrong fix. The general
// rule:
//
//   A function whose body or signature the staged change touches is a SYMBOL. A `run` row whose test
//   file's SOURCE TEXT names that symbol literally (word boundary) carries a `symbol:<name>` pin
//   reason. Its fan-out is the number of `run` rows naming it; at most `PIN_FANOUT_MAX` makes it a
//   precise pin, ranked with the other pins.
//
// That is a DERIVED input -> test edge (the change's own function names -> the tests that name them),
// restricted to rows the planner already reached, so it never ADDS a test the plan did not reach. It
// only re-ranks.
//
// SLICE PINS (tools/lib-focused-select.js ranks them FIRST): the strongest form of that edge. A row that
// names a changed symbol AND whose test file EVALUATES SOURCE TEXT -- its text matches `SOURCE_EVALUATOR`
// below -- executes the changed function's own code in a sandbox, so ANY new free identifier or
// signature change breaks it. The lead-model-switch commit added a call to `_leadModelSwitchBlocksWake`,
// which session-class's VM sandbox did not define; the fix then had to teach that test the new
// pin (3 added lines in packages/ctm/tests/session-class.test.js). Identifier resolution inside
// the sliced text is the most direct evidence a plan can carry. Measured on that plan: of
// the 12 `run` rows naming `_startDeferredRestoreSession`, 7 evaluate source text -- session-class,
// resume-restore-quarantine, session-resume-residuals-v6, resume-preflight-observability,
// lifecycle-wake-failure-verdict, tests-integration/dal-parity and tests-integration/host-adoption-gate.
//
// This module is PURE: no fs, no git, no spawning, no clock. `changedSymbols` is a pure text -> names
// function; `symbolMentions` reads candidate files through an INJECTED `readFile`, so the caller owns
// all I/O. `collectSymbolMentions` is the one-call wiring seam: it takes injected `execGit`/`readFile`
// (still no direct I/O here) and returns the Map tools/lib-focused-select.js#selectFocusedTests consumes,
// or `{ mentions: null, error }` so the caller degrades to today's selection.

// A test file is never a SOURCE of symbols: a change to a test does not pin other tests by function
// name. The four conventional tier directories (a path under ANY project's `tests/`, `tests-integration/`,
// `tests-e2e/`, `tests-slow/`) are skipped, matching tools/lib-focused-select.js#tierOf.
const TEST_DIR = /(^|\/)(tests|tests-integration|tests-e2e|tests-slow)\//;
// Only JavaScript and the shipped HTML that carries inline script count as a symbol source.
const SOURCE_EXT = /\.(?:js|mjs|cjs|html)$/i;

// Which test files EVALUATE SOURCE TEXT: a file that hands source text to a VM or to the `Function`
// constructor runs the changed function's own code, so a new free identifier or a signature change
// breaks it (see SLICE PINS above -- the `_leadModelSwitchBlocksWake` call is exactly that).
// No `g` flag, so `.test()` carries no lastIndex state between files.
const SOURCE_EVALUATOR = /\bvm\.(?:createContext|runInContext|runInNewContext|runInThisContext|compileFunction|Script)\b|\bnew\s+vm\.Script\b|\bnew\s+Function\s*\(/;

// Names shorter than this are too generic to pin anything (a 3-4 char local helper name appears in
// hundreds of unrelated files by accident). Matches the `name.length >= 5` floor.
const MIN_SYMBOL_LENGTH = 5;

// A short, deliberately boring stop-list: these names describe a SHAPE, not the changed function, so a
// test naming `render` or `handler` says nothing about which function changed. Kept short on purpose
// (a long curated list is a maintenance trap); extend it only with evidence.
const STOP_NAMES = new Set(['constructor', 'render', 'handler', 'callback', 'default', 'module', 'exports', 'require']);
// A JS keyword is never a declared name even when its line shape mimics the method-shorthand form
// (`while (x) {`, `switch (y) {`, `function (z) {`). Without this, `while (` reads as a method `while`.
const KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'return', 'throw',
  'try', 'catch', 'finally', 'function', 'class', 'new', 'typeof', 'delete', 'void', 'yield',
  'await', 'async', 'super', 'this', 'in', 'of', 'instanceof', 'import', 'export', 'const', 'let', 'var',
]);

const IDENT = '[A-Za-z_$][\\w$]*';
// The recognised declaration forms, in match order. A line is classified by the FIRST form that
// matches, so `function name(` is not also read as a method shorthand. Each carries the declared name
// in group 1.
const DECLARATIONS = [
  // `function name(` / `async function name(` / `function* name(`
  new RegExp(`^(?:async\\s+)?function\\s*\\*?\\s*(${IDENT})\\s*\\(`),
  // `name = function` / `name = (...) =>` / `name = async (...) =>`
  new RegExp(`^(${IDENT})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>)`),
  // `name: function` / `name: (...) =>` / `name: async (...) =>` (object-literal members)
  new RegExp(`^(${IDENT})\\s*:\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>)`),
  // `const|let|var name = (async )?(function|(...) =>)`
  new RegExp(`^(?:const|let|var)\\s+(${IDENT})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>)`),
  // method shorthand at line start: `name(...) {` / `async name(...) {`
  new RegExp(`^(?:async\\s+)?(${IDENT})\\s*\\([^)]*\\)\\s*\\{`),
];

// The declared name on ONE source line, or null. `rawLine` is a diff line with its leading +/- already
// stripped (original indentation preserved); the declaration forms are all anchored at line start
// after leading whitespace.
function declaredName(rawLine) {
  const line = String(rawLine).replace(/^\s+/, '');
  for (const pattern of DECLARATIONS) {
    const match = pattern.exec(line);
    if (!match) continue;
    const name = match[1];
    if (name.length < MIN_SYMBOL_LENGTH) continue;
    if (STOP_NAMES.has(name) || KEYWORDS.has(name)) continue;
    return name;
  }
  return null;
}

// The path a `+++ b/<path>` (or `--- a/<path>`) diff line names, or null for `/dev/null` / an empty
// remainder. Git's one-char `a/`|`b/` prefix is stripped; a trailing `\t<timestamp>` is dropped.
function diffPath(line) {
  let rest = String(line).slice(4).split('\t')[0].trim();
  if (rest === '/dev/null') return null;
  if (rest.startsWith('a/') || rest.startsWith('b/')) rest = rest.slice(2);
  return rest || null;
}

// The function context a hunk header carries (`@@ ... @@ <context>`), or '' when it has none.
function hunkContext(line) {
  const match = /^@@[\s\S]*?@@\s?([\s\S]*)$/.exec(line);
  return match ? match[1] : '';
}

/**
 * From a unified diff (`git diff -U0` style, many files), the sorted unique function NAMES the change
 * touches, taken from (a) hunk-header function context (`@@ ... @@ <context>`) and (b) added/removed
 * lines that declare a function. Only diffs of non-test source files (JS/MJS/CJS/HTML outside a
 * `tests/`-style directory) count. Pure: a string in, a string array out.
 */
function changedSymbols(diffText) {
  const symbols = new Set();
  // The current file's path, or null when the current file is a test/non-source file (or before the
  // first `+++` line): its hunks and +/- lines are then ignored wholesale.
  let source = null;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('diff --git ')) { source = null; continue; }
    if (line.startsWith('+++ ')) {
      const file = diffPath(line);
      source = file && SOURCE_EXT.test(file) && !TEST_DIR.test(file) ? file : null;
      continue;
    }
    if (line.startsWith('--- ')) continue;
    if (source === null) continue;
    if (line.startsWith('@@')) {
      const name = declaredName(hunkContext(line));
      if (name) symbols.add(name);
      continue;
    }
    if (line.startsWith('+') || line.startsWith('-')) {
      const name = declaredName(line.slice(1));
      if (name) symbols.add(name);
    }
  }
  return [...symbols].sort();
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether a test file's text evaluates source (a VM context or a `Function` constructor). */
function evaluatesSource(text) {
  return SOURCE_EVALUATOR.test(String(text || ''));
}

/**
 * For each candidate test file, the SYMBOLS its text names literally at a word boundary, and -- in the
 * SAME read -- whether the file EVALUATES SOURCE TEXT (the slice-pin signal above). `readFile` is
 * injected (the module stays pure); a row whose read throws is SKIPPED, never thrown. Returns
 * `Map<file, Set<symbol>>` holding only files with at least one mention. One combined regex is built
 * for the whole call, never one per symbol per file. When `evaluators` is a Set it is FILLED with the
 * files whose text matches SOURCE_EVALUATOR -- no second read, ever.
 */
function symbolMentions({ symbols, files, readFile, evaluators = null }) {
  const mentions = new Map();
  const names = [...new Set((symbols || []).filter((name) => typeof name === 'string' && name.length > 0))];
  if (names.length === 0) return mentions;
  const pattern = new RegExp(`\\b(?:${names.map(escapeRegExp).join('|')})\\b`, 'g');
  const collectEvaluators = evaluators && typeof evaluators.add === 'function';
  for (const file of files || []) {
    let text;
    try {
      text = readFile(file);
    } catch {
      // HANDLE: an unreadable `run` row is skipped, never a reason to throw or to widen the selection.
      continue;
    }
    if (typeof text !== 'string' || text.length === 0) continue;
    if (collectEvaluators && SOURCE_EVALUATOR.test(text)) evaluators.add(file);
    const found = new Set();
    for (const match of text.matchAll(pattern)) found.add(match[0]);
    if (found.size) mentions.set(file, found);
  }
  return mentions;
}

/**
 * The one-call wiring seam tools/fast-precommit.js uses (so that file grows by a call, not by a block).
 * Diffs the plan's change set (`base...HEAD`, the same base/mode tools/test-plan.js#changedFiles diffs in
 * `snapshot` mode) through the injected `execGit`, extracts the changed symbols, and reads the plan's
 * `run` rows through the injected `readFile`. ANY failure (git error, read error) is caught and
 * returned as `{ mentions: null, sourceEvaluators: null, error }` so the caller degrades to the
 * selector WITHOUT symbol pins -- the commit is never failed and the selection is never widened.
 * `execGit(args)` returns the diff text; `readFile(repoRelativePath)` returns a file's text.
 *
 * `sourceEvaluators` is the Set of `run`-row files that evaluate source text (tools/lib-focused-select.js
 * ranks those rows FIRST as slice pins); it is filled by the same read that builds `mentions`, so the
 * cost is one `SOURCE_EVALUATOR.test` per file, never a second read.
 */
function collectSymbolMentions({ plan, base, execGit, readFile }) {
  try {
    const symbols = changedSymbols(execGit(['diff', '--no-ext-diff', '--no-color', '-U0', `${base}...HEAD`]));
    // No changed symbols -> no symbol pin and no slice pin is possible, so skip the reads entirely.
    if (symbols.length === 0) return { mentions: new Map(), sourceEvaluators: new Set(), symbols: [], error: null };
    const files = [...new Set((plan && plan.dispositions ? plan.dispositions : [])
      .filter((row) => row && row.disposition === 'run' && typeof row.file === 'string')
      .map((row) => row.file))];
    const sourceEvaluators = new Set();
    const mentions = symbolMentions({ symbols, files, readFile, evaluators: sourceEvaluators });
    return { mentions, sourceEvaluators, symbols, error: null };
  } catch (error) {
    // HANDLE: a git/read failure degrades to the reason-only selection and returns the message for the
    // caller to print -- it never fails the commit and never widens the selection.
    return { mentions: null, sourceEvaluators: null, symbols: [], error: error && error.message ? error.message : String(error) };
  }
}

module.exports = { changedSymbols, symbolMentions, collectSymbolMentions, evaluatesSource, SOURCE_EVALUATOR };
