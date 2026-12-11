'use strict';
const { readIndexHtmlSource } = require('./helpers/frontend-source');
const { readMobileAppSource } = require('./helpers/frontend-source');

// file-context-menu.js — pure decision core for routing a clicked file reference.
//
// Contract pinned here:
//   * classifyFile maps an extension → 'html' | 'doc' | 'source' | 'image' | 'other'
//   * primaryActionForFile = the smart left-click action for that type
//   * targetsForFile = the right-click menu (primary first, copy/reveal always trail)
// In node (no document), the module exposes only the pure core — asserted below.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const FCM = require('../public/js/file-context-menu');
const { classifyFile, primaryActionForFile, targetsForFile, extOf } = FCM;
const { stripComments } = require('../../../tools/lib/lint-mask');

// ============================================================================
// The file-link panel must open NON-modally. A modal dialog
// makes the whole workbench inert until the user finds Retry/Close/Escape, which
// is the bug this change removes. Comment-masked so only real code counts.
// ============================================================================

test('file-resolution-client.js opens the panel non-modally (no showModal)', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '..', 'public', 'js', 'file-resolution-client.js'), 'utf8');
  assert.doesNotMatch(stripComments(source), /showModal\(/,
    'the file-link panel must open with dialog.show(); showModal() makes the page inert');
});

test('node import exposes the pure core only (no DOM helpers)', () => {
  assert.equal(typeof classifyFile, 'function');
  assert.equal(typeof primaryActionForFile, 'function');
  assert.equal(typeof targetsForFile, 'function');
  assert.equal(FCM.openMenu, undefined, 'DOM menu is not exported under node');
});

test('extOf tolerates a trailing :line suffix and case', () => {
  assert.equal(extOf('src/App.TSX'), 'tsx');
  assert.equal(extOf('docs/readme.md:42'), 'md');
  assert.equal(extOf('Makefile'), '');
});

test('classifyFile maps extensions to types', () => {
  assert.equal(classifyFile('report.html'), 'html');
  assert.equal(classifyFile('a/b/page.htm'), 'html');
  assert.equal(classifyFile('docs/architecture.md'), 'doc');
  assert.equal(classifyFile('notes.txt'), 'doc');
  assert.equal(classifyFile('server.js'), 'source');
  assert.equal(classifyFile('lib/util.py'), 'source');
  assert.equal(classifyFile('styles.css'), 'source');
  assert.equal(classifyFile('logo.png'), 'image');
  assert.equal(classifyFile('data.bin'), 'other');
  assert.equal(classifyFile(''), 'other');
});

test('primaryActionForFile picks the right default per type', () => {
  // html is a doc type now — primary action opens the doc reviewer's
  // sandboxed Docs pane, not a bare new tab (that survives as a secondary menu item).
  assert.equal(primaryActionForFile('x.html'), 'open-doc');
  assert.equal(primaryActionForFile('x.md'), 'open-doc');
  assert.equal(primaryActionForFile('x.ts'), 'open-source'); // Source opens the FILE, not a diff
  assert.equal(primaryActionForFile('x.png'), 'copy');
});

test('targetsForFile: first item is the primary and matches the left-click action', () => {
  for (const p of ['a.html', 'a.md', 'a.ts']) {
    const items = targetsForFile(p);
    const primary = items.find(i => i.primary);
    assert.ok(primary, `${p} has a primary target`);
    assert.equal(primary.id, primaryActionForFile(p), `${p} primary matches left-click`);
    assert.equal(items[0].id, primary.id, 'primary is first');
  }
});

test('copy-position target includes column when supplied', () => {
  const item = targetsForFile('server.js', { line: 12, col: 4 }).find((entry) => entry.id === 'copy-line');
  assert.equal(item.label, 'Copy path:12:4');
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'js', 'file-context-menu.js'), 'utf8');
  const start = src.indexOf("'copy-line'(path, ctx)");
  assert.match(src.slice(start, start + 300), /ctx && ctx\.col/);
});

