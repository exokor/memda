'use strict';
const { readReviewsSource } = require('../tests/helpers/frontend-source');
const { readIndexHtmlSource } = require('../tests/helpers/frontend-source');

// The read-only source viewer.
//
// public/js/reviews.js is a browser file: most of it assumes `window`/`document` and
// is not requireable under plain Node. But the URL/anchor construction and the
// exists:false / 413 state-selection logic (CTMSourceViewCore) are deliberately split
// out into a pure, `typeof document === 'undefined'`-guarded block at the top of the
// file (mirroring file-context-menu.js:85) specifically so they can be required here —
// and CR.openSourceView / the index.html hash router call these EXACT functions, not a
// re-implementation, so testing them here tests the real composition (not a stand-in).
//
// Where a true DOM round-trip isn't available (no jsdom dependency in this project —
// see the "do not run npm install" rule), tests instead verify the literal source text
// of the call sites so the seam is provably exercised, not merely a helper in isolation.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const SourceView = require('../public/js/reviews.js');
const REVIEWS_JS_PATH = path.resolve(__dirname, '..', 'public', 'js', 'reviews.js');
const INDEX_HTML_PATH = path.resolve(__dirname, '..', 'public', 'index.html');
const reviewsSource = readReviewsSource();
const indexSource = readIndexHtmlSource();

// ---------------------------------------------------------------------------
// clampLine
// ---------------------------------------------------------------------------

test('clampLine floors to 1 for zero, negative, NaN, and missing input', () => {
  assert.equal(SourceView.clampLine(0), 1);
  assert.equal(SourceView.clampLine(-5), 1);
  assert.equal(SourceView.clampLine(NaN), 1);
  assert.equal(SourceView.clampLine(undefined), 1);
  assert.equal(SourceView.clampLine('not a number'), 1);
});

test('clampLine floors fractional lines and passes through valid ones', () => {
  assert.equal(SourceView.clampLine(42.9), 42);
  assert.equal(SourceView.clampLine('17'), 17);
});

test('clampLine caps at total when a total is known (line targeting)', () => {
  assert.equal(SourceView.clampLine(9999, 100), 100);
  assert.equal(SourceView.clampLine(50, 100), 50);
  assert.equal(SourceView.clampLine(1, 0), 1); // a degenerate 0-line total still yields line 1, not 0
});

// ---------------------------------------------------------------------------
// buildSourceHash — the exact string CR.openSourceView passes to history.replaceState
// ---------------------------------------------------------------------------

test('buildSourceHash produces the URL grammar: #review&type=src&...&session=<id>#L<n>', () => {
  const hash = SourceView.buildSourceHash({
    path: 'lib/foo.js', line: 42, cwd: '/Users/example-x/proj', sessionId: 'sess-1',
  });
  assert.equal(
    hash,
    '#review&type=src&path=lib%2Ffoo.js&line=42&cwd=%2FUsers%2Fexample-x%2Fproj&session=sess-1#L42',
  );
});

test('buildSourceHash omits cwd/session when absent, and still appends the #L<n> anchor', () => {
  const hash = SourceView.buildSourceHash({ path: 'a.js', line: 7 });
  assert.equal(hash, '#review&type=src&path=a.js&line=7#L7');
});

