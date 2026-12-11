'use strict';

// The owner-prompt-surface lint.
//
// The lint PASSES on the tree, and FAILS on a planted violation. The planted file is written
// to a temp root (never in-tree) and the lint is driven through its own `run()` entry point — the same
// code `main()` calls — so the status asserted here is the status the commit gate sees.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lint = require('../bin/owner-prompt-surface-lint');

const CONFIG_PATH = path.join(__dirname, '..', 'lint', 'owner-prompt-surface.config.json');

function runLint(args) {
  let stdout = '';
  let stderr = '';
  const status = lint.run(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
  return { status, stdout, stderr };
}

test('the acorn walk finds both comparisons, in either operand order, and their negations', () => {
  const code = [
    'function pick(rows) {',
    '  for (const row of rows) {',
    "    if (row.role === 'user') return row;",
    "    if ('user' === row.role) return row;",
    "    if (row.kind === 'user_prompt') return row;",
    "    if (row.kind !== 'user_prompt') continue;",
    "    if (row.role !== 'user') continue;",
    '  }',
    '}',
  ].join('\n');
  const sites = lint.findSitesInSource(code, 'lib/planted.js');
  assert.equal(sites.length, 5);
  assert.deepEqual([...new Set(sites.map((site) => site.scope))], ['pick']);
  assert.deepEqual(sites.map((site) => site.detail), [
    ".role === 'user'", ".role === 'user'", ".kind === 'user_prompt'", ".kind !== 'user_prompt'", ".role !== 'user'",
  ]);
});

test('the walk ignores comparisons that are not a prompt pick', () => {
  assert.deepEqual(lint.findSitesInSource([
    "function f(m) { return m.role === 'assistant'; }",
    'function g(m) { return m.role === role; }',
    "function h(m) { return m['role'] === 'user'; }",
    "const s = \"role === 'user'\";",
  ].join('\n'), 'lib/x.js'), []);
});

test('the walk names the nearest enclosing named function, so an allow-list row is scope-stable', () => {
  const sites = lint.findSitesInSource([
    'function outer(list) {',
    "  return list.filter(function named(item) { return item.role === 'user'; });",
    '}',
    "const top = (row) => row.role === 'user';",
    "if (globalRow.kind === 'user_prompt') { /* top-level */ }",
  ].join('\n'), 'lib/y.js');
  assert.deepEqual(sites.map((site) => site.scope), ['outer.named', 'top', '(top-level)']);
});

test('the real tree passes (every site carries a reasoned allow-list row)', () => {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const sites = lint.collectSites({ root: path.join(__dirname, '..'), config });
  assert.ok(sites.length > 0, 'the walk really sees the tree');
  assert.deepEqual(lint.checkSites(sites, config), []);
  for (const row of config.allow) {
    assert.ok(row.reason && row.reason.length > 10, `${row.file}:${row.scope} needs a reason`);
  }
  const result = runLint([]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\[owner-prompt-surface-lint\] ok \(\d+ site\(s\), all allow-listed\)/);
});

test('the surfaces the change added are covered by the walk (index.html/stream-view.js are not prompt pickers any more)', () => {
  // A guard against the config drifting into a blanket: the sites this WP moved onto the predicate
  // must not reappear as raw role/kind comparisons in the files it touched.
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const sites = lint.collectSites({ root: path.join(__dirname, '..'), config });
  const scopes = new Set(sites.map((site) => `${site.file}::${site.scope}`));
  for (const gone of ['lib/conversation-turn-index.js::selectOutline', 'lib/recent-catalog-query.js::pickDisplayTitle']) {
    assert.equal(scopes.has(gone), false, `${gone} should ask the shared predicate instead`);
  }
  for (const kept of ['lib/session-timeline-summary.js::summarizeMessagesForTimeline']) {
    assert.equal(scopes.has(kept), true, `${kept} keeps its outer role guard next to isOwnerPrompt`);
  }
});

test('a planted violation fails the lint and is named in the output', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-prompt-lint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'lib/planted-surface.js'), [
    "'use strict';",
    '// A brand-new "your prompt" surface that forgot the origin predicate.',
    'function renderLastPrompt(rows) {',
    '  const last = rows[rows.length - 1];',
    "  return last && last.role === 'user' ? last.text : '';",
    '}',
    'module.exports = { renderLastPrompt };',
    '',
  ].join('\n'));

  const failing = runLint(['--root', dir, '--config', CONFIG_PATH]);
  assert.equal(failing.status, 1, 'a planted violation must fail the lint');
  assert.match(failing.stderr, /lib\/planted-surface\.js:5 \.role === 'user' in renderLastPrompt/);
  assert.match(failing.stderr, /isOwnerPrompt|owner-prompt-surface\.config\.json/);

  // …and a reasoned allow row for exactly that file+scope turns it green again (no blanket ignore).
  const allowConfig = path.join(dir, 'allow.config.json');
  fs.writeFileSync(allowConfig, JSON.stringify({
    version: 1,
    roots: ['lib', 'public/js'],
    exclude: [],
    allow: [{ file: 'lib/planted-surface.js', scope: 'renderLastPrompt', reason: 'test fixture: this row is what the lint demands' }],
  }, null, 2));
  const allowed = runLint(['--root', dir, '--config', allowConfig]);
  assert.equal(allowed.status, 0, allowed.stderr);

  // A DIFFERENT scope in the same file is still a violation: the allow-list is per function.
  fs.writeFileSync(path.join(dir, 'lib/planted-surface.js'), [
    "'use strict';",
    'function renderLastPrompt(rows) {',
    '  const last = rows[rows.length - 1];',
    "  return last && last.role === 'user' ? last.text : '';",
    '}',
    'function otherSurface(rows) {',
    "  return rows.filter((row) => row.kind === 'user_prompt');",
    '}',
    'module.exports = { renderLastPrompt, otherSurface };',
    '',
  ].join('\n'));
  const stillFailing = runLint(['--root', dir, '--config', allowConfig]);
  assert.equal(stillFailing.status, 1);
  assert.match(stillFailing.stderr, /lib\/planted-surface\.js:7 \.kind === 'user_prompt' in otherSurface/);
});