test('targetsForFile always offers copy + reveal, separated', () => {
  const ids = targetsForFile('server.js').map(i => i.id);
  assert.ok(ids.includes('copy'));
  assert.ok(ids.includes('reveal'));
  assert.ok(ids.includes('sep'), 'a separator divides primary from common actions');
});

test('buildHtmlPreviewUrl uses the scoped preview route and carries session context', () => {
  const url = FCM.buildHtmlPreviewUrl('/Users/example-me/ws/proj', 'docs/report.html', 'session-1');
  assert.equal(url, '/api/reviews/file-preview?project=' + encodeURIComponent('/Users/example-me/ws/proj') + '&path=' + encodeURIComponent('docs/report.html') + '&sessionId=session-1');
  assert.ok(!/token=/i.test(url));
});

test('buildRawTextUrl uses the text endpoint and carries session context', () => {
  const url = FCM.buildRawTextUrl('/Users/example-me/ws/proj', 'docs/report.md', 'session-1');
  assert.equal(url, '/api/reviews/file-raw?project=' + encodeURIComponent('/Users/example-me/ws/proj') + '&path=' + encodeURIComponent('docs/report.md') + '&sessionId=session-1');
});

test('buildFileResolveUrl uses the canonical resolver contract', () => {
  const url = FCM.buildFileResolveUrl('/repo', 'src/app.js:12:4', 'session-1');
  assert.equal(url, '/api/reviews/file-resolve?project=%2Frepo&path=src%2Fapp.js%3A12%3A4&sessionId=session-1');
});

test('classifyResolveResponse preserves typed recovery outcomes', () => {
  assert.deepEqual(
    FCM.classifyResolveResponse(409, { error: 'ambiguous', candidates: [{ path: '/a/report.html' }] }),
    { kind: 'ambiguous', message: 'ambiguous', candidates: [{ path: '/a/report.html' }] }
  );
  assert.deepEqual(
    FCM.classifyResolveResponse(503, { error: 'inventory timed out', retryable: true }),
    { kind: 'incomplete', message: 'inventory timed out', retryable: true }
  );
  assert.equal(FCM.classifyResolveResponse(403, { error: 'outside allowed roots' }).kind, 'denied');
  assert.equal(FCM.classifyResolveResponse(404, { error: 'missing' }).kind, 'not-found');
});

test('classifyResolveResponse keeps the backend reason when error is absent', () => {
  assert.deepEqual(
    FCM.classifyResolveResponse(503, { reason: 'worktree inventory timed out', retryable: true }),
    { kind: 'incomplete', message: 'worktree inventory timed out', retryable: true }
  );
});

test('buildServeHtmlUrl encodes params and never embeds the auth token', () => {
  const url = FCM.buildServeHtmlUrl('/Users/example-me/ws/proj', 'reports/a b.html');
  assert.ok(url.startsWith('/api/reviews/serve-html?'), 'targets the serve-html endpoint');
  assert.ok(!/token=/i.test(url), 'auth token is NOT placed in the URL (cookie auth handles it)');
  assert.ok(url.includes('project=' + encodeURIComponent('/Users/example-me/ws/proj')), 'project encoded');
  assert.ok(url.includes('path=' + encodeURIComponent('reports/a b.html')), 'path encoded');
});

test('a doc can also be opened raw in a new tab', () => {
  const ids = targetsForFile('readme.md').map(i => i.id);
  assert.deepEqual(ids.filter(i => i === 'open-doc' || i === 'open-raw'), ['open-doc', 'open-raw']);
});

// html is a doc type (classifyFile still returns 'html' for menu labeling),
// but its primary action is now the doc reviewer; "Open in new tab" survives as a
// non-primary item rather than disappearing.
test('an html file offers the doc reviewer as primary and "Open in new tab" as secondary', () => {
  const items = targetsForFile('report.html');
  const primary = items.find((i) => i.primary);
  assert.equal(primary.id, 'open-doc');
  const secondary = items.find((i) => i.id === 'open-html');
  assert.ok(secondary, 'open-html is still offered');
  assert.ok(!secondary.primary, 'open-html is no longer primary');
  assert.ok(items.indexOf(primary) < items.indexOf(secondary), 'reviewer listed before new-tab');
});