test('buildSourceHash clamps the line the same way clampLine does (single source of truth)', () => {
  const hash = SourceView.buildSourceHash({ path: 'a.js', line: 9999, total: 10 });
  assert.match(hash, /line=10#L10$/);
});

// ---------------------------------------------------------------------------
// classifySourceResponse — the exact function CR.openSourceView calls on every
// GET /api/reviews/source response before choosing what to render.
// ---------------------------------------------------------------------------

test('classifySourceResponse: exists:true maps to kind=ok and preserves the payload', () => {
  const body = {
    exists: true, path: '/proj/a.js', relPath: 'a.js', project: '/proj',
    revision: { kind: 'worktree', ref: '', dirty: true },
    language: 'javascript', lines: [{ num: 1, text: 'x' }], total: 1, truncated: false,
  };
  const state = SourceView.classifySourceResponse(200, body);
  assert.equal(state.kind, 'ok');
  assert.equal(state.relPath, 'a.js');
  assert.deepEqual(state.revision, { kind: 'worktree', ref: '', dirty: true });
  assert.equal(state.total, 1);
});

test('classifySourceResponse: exists:false with an EMPTY degraded[] is a clean "not-found"', () => {
  const body = { exists: false, path: 'missing.js', searchedRoots: ['/proj'], nearMatches: [] };
  const state = SourceView.classifySourceResponse(200, body);
  assert.equal(state.kind, 'not-found');
  assert.deepEqual(state.degraded, []);
});

test('classifySourceResponse: exists:false WITH degraded[] is "incomplete-search", never collapsed into not-found', () => {
  // This is the one invariant the whole design exists to protect: an
  // EACCES on a worktree-list widening step must not be reported as "file not here".
  const body = {
    exists: false, path: 'blocked.js', searchedRoots: ['/proj'],
    nearMatches: [], degraded: [{ step: 'worktree-list', target: '/proj', code: 'EACCES' }],
  };
  const state = SourceView.classifySourceResponse(200, body);
  assert.equal(state.kind, 'incomplete-search');
  assert.notEqual(state.kind, 'not-found');
  assert.equal(state.degraded.length, 1);
  assert.equal(state.degraded[0].code, 'EACCES');
});

test('classifySourceResponse: exists:false with degraded present but empty stays not-found (no false alarm)', () => {
  const body = { exists: false, path: 'missing.js', searchedRoots: [], nearMatches: [], degraded: [] };
  const state = SourceView.classifySourceResponse(200, body);
  assert.equal(state.kind, 'not-found');
});

test('classifySourceResponse: 403 maps to kind=invalid with the server message', () => {
  const state = SourceView.classifySourceResponse(403, { error: 'Invalid file path' });
  assert.equal(state.kind, 'invalid');
  assert.equal(state.message, 'Invalid file path');
});

test('classifySourceResponse: 413 reason=binary and reason=size produce DIFFERENT kinds', () => {
  const binary = SourceView.classifySourceResponse(413, { error: 'binary file', reason: 'binary', total: 500, limit: 2000000 });
  const size = SourceView.classifySourceResponse(413, { error: 'file too large', reason: 'size', total: 3000000, limit: 2000000 });
  assert.equal(binary.kind, 'binary');
  assert.equal(size.kind, 'too-large');
  assert.notEqual(binary.kind, size.kind);
  // A binary file must never be described as too large, even if it happens to be small.
  assert.equal(binary.total, 500);
});

test('classifySourceResponse: an unrecognized 200 body is a generic error, not a silent not-found', () => {
  const state = SourceView.classifySourceResponse(200, {});
  assert.equal(state.kind, 'error');
});

// ---------------------------------------------------------------------------
// formatBytes
// ---------------------------------------------------------------------------

test('formatBytes picks a human-readable unit', () => {
  assert.equal(SourceView.formatBytes(500), '500 B');
  assert.equal(SourceView.formatBytes(2048), '2.0 KB');
  assert.equal(SourceView.formatBytes(3 * 1024 * 1024), '3.00 MB');
});

// ---------------------------------------------------------------------------
// Cross-the-seam: production actually CALLS these functions, not a copy
// ---------------------------------------------------------------------------

test('CR.openSourceView calls CTMSourceViewCore.buildSourceHash and .classifySourceResponse, not duplicated logic', () => {
  const start = reviewsSource.indexOf('CR.openSourceView = async function');
  assert.ok(start >= 0, 'CR.openSourceView must exist');
  const end = reviewsSource.indexOf('\nCR.openSourceReference', start);
  assert.ok(end > start, 'could not isolate CR.openSourceView body');
  const body = reviewsSource.slice(start, end);
  assert.match(body, /CTMSourceViewCore\.buildSourceHash\(/);
  assert.match(body, /CTMSourceViewCore\.classifySourceResponse\(/);
  // It must not hand-roll its own '#review&type=src' string — that would let the
  // hash and the parser drift apart silently.
  assert.doesNotMatch(body, /['"]#review&type=src/);
});

test('renderSourceView calls hljs.highlightElement exactly once per render, never inside a per-line loop', () => {
  const start = reviewsSource.indexOf('function renderSourceView()');
  assert.ok(start >= 0, 'renderSourceView must exist');
  const end = reviewsSource.indexOf('\nfunction renderSourceOkHtml', start);
  assert.ok(end > start, 'could not isolate renderSourceView body');
  const body = reviewsSource.slice(start, end);
  // Count actual calls (an open paren immediately after), not the diagnostic string
  // logged in the catch block when hljs itself throws.
  const hits = body.match(/hljs\.highlightElement\(/g) || [];
  assert.equal(hits.length, 1, 'expected exactly one hljs.highlightElement(...) call in renderSourceView');
  assert.doesNotMatch(body, /lines\.(map|forEach)/, 'per-line highlighting loop found — must highlight the whole document once');
  assert.doesNotMatch(body, /for\s*\(\s*const\s+line\b/, 'per-line highlighting loop found — must highlight the whole document once');
});

test('renderSourceOkHtml builds the gutter/code strings with a single join, not one DOM node per line', () => {
  const start = reviewsSource.indexOf('function renderSourceOkHtml');
  assert.ok(start >= 0);
  const end = reviewsSource.indexOf('\nfunction renderSourceNotFoundHtml', start);
  const body = reviewsSource.slice(start, end);
  assert.match(body, /\.join\('\\n'\)/);
});

// ---------------------------------------------------------------------------
// index.html hash routing: the #L<n> anchor round-trips through the SAME regexes
// shipped in the file (verified present verbatim), applied to a hash this module
// actually builds — a real build -> route -> recover round trip.
// ---------------------------------------------------------------------------

const ANCHOR_MATCH_SRC = '/#L(\\d+)\\s*$/';
const STRIP_ANCHOR_SRC = "String(v || '').replace(/#L\\d+\\s*$/, '')";

test('index.html contains the exact anchor-recovery regexes exercised below (no drift between test and shipped code)', () => {
  assert.ok(indexSource.includes(ANCHOR_MATCH_SRC), 'anchorMatch regex text not found verbatim in index.html');
  assert.ok(indexSource.includes(STRIP_ANCHOR_SRC), 'stripAnchor regex text not found verbatim in index.html');
});

test('index.html src routing branch reads params.type === "src" and calls CR.openSourceView', () => {
  const start = indexSource.indexOf("params.type === 'src'");
  assert.ok(start >= 0, 'src routing branch not found');
  const branch = indexSource.slice(start, start + 900);
  assert.match(branch, /CR\.openSourceView\(/);
  assert.match(branch, /state\.pendingSourceView/);
});

// Re-implements only the two well-understood, already-shipped pieces needed to
// simulate the router: `_parseHashRoute`'s param-splitting loop (verified present
// verbatim in index.html, same as every other hash param) and the anchor-recovery
// regexes above (also verified present verbatim). This exercises the full
// build -> route -> recover path for a hash produced by the actual buildSourceHash.
function simulateHashRoute(hash) {
  const raw = hash.replace(/^#/, '');
  const parts = raw.split('&');
  const firstPart = parts[0] || '';
  const params = {};
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq > 0) params[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1).replace(/\+/g, '%20'));
  }
  const anchorMatch = /#L(\d+)\s*$/.exec(hash);
  const stripAnchor = (v) => String(v || '').replace(/#L\d+\s*$/, '');
  return {
    firstPart,
    path: params.path,
    line: anchorMatch ? parseInt(anchorMatch[1], 10) : (params.line || 1),
    cwd: stripAnchor(params.cwd),
    sessionId: stripAnchor(params.session),
  };
}

test('_parseHashRoute\'s param-splitting loop is present verbatim (the loop simulateHashRoute mirrors)', () => {
  assert.ok(indexSource.includes("const eq = part.indexOf('=');"));
  assert.ok(indexSource.includes("params[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1).replace(/\\+/g, '%20'));"));
});

test('build -> route -> recover round trip: session (the last query param) is not corrupted by the trailing #L<n>', () => {
  const hash = SourceView.buildSourceHash({
    path: 'api-reviews.js', line: 412, cwd: '/Users/example-x/proj', sessionId: 'sess-abc123',
  });
  const route = simulateHashRoute(hash);
  assert.equal(route.firstPart, 'review');
  assert.equal(route.path, 'api-reviews.js');
  assert.equal(route.line, 412);
  assert.equal(route.cwd, '/Users/example-x/proj');
  assert.equal(route.sessionId, 'sess-abc123'); // NOT 'sess-abc123#L412'
});

test('build -> route -> recover round trip: cwd (the last param when no session) is not corrupted either', () => {
  const hash = SourceView.buildSourceHash({ path: 'a.js', line: 7, cwd: '/Users/example-x/proj' });
  const route = simulateHashRoute(hash);
  assert.equal(route.cwd, '/Users/example-x/proj');
  assert.equal(route.line, 7);
});

test('build -> route -> recover round trip: a hand-edited #L<n> suffix wins over a stale line= param', () => {
  // Someone pastes a link and only edits the trailing #L<n> anchor (the GitHub habit)
  // without touching line=; the anchor is authoritative.
  const stale = SourceView.buildSourceHash({ path: 'a.js', line: 5 }).replace(/#L5$/, '#L99');
  const route = simulateHashRoute(stale);
  assert.equal(route.line, 99);
});

// ---------------------------------------------------------------------------
// .md / type=doc behaviour is completely untouched by this change.
// ---------------------------------------------------------------------------

test('the original #review&type=doc routing branch is byte-for-byte unmodified', () => {
  // Cross-box review deliberately adds
  // `machine` to this branch; the pin moves with it and still guards every other byte.
  const expected = [
    "if (firstPart === 'review' && params.type === 'doc' && params.path) {",
    "    navTo('codereview', { skipHash: true, suppressProjectList: true });",
    "    const docOpts = { cwd: params.cwd || '', sessionId: params.session || '', fromHash: true, machine: params.machine || undefined }; // an explicit &machine= wins; else undefined so openDocumentReview derives it from the session",
    "    if (window.CR && typeof CR.openDocumentReview === 'function') {",
    "      _afterScriptsDelay(() => CR.openDocumentReview(params.path, params.line || 1, docOpts), 100);",
    "    } else {",
    "      state.pendingDocumentReview = { path: params.path, line: params.line || 1, cwd: docOpts.cwd, sessionId: docOpts.sessionId, fromHash: true, machine: docOpts.machine };",
    "    }",
    "    return;",
    "  }",
  ].join('\n');
  assert.ok(indexSource.includes(expected), 'doc routing branch text changed — only the cross-box machine field may differ from the original');
});

test('CR.openDocumentReview / CR.openDocumentReference / renderDocReview still exist and are unchanged in shape', () => {
  assert.match(reviewsSource, /CR\.openDocumentReview = async function\(filePath, line, opts\) \{/);
  assert.match(reviewsSource, /crState\.reviewType = 'doc';/);
  assert.match(reviewsSource, /routeParams\.set\('type', 'doc'\);/);
  assert.match(reviewsSource, /CR\.openDocumentReference = async function\(rawReference, opts\) \{/);
  assert.match(reviewsSource, /function renderDocReview\(\) \{/);
});

test('renderLoading and renderFooter still produce the pre-existing doc branch output for reviewType=doc', () => {
  assert.match(reviewsSource, /crState\.reviewType === 'doc' \? 'Loading document\.\.\.'/);
  // renderFooter's doc-vs-code summary branch is untouched (src gets its own early return above it).
  assert.match(reviewsSource, /const summary = crState\.reviewType === 'doc'/);
});

// ---------------------------------------------------------------------------
// No new heavyweight editor dependency (design anti-goal)
// ---------------------------------------------------------------------------

test('no monaco/codemirror/prism/shiki dependency was introduced', () => {
  const pkg = fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8');
  for (const banned of ['monaco', 'codemirror', 'prismjs', 'shiki']) {
    assert.ok(!pkg.toLowerCase().includes(banned), `${banned} must not appear in package.json`);
  }
  for (const banned of ['monaco-editor', 'codemirror', 'prismjs', 'shiki']) {
    assert.ok(!indexSource.toLowerCase().includes(banned), `${banned} must not be referenced in index.html`);
  }
});

// --- REVIEW ADDITION: the real cost is hljs, not string building -------------------
// The implementation measured escaping+joining a 10k-line file (~2ms) and called
// the objective satisfied, but hljs.highlightElement — the expensive, regex-based, synchronous
// step — ran unconditionally on files up to the server's 2 MiB limit. These pin the cap.

test('highlighting is skipped above the line cap, and the reason is reported', () => {
  const lines = Array.from({ length: 5001 }, (_, i) => ({ num: i + 1, text: 'const a = 1;' }));
  const d = SourceView.highlightDecision({ lines });
  assert.equal(d.highlight, false);
  assert.equal(d.reason, 'lines');
  assert.equal(d.limitLines, 5000);
});

test('highlighting is skipped above the byte cap even when line count is small', () => {
  // 200 lines x 2KB = ~400KB: well under the line cap, well over the byte cap.
  const lines = Array.from({ length: 200 }, (_, i) => ({ num: i + 1, text: 'x'.repeat(2048) }));
  const d = SourceView.highlightDecision({ lines });
  assert.equal(d.highlight, false);
  assert.equal(d.reason, 'bytes');
  assert.equal(d.limitBytes, 256 * 1024);
});

test('an ordinary file is still highlighted', () => {
  const lines = Array.from({ length: 400 }, (_, i) => ({ num: i + 1, text: 'const a = 1;' }));
  const d = SourceView.highlightDecision({ lines });
  assert.equal(d.highlight, true);
  assert.equal(d.reason, '');
});

test('the cap degrades gracefully on empty/absent input', () => {
  assert.equal(SourceView.highlightDecision({ lines: [] }).highlight, true);
  assert.equal(SourceView.highlightDecision({}).highlight, true);
  assert.equal(SourceView.highlightDecision(null).highlight, true);
});

// --- REVIEW ADDITION: XSS. This viewer renders ARBITRARY file content into innerHTML ----
// A source file containing <script> or an onerror attribute must never execute. These are
// the highest-consequence assertions in this change: the viewer's whole job is displaying
// untrusted bytes an agent wrote to disk.

test('SECURITY: renderSourceOkHtml escapes file content, line numbers, and language', () => {
  const fn = reviewsSource.slice(reviewsSource.indexOf('function renderSourceOkHtml'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  assert.match(body, /escHtml\(rawText\)/, 'file content must be escaped before innerHTML');
  assert.match(body, /escHtml\(numbers\)/, 'gutter must be escaped');
  assert.match(body, /escAttr\(lang\)/, 'language class must be attribute-escaped');
  // Every interpolation must either escape inline or be one of these two, which are
  // provably safe: langClass is built from escAttr(lang); targetLine is clampLine()-numeric.
  const SAFE_LOCALS = new Set(['langClass', 'targetLine']);
  const bare = [...body.matchAll(/\$\{([^}]+)\}/g)].map(m => m[1].trim());
  const unescaped = bare.filter(e => !/escHtml|escAttr/.test(e) && !SAFE_LOCALS.has(e));
  assert.deepEqual(unescaped, [],
    'unescaped interpolation in the source pane: ' + unescaped.join(', '));
});

test('SECURITY: clampLine always yields a number, so data-target-line cannot break out', () => {
  assert.strictEqual(SourceView.clampLine('1" onload=alert(1) x="', 100), 1);
  assert.strictEqual(typeof SourceView.clampLine('7', 100), 'number');
  assert.strictEqual(SourceView.clampLine(-5, 100), 1);
  assert.strictEqual(SourceView.clampLine(9999, 100), 100);
  assert.strictEqual(SourceView.clampLine(undefined, 100), 1);
});

test('SECURITY: the not-found state escapes every server-supplied string', () => {
  const fn = reviewsSource.slice(reviewsSource.indexOf('function renderSourceNotFoundHtml'));
  const body = fn.slice(0, fn.indexOf('\n}'));
  // Each server-controlled field must reach HTML only through escHtml.
  for (const field of [
    /escHtml\(view\.path/, /escHtml\(r\)/, /escHtml\(d\.step/,
    /escHtml\(d\.target/, /escHtml\(d\.code/, /escHtml\(m\.relPath/,
  ]) assert.match(body, field, 'unescaped server-supplied field: ' + field);
  // The near-match button passes an ARRAY INDEX, never a path, into the onclick handler —
  // an interpolated path would be an injection sink in an attribute context.
  assert.match(body, /nearMatches\.map\(\(m, i\)/);
  assert.match(body, /CR\.openNearMatchSource\(\$\{i\}\)/,
    'the click handler must take a numeric index, not an interpolated path');
});