// A4 (tools/lib/a4-virtual.js, docs/contributing/split-files.md): the export splits some files with the
// codemod (tools/split-section.js), so a site can live in `<entry>/part-NN.js`, wrapped in the
// generated `a4Section` function. A row is keyed by (file, function), neither of which names either
// of those, so the walk resolves the entry's link-virtual text instead: the site keeps its entry path
// and its plain function name, and the section contributes no second site of its own. Both files below
// are in the codemod's generated shape; they are written to a temp root, never in-tree.
test('a split entry is keyed by its entry path and plain function name, and its section adds no site', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-prompt-a4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'lib', 'planted-entry'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lib/planted-entry.js'), [
    "'use strict';",
    '// @a4-link-begin -- generated by tools/split-section.js; never edit by hand: run `node tools/split-section.js rebuild <entry>`',
    "const srv = require('./module-link').create(__filename);",
    'let renderLastPrompt;',
    'srv.$mirrors({ renderLastPrompt: (v) => { renderLastPrompt = v; } });',
    "srv.$define('planted-entry/part-01', require('./planted-entry/part-01'));",
    '// @a4-link-end',
    "srv.$run('planted-entry/part-01');",
    'module.exports = { renderLastPrompt };',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'lib/planted-entry/part-01.js'), [
    '// @a4-section planted-entry/part-01 -- moved verbatim from ../planted-entry.js (V lines 1-9) by tools/split-section.js. Edit the body',
    '// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).',
    'module.exports = function a4Section(srv) { // @a4-prelude-begin',
    "'use strict';",
    '// @a4-prelude-end',
    'function renderLastPrompt(rows) {',
    '  const last = rows[rows.length - 1];',
    "  return last && last.role === 'user' ? last.text : '';",
    '}',
    '// @a4-epilogue-begin',
    '};',
    '',
  ].join('\n'));

  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const sites = lint.collectSites({ root: dir, config });
  assert.deepEqual(sites.map((site) => `${site.file}::${site.scope}`), ['lib/planted-entry.js::renderLastPrompt']);

  const failing = runLint(['--root', dir, '--config', CONFIG_PATH]);
  assert.equal(failing.status, 1, 'a split entry that forgot the predicate must still fail the lint');
  assert.match(failing.stderr, /lib\/planted-entry\.js:\d+ \.role === 'user' in renderLastPrompt/);
  assert.doesNotMatch(failing.stderr, /part-01\.js|a4Section/, 'a section path and the generated wrapper are names no row can carry');

  // One reasoned row on the ENTRY's own (file, function) is what turns it green.
  const allowConfig = path.join(dir, 'allow.config.json');
  fs.writeFileSync(allowConfig, JSON.stringify({
    version: 1,
    roots: ['lib', 'public/js'],
    exclude: [],
    allow: [{ file: 'lib/planted-entry.js', scope: 'renderLastPrompt', reason: 'A4 fixture: the entry path and plain function name are what the split preserves' }],
  }, null, 2));
  assert.equal(runLint(['--root', dir, '--config', allowConfig]).status, 0);
});