test('non-openable types (image/other) still get copy + reveal', () => {
  const ids = targetsForFile('logo.png').map(i => i.id);
  assert.ok(ids.includes('copy') && ids.includes('reveal'));
  assert.ok(!ids.some(i => i.startsWith('open-')), 'no open action for an image reference');
});

// .rst/.adoc classify as 'source' (they used to be 'doc', but the server's document
// reviewer never supported them — clicking one was a guaranteed 400. DOC_EXTS must equal the
// server's SUPPORTED_EXTENSIONS set exactly, or this drifts silently again.
test('rst/adoc classify as source, not doc', () => {
  assert.equal(classifyFile('spec.rst'), 'source');
  assert.equal(classifyFile('notes.adoc'), 'source');
  assert.equal(primaryActionForFile('spec.rst'), 'open-source');
  assert.equal(primaryActionForFile('notes.adoc'), 'open-source');
});

test('DOC_EXTS matches lib/document-review.js SUPPORTED_EXTENSIONS exactly (minus dots)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '../lib/document-review.js'), 'utf8');
  const m = src.match(/SUPPORTED_EXTENSIONS\s*=\s*new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, 'lib/document-review.js still defines SUPPORTED_EXTENSIONS as a Set literal');
  const serverExts = m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.replace(/^['"]/, '').replace(/['"]$/, '').replace(/^\./, ''));
  assert.deepEqual([...FCM.DOC_EXTS].sort(), serverExts.sort());
});

// Doc-contract freeze gate. md/markdown/mdown/txt must stay classified as 'doc',
// route to 'open-doc', and produce a hash carrying type=doc with the line preserved. This
// must pass now AND after routing is generalized — if a later change makes this fail, that
// change broke the doc contract, not this test.
test('doc-contract freeze — classifyFile -> primaryActionForFile -> hashForReference', () => {
  const CTMDocLinks = require('../public/js/document-review-links');
  for (const ext of ['md', 'markdown', 'mdown', 'txt']) {
    const file = `readme.${ext}`;
    assert.equal(classifyFile(file), 'doc', `${file} classifies as doc`);
    assert.equal(primaryActionForFile(file), 'open-doc', `${file} primary action is open-doc`);
    const hash = CTMDocLinks.hashForReference(`${file}:7`);
    const params = new URLSearchParams(hash.replace(/^#review&/, ''));
    assert.equal(params.get('type'), 'doc', `${file} hash carries type=doc`);
    assert.equal(params.get('line'), '7', `${file} hash preserves the line`);
  }
});

// ============================================================================
// DESTINATION-TRUTH GATE
//
// The invariant: for EVERY extension the linkifier will underline, the advertised
// destination, the click destination, and the server's willingness to serve it must
// agree. Both of the defects this check fixes would have failed this gate the day
// they were written:
//   * hashForReference() hardcoded type=doc for all 43 extensions, so a source path's
//     href pointed at the doc reviewer, which 400s for non-.md.
//   * rst/adoc classified as 'doc' client-side while the server accepted neither.
// The extension list is DERIVED from the shipped regex, never copy-pasted, so adding
// an extension without a working destination fails here automatically.
// ============================================================================

const G1_DOC_REVIEW_SRC = fs.readFileSync(
  path.resolve(__dirname, '..', 'lib', 'document-review.js'), 'utf8');
const G1_LINKS_SRC = fs.readFileSync(
  path.resolve(__dirname, '..', 'public', 'js', 'document-review-links.js'), 'utf8');

function g1ServerDocExtensions() {
  const m = G1_LINKS_SRC && G1_DOC_REVIEW_SRC.match(/SUPPORTED_EXTENSIONS\s*=\s*new Set\(\[([^\]]+)\]\)/);
  assert.ok(m, 'could not read SUPPORTED_EXTENSIONS from lib/document-review.js');
  return new Set(m[1].split(',').map(s => s.trim().replace(/^['"]\.?|['"]$/g, '')).filter(Boolean));
}

// Expand FILE_EXT_GROUP (the shipped matcher) into concrete extensions.
function g1LinkifiedExtensions() {
  const m = G1_LINKS_SRC.match(/const FILE_EXT_GROUP = '([^']+)'/);
  assert.ok(m, 'could not read FILE_EXT_GROUP from document-review-links.js');
  const out = new Set();
  for (const alt of m[1].split('|')) {
    if (alt === 'ya?ml') { out.add('yml'); out.add('yaml'); continue; }
    const opt = alt.match(/^(.*)\?$/);
    if (opt) { out.add(opt[1].slice(0, -1)); out.add(opt[1]); continue; }
    out.add(alt);
  }
  return [...out];
}

test('every linkified extension has a destination that can actually serve it', () => {
  const serverDocExts = g1ServerDocExtensions();
  const exts = g1LinkifiedExtensions();
  assert.ok(exts.length >= 40, `expected the full matcher, got ${exts.length}`);

  const ROUTER_ACTIONS = new Set(['open-source', 'open-diff', 'open-doc', 'open-html', 'copy', 'copy-line', 'reveal']);
  const problems = [];

  for (const ext of exts) {
    const p = 'dir/file.' + ext;
    const kind = FCM.classifyFile(p);
    const action = FCM.primaryActionForFile(p);

    if (!ROUTER_ACTIONS.has(action)) {
      problems.push(`${ext}: primary action '${action}' has no Router handler`);
    }
    // A 'doc' destination is only honest if the SERVER accepts the extension.
    if (kind === 'doc' && !serverDocExts.has(ext)) {
      problems.push(`${ext}: classified doc but lib/document-review.js would 400 it`);
    }
    if (kind === 'source' && action === 'open-doc') {
      problems.push(`${ext}: source routed to the document reviewer`);
    }
  }
  assert.deepEqual(problems, [], 'destination-truth violations:\n  ' + problems.join('\n  '));
});

test('every action primaryActionForFile can return is a real Router handler', () => {
  // Guards the exact regression that made the original ordering unsafe: flipping
  // primaryActionForFile to an action the Router does not implement makes route() a
  // silent no-op — a click that does nothing at all.
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'js', 'file-context-menu.js'), 'utf8');
  const routerBlock = src.slice(src.indexOf('const Router = {'), src.indexOf('// Smart left-click'));
  const returned = [...src.matchAll(/return '(open-[a-z-]+|copy)'/g)].map(m => m[1]);
  assert.ok(returned.length >= 3, 'expected primaryActionForFile to return several actions');
  for (const action of new Set(returned)) {
    assert.ok(
      routerBlock.includes(`'${action}'(`) || routerBlock.includes(`${action}(path`),
      `primaryActionForFile can return '${action}' but Router has no such handler — route() would silently do nothing`);
  }
});

test('the href a source anchor advertises is a src destination, not the doc reviewer', () => {
  // hashForReference consults window.FCM; emulate the browser wiring.
  const priorWindow = global.window;
  global.window = { FileContextMenu: FCM };
  try {
    const CTMDocLinks = require('../public/js/document-review-links.js');
    const srcHash = CTMDocLinks.hashForReference('src/app.js:42', { cwd: '/repo' });
    assert.match(srcHash, /type=src/, 'a source path must not advertise type=doc');
    assert.match(srcHash, /path=src%2Fapp\.js/);
    assert.match(srcHash, /line=42/);

    const docHash = CTMDocLinks.hashForReference('notes.md:3', { cwd: '/repo' });
    assert.match(docHash, /type=doc/, 'markdown routing must be unchanged');
    assert.match(docHash, /line=3/);
  } finally {
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
  }
});

test('with the viewer flag OFF, source reverts to the diff AND the href follows', () => {
  // The rollback path must not silently restore the original defect — an anchor that
  // advertises the document reviewer (which 400s for source) while the click goes to
  // the diff. The destination-truth invariant holds in BOTH flag states.
  const priorWindow = global.window;
  global.window = { FileContextMenu: FCM, CTM_SOURCE_FILE_VIEWER: '0' };
  try {
    delete require.cache[require.resolve('../public/js/document-review-links.js')];
    const CTMDocLinks = require('../public/js/document-review-links.js');
    assert.equal(FCM.sourceViewerEnabled(), false, 'flag reads as off');
    assert.equal(primaryActionForFile('src/app.js'), 'open-diff', 'source reverts to the diff');

    const hash = CTMDocLinks.hashForReference('src/app.js:42', { cwd: '/repo', sessionId: 'S1' });
    assert.doesNotMatch(hash, /type=doc/, 'must NOT advertise the doc reviewer for a source file');
    assert.match(hash, /project=%2Frepo/, 'points at the diff for this project');
    assert.match(hash, /file=src%2Fapp\.js/, 'and names the file it will focus');

    // Markdown is unaffected by the flag in either direction.
    assert.match(CTMDocLinks.hashForReference('a.md:3', { cwd: '/repo' }), /type=doc/);
  } finally {
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
    delete require.cache[require.resolve('../public/js/document-review-links.js')];
  }
});


// ============================================================================
// EDITOR SCHEME ALLOWLIST + file:// PROHIBITION
//
// These links launch an external application from a string an AGENT printed into the
// terminal. xterm's own docs warn that enabling non-HTTP protocols "without proper
// protection in activate function may cause security issues" — the sanitizing is ours.
// ============================================================================

test('Reveal sends the owning session with the canonical resolved identity', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'js', 'file-context-menu.js'), 'utf8');
  const start = src.indexOf('async reveal(path, ctx)');
  const block = src.slice(start, start + 1000);
  assert.match(block, /sessionId:\s*ctx\.sessionId/);
  assert.match(block, /project:\s*ctx\.cwd/);
  assert.match(block, /path:\s*resolved\.path/);
});

test('buildEditorUrl URI-encodes filename punctuation without changing identity', () => {
  assert.equal(
    FCM.buildEditorUrl('vscode', '/repo/docs/a#b %25.js', 2, 3),
    'vscode://file/repo/docs/a%23b%20%2525.js:2:3'
  );
});

test('buildEditorUrl emits the documented vscode://file/<abs>:<line>:<col> form', () => {
  assert.equal(
    FCM.buildEditorUrl('vscode', '/repo/src/app.js', 42, 10),
    'vscode://file/repo/src/app.js:42:10');
  assert.equal(FCM.buildEditorUrl('zed', '/a/b.js'), 'zed://file/a/b.js:1:1');
  assert.equal(FCM.buildEditorUrl('cursor', '/a/b.js', 0, 0), 'cursor://file/a/b.js:1:1');
});

test('buildEditorUrl refuses every scheme outside the allowlist', () => {
  for (const bad of ['file', 'javascript', 'data', 'http', 'https', 'ftp', 'vbscript', '', 'sh']) {
    assert.equal(FCM.buildEditorUrl(bad, '/a/b.js', 1, 1), '', `scheme '${bad}' must be refused`);
  }
  assert.deepEqual([...FCM.EDITOR_SCHEMES].sort(),
    ['cursor', 'idea', 'vscode', 'vscode-insiders', 'zed']);
});

test('buildEditorUrl refuses a relative path rather than guessing a root', () => {
  assert.equal(FCM.buildEditorUrl('vscode', 'src/app.js', 1, 1), '');
  assert.equal(FCM.buildEditorUrl('vscode', '../etc/passwd', 1, 1), '');
  assert.equal(FCM.buildEditorUrl('vscode', '', 1, 1), '');
});

test('buildEditorUrl refuses control characters in the path', () => {
  const nl = String.fromCharCode(10);
  const esc = String.fromCharCode(27);
  const nul = String.fromCharCode(0);
  assert.equal(FCM.buildEditorUrl('vscode', '/a/b' + nl + 'c.js', 1, 1), '');
  assert.equal(FCM.buildEditorUrl('vscode', '/a/b' + esc + 'c.js', 1, 1), '');
  assert.equal(FCM.buildEditorUrl('vscode', '/a/b' + nul + 'c.js', 1, 1), '');
});

test('the editor item is opt-in — absent unless an editor is configured', () => {
  assert.equal(FCM.configuredEditor(), '', 'unset by default under node');
  const without = targetsForFile('src/app.js', { editor: '' }).map(i => i.id);
  assert.ok(!without.includes('open-editor'), 'no editor item when unconfigured');
  const withEd = targetsForFile('src/app.js', { editor: 'vscode' }).map(i => i.id);
  assert.ok(withEd.includes('open-editor'), 'editor item appears once configured');
  // Never the primary: a failed scheme launch is undetectable, so it must never be the
  // only route to the file.
  const primary = targetsForFile('src/app.js', { editor: 'vscode' }).find(i => i.primary);
  assert.equal(primary.id, 'open-source');
});

test('no code path in public/js constructs a file:// URL', () => {
  const dir = path.resolve(__dirname, '..', 'public', 'js');
  const offenders = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.js')) continue;
    const src = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const line of src.split('\n')) {
      const code = line.replace(/\/\/.*$/, '');
      if (/['"`]file:\/\//.test(code)) offenders.push(name + ': ' + line.trim().slice(0, 90));
    }
  }
  assert.deepEqual(offenders, [],
    'file:// is silently blocked by the browser from an http origin — never emit it');
});


// ============================================================================
// Mobile parity and deep-link round-trip
// ============================================================================

test('mobile loads file-context-menu.js BEFORE document-review-links.js', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  const resolution = html.indexOf('/js/file-resolution-client.js');
  const fcm = html.indexOf('/js/file-context-menu.js');
  const reference = html.indexOf('/js/file-reference.js');
  const terminal = html.indexOf('/js/terminal-reference-adapter.js');
  const links = html.indexOf('/js/document-review-links.js');
  const mobileRouter = html.indexOf('/js/mobile-file-link-router.js');
  const mobileApp = html.indexOf('/m/app.js');
  assert.ok(resolution > -1 && resolution < fcm, 'resolution client loads before file-context-menu.js');
  assert.ok(reference > -1 && reference < links, 'reference parser loads before the linkifier');
  assert.ok(terminal > -1 && terminal < links, 'terminal adapter loads before the linkifier');
  assert.ok(mobileRouter > -1 && mobileRouter < mobileApp, 'mobile capture adapter loads before app.js');
  assert.ok(fcm > -1, 'mobile must load file-context-menu.js — without it window.FileContextMenu '
    + 'is undefined and every source path falls through to the doc reviewer, which 400s');
  assert.ok(links > -1, 'mobile still loads the linkifier');
  assert.ok(fcm < links, 'file-context-menu.js must load first so FCM exists when the linkifier runs');
});

test('the mobile rebind routes by TYPE, not unconditionally to the doc viewer', () => {
  const app = readMobileAppSource();
  assert.match(app, /CTMMobileFileLinks\?\.bind/, 'mobile rendering binds the shared capture adapter');
  const block = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'js', 'mobile-file-link-router.js'), 'utf8');
  assert.match(block, /fileContextMenu\.classifyFile\(rawPath\) !== 'doc'/,
    'non-doc paths must take the shared router');
  assert.match(block, /CTMDocLinks\.openReference/, 'and reach it via openReference');
  assert.match(block, /openMobileDocumentReference/, 'docs still use the mobile doc viewer');
});

test('mobile document API carries session identity into the shared resolver', () => {
  const app = readMobileAppSource();
  const start = app.indexOf('async function openMobileDocumentReview');
  const block = app.slice(start, start + 1800);
  assert.match(block, /apiParams\.set\('sessionId', state\.docViewer\.sessionId\)/);
});

test('mobile rebind preserves native gestures and typed column/fragment identity', () => {
  const block = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'js', 'mobile-file-link-router.js'), 'utf8');
  assert.match(block, /event\.button !== 0|event\.ctrlKey/, 'modified or non-primary clicks remain native');
  assert.match(block, /anchor\.target === '_blank'/, 'new-tab HTML links remain native');
  assert.match(block, /ctmDocCol/, 'column survives the mobile capture adapter');
  assert.match(block, /ctmDocFragment/, 'fragment survives the mobile capture adapter');
  assert.match(block, /rawReference/, 'the typed reference is passed through without path-only reconstruction');
});


test('the diff hash handler forwards params.file instead of hardcoding empty', () => {
  const html = readIndexHtmlSource();
  const m = /CR\.openReviewForProject\(params\.project,[^)]*\)/.exec(html);
  assert.ok(m, 'the #review&project= handler still calls openReviewForProject');
  assert.match(m[0], /params\.file/,
    'the file argument must be forwarded, or reload/back-forward/shared-URL loses the focus');
  assert.doesNotMatch(m[0], /,\s*''\s*,\s*params\.base/,
    'the file argument must no longer be a hardcoded empty string');
});

// ============================================================================
// The reveal label names the SERVING machine's file manager,
// never the browser's. A Mac browser viewing a Windows box must read "Explorer".
//
// The module reads its two OS sources as classic-script globals under a typeof
// guard (the page's own binding idiom): `_nsMachineState.machines[].os` for a named
// machine, `_currentInstanceManifest.executionHost.os` for the local server.
// ============================================================================

function withGlobals(values, fn) {
  const prior = new Map();
  for (const [key, value] of Object.entries(values)) {
    prior.set(key, Object.prototype.hasOwnProperty.call(globalThis, key) ? globalThis[key] : undefined);
    globalThis[key] = value;
  }
  try { return fn(); } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
}

test('the local server OS decides the reveal label (win32 / linux / darwin)', () => {
  const cases = [
    ['win32', 'Reveal in Explorer'],
    ['linux', 'Show in folder'],
    ['darwin', 'Reveal in Finder'],
  ];
  for (const [os, label] of cases) {
    withGlobals({ _currentInstanceManifest: { executionHost: { os } } }, () => {
      const item = targetsForFile('server.js').find((entry) => entry.id === 'reveal');
      assert.ok(item, 'the menu offers reveal for a local target');
      assert.equal(item.label, label, `a ${os} server reads "${label}"`);
      assert.equal(FCM.revealLabelForMachine(''), label, `revealLabelForMachine('') for ${os}`);
    });
  }
});

test('a named machine uses its own /api/machines os row', () => {
  withGlobals({
    _currentInstanceManifest: { executionHost: { os: 'darwin' } }, // the browser's own box is irrelevant
    _nsMachineState: { machines: [{ instanceId: 'box-win', os: 'win32' }, { instanceId: 'box-lin', os: 'linux' }] },
  }, () => {
    assert.equal(FCM.revealLabelForMachine('box-win'), 'Reveal in Explorer');
    assert.equal(FCM.revealLabelForMachine('box-lin'), 'Show in folder');
    // A machine this page has not heard of falls back to the path-flavor fold (Finder).
    assert.equal(FCM.revealLabelForMachine('box-unknown'), 'Reveal in Finder');
  });
});

test('with no OS signal at all the label keeps the historical Finder wording', () => {
  withGlobals({ _currentInstanceManifest: undefined, _nsMachineState: undefined }, () => {
    assert.equal(FCM.revealLabelForMachine(''), 'Reveal in Finder');
    assert.equal(FCM.revealLabelForMachine('box-unknown'), 'Reveal in Finder');
  });
});

test('a box-owned target omits reveal entirely (the label never lies)', () => {
  const ids = targetsForFile('server.js', { machine: 'box-win' }).map((entry) => entry.id);
  assert.ok(!ids.includes('reveal'), 'reveal is meaningless for a remote machine and is omitted');
});
