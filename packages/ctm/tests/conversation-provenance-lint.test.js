'use strict';

// Self-test for bin/conversation-provenance-lint.js (see that file's
// header for what this lint is and why it is not yet wired into
// lint/lint-chain.json). Exercises run()/scanTargets() against materialized
// temp directories rather than the real tree, plus one direct check that the
// real tree's exempt files are excluded from the scan — the real tree's
// current burn-down count is intentionally not pinned here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const { run, EXEMPT_REL_PATHS, FUNCTION_SCOPED_ALLOWANCES, formatViolation } = require('../bin/conversation-provenance-lint');

// Every fixture needs a sibling `../shared` dir alongside the scanned
// project root (the lint's real layout — CTM project dir next to packages/shared/).
// A temp "project" dir is nested one level inside its own temp PARENT so
// `../shared` never escapes into a shared/uncontrolled tmp location; the
// whole parent is removed in one rmSync, so nothing survives the test.
function makeTempRoot(prefix) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = path.join(parent, CTM_DIR);
  fs.mkdirSync(root, { recursive: true });
  return { parent, root };
}

function writeFile(root, relPath, contents) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents, 'utf8');
}

test('browser provenance resolves a nested project root before enforcing logical provenance', () => {
  const { parent } = makeTempRoot('conv-prov-browser-layout-');
  const root = path.join(parent, 'clients', 'dashboard');
  const entry = 'clients/dashboard/public/js/message-renderer.js';
  try {
    writeFile(root, 'public/js/message-renderer.js', '// @split-browser-entry v2 browser-identity\n');
    writeFile(parent, 'lint/split-manifests/owner.json', JSON.stringify({ version: 2, kind: 'browser-iife',
      entry, entryRole: 'browser-identity', files: [entry], browserFiles: [] }));
    const result = run(root);
    assert.ok(result.some(v => v.pattern.includes(`missing v2 logical/function provenance for ${entry}`)), JSON.stringify(result));
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('a planted violation in public/js/x.js is caught with the right file:line', () => {
  const { parent, root } = makeTempRoot('conv-prov-lint-dirty-');
  try {
    writeFile(root, 'public/js/x.js', [
      "'use strict';",
      '',
      "const label = '<task-notification';",
      '',
    ].join('\n'));

    const violations = run(root);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, 'public/js/x.js');
    assert.equal(violations[0].line, 3);
    assert.equal(violations[0].pattern, '<task-notification');
    assert.equal(formatViolation(violations[0]), 'public/js/x.js:3: <task-notification');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('a clean temp tree reports zero violations', () => {
  const { parent, root } = makeTempRoot('conv-prov-lint-clean-');
  try {
    writeFile(root, 'lib/example.js', "'use strict';\nmodule.exports = { ok: true };\n");
    writeFile(root, 'server.js', "'use strict';\nconsole.log('hello');\n");
    writeFile(root, '../shared/other.js', "'use strict';\nmodule.exports = {};\n");

    assert.deepEqual(run(root), []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('the exempt classifier files are never scanned, even when planted with pattern hits', () => {
  const { parent, root } = makeTempRoot('conv-prov-lint-exempt-');
  try {
    writeFile(root, '../shared/conversation-provenance.js', "'use strict';\n// <task-notification> lives here legitimately\n");
    writeFile(root, 'lib/provider-user-context.js', "'use strict';\n// Another Claude session sent a message pattern lives here legitimately\n");

    assert.deepEqual(run(root), []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('multiple patterns on one line and across files are all reported', () => {
  const { parent, root } = makeTempRoot('conv-prov-lint-multi-');
  try {
    writeFile(root, 'lib/a.js', "const s = 'Another Claude session' + '<command-name';\n");
    writeFile(root, 'workers/b.js', "// This session is being continued\n");

    const violations = run(root);
    assert.equal(violations.length, 3);
    const byPattern = violations.map(v => v.pattern).sort();
    assert.deepEqual(byPattern, ['<command-name', 'Another Claude session', 'This session is being continued']);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// The exemption list is the lint's entire escape hatch, so it is pinned: adding
// a file here has to be a deliberate, reviewed act, not a way to silence a hit.
// Removed public/js/message-renderer.js and public/js/stream-view.js: the
// renderer now reads record.kind/record.provenance first (only kind-less
// live-tail events still use the text tiers). The handful of
// remaining literal marker strings in message-renderer.js are presentation
// over an already-known field (a context-card label, or the kind-less
// fallback tier's parseSkillBody/parseLocalCommand/parseCommandInvocation) —
// never an independent "is this a prompt" decision — and are covered by a
// NAMED, function-scoped allowance (FUNCTION_SCOPED_ALLOWANCES below)
// instead of a whole-file exemption. Splitting a marker literal with a
// character class or string concatenation to dodge the scan instead of using
// a real allowance is lint evasion, not a fix — see the
// two tests after this one.
test('EXEMPT_REL_PATHS contains exactly the documented exemptions', () => {
  assert.deepEqual([...EXEMPT_REL_PATHS].sort(), [
    '../shared/conversation-provenance.js',
    '../shared/storage/pg-backend.js',
    'api-prompts.js',
    'lib/api/session-messages/parts/02-functions.js',
    'lib/compact-stitch.js',
    'lib/launch-model-pin-backfill.js',
    'lib/provider-user-context.js',
    'lib/restore-interruption-detector.js',
    'lib/session-stream.js',
    'public/js/core/message-origin.js',
    'public/js/core/provider-user-context-patterns.js',
    'public/js/pasted-content.js',
    'public/m/app.js',
    'server/boot.js',
  ]);
});

// FUNCTION_SCOPED_ALLOWANCES is likewise pinned: it is the ONLY escape hatch
// finer than a whole-file exemption, so its entry list is a deliberate,
// reviewed act too.
test('FUNCTION_SCOPED_ALLOWANCES names exactly the documented function-scoped allowances', () => {
  assert.deepEqual(Object.keys(FUNCTION_SCOPED_ALLOWANCES).sort(), ['public/js/message-renderer.js', 'public/js/session-usage-view.js']);
  assert.deepEqual(FUNCTION_SCOPED_ALLOWANCES['public/js/session-usage-view.js'].map(a => a.name), ['previewLabel']);
  assert.deepEqual(
    FUNCTION_SCOPED_ALLOWANCES['public/js/message-renderer.js'].map(a => a.name).sort(),
    ['contextNoteLabel', 'parseCommandInvocation', 'parseLocalCommand', 'parseSkillBody'],
  );
});

// Pins that ruling directly: a marker used OUTSIDE one of the
// named functions in a public/js file still fails; the SAME marker used
// INSIDE the named function passes — the allowance is function-scoped, not a
// silent whole-file reprieve.
test('a marker outside the named function in public/js/message-renderer.js still fails; inside it passes', () => {
  const { parent, root } = makeTempRoot('conv-prov-lint-fn-scope-');
  try {
    writeFile(root, 'public/js/message-renderer.js', [
      "'use strict';",
      '(function () {',
      '  const MR = {};',
      "  const _outside = '<command-name';", // OUTSIDE any allowed function — must fail
      '  MR.parseCommandInvocation = function (text) { return text; };',
      '  MR.parseSkillBody = function (text) {',
      "    const _SKILL_HEADER_RE = /^Base directory for this skill:\\s*(\\S+)/;", // INSIDE — must pass
      '    return text.match(_SKILL_HEADER_RE);',
      '  };',
      '  MR.parseLocalCommand = function (text) { return text; };',
      '  MR.contextNoteLabel = function (record) { return record; };',
      '  module.exports = MR;',
      '})();',
      '',
    ].join('\n'));

    const violations = run(root);
    assert.equal(violations.length, 1, 'only the outside-function hit is reported');
    assert.equal(violations[0].file, 'public/js/message-renderer.js');
    assert.equal(violations[0].pattern, '<command-name');
    assert.equal(violations[0].line, 4, 'the outside-function line, not the inside-function one');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// An allowance whose startPattern no longer matches anything (e.g. the
// function was renamed) fails loud instead of silently granting no
// allowance — a rename that forgets to update the lint's allowance list
// would otherwise just make the lint MORE strict by accident, and nobody
// would notice until a real, legitimate presentation-code marker started
// failing for an unrelated reason.
test('an unresolved function-scoped allowance is reported, not silently ignored', () => {
  const { parent, root } = makeTempRoot('conv-prov-lint-fn-unresolved-');
  try {
    // No MR.parseSkillBody at all in this fixture — the allowance can never resolve.
    writeFile(root, 'public/js/message-renderer.js', "'use strict';\nmodule.exports = {};\n");

    const violations = run(root);
    const unresolved = violations.filter(v => v.pattern.startsWith('unresolved-function-allowance'));
    assert.ok(unresolved.length >= 1, 'at least one unresolved allowance is reported (parseSkillBody cannot resolve)');
    assert.ok(unresolved.every(v => v.file === 'public/js/message-renderer.js'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('the lint passes at ceiling 0 on the real tree', () => {
  assert.deepEqual(run(path.join(__dirname, '..')), []);
});

// Proves the SHIPPED script (not a
// reimplementation of its logic) fails on a heuristic planted into a lib/
// file -- the exact regression class this lint exists to catch: ad-hoc provenance
// detection re-implemented outside packages/shared/conversation-provenance.js, here
// disguised as an early return that special-cases one of the classifier's
// own marker strings.
//
// This test intentionally does NOT spawn a child process to invoke the CLI:
// this file sits in tests/ (the unit-tier root), and
// tools/tier-placement-lint.js reclassifies any file that spawns a subprocess
// as integration/e2e (no baseline edit permitted — lint/test-tier-baseline.json
// is a lint/*baseline*.json file). Instead it `require()`s the byte-for-byte
// COPIED script from the fixture tree (a fresh module, not the one this file
// already imported above) and calls its exported run() against the fixture
// root — exercising the real shipped file's scanning logic, not a
// hand-rolled equivalent. The actual CLI subprocess path (`node
// bin/conversation-provenance-lint.js`, matching lint/lint-chain.json's
// argv exactly, run from inside the real gate via `tools/test-gate.sh
// --commit --root <planted-copy>`) was proven once, manually, against a
// disposable git-worktree copy (that one-off command and its output are not
// reproduced here); it is not re-run on every test
// pass because doing so would require the same spawn this comment explains
// this file cannot carry.
test('the chain-exact lint script fails on a heuristic planted under lib/, naming the line', () => {
  const chain = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'lint-chain.json'), 'utf8'));
  const chainEntry = chain.scripts.find(entry => entry.some(arg => arg.includes('conversation-provenance-lint.js')));
  assert.ok(chainEntry, 'lint/lint-chain.json must still wire conversation-provenance-lint.js');
  // Pin the exact argv the manual spawn proof reproduces -- if the
  // chain ever adds e.g. a --root or --json flag, that manual proof (and
  // this test's "no --root, root comes from __dirname" assumption) would
  // stop matching production and must be updated deliberately, not silently drift.
  assert.deepEqual(chainEntry, ['node', 'bin/conversation-provenance-lint.js']);

  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-prov-lint-ac5a-'));
  try {
    // Copy the shipped dependency and package at their real repository-relative locations.
    const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(__dirname);
    const lintMaskPath = require.resolve('../../../tools/lib/lint-mask');
    const realLintMask = fs.readFileSync(lintMaskPath, 'utf8');
    const realScript = fs.readFileSync(path.join(__dirname, '..', 'bin', 'conversation-provenance-lint.js'), 'utf8');
    const projectRoot = path.join(parent, path.relative(repoRoot, path.resolve(__dirname, '..')));
    const copiedLintMask = path.join(parent, path.relative(repoRoot, lintMaskPath));
    fs.mkdirSync(path.dirname(copiedLintMask), { recursive: true });
    fs.writeFileSync(copiedLintMask, realLintMask, 'utf8');
    // A4: the lint reads sources through tools/lib/a4-virtual.js; link it (realpath resolution keeps its
    // acorn dependency resolving to this tree's node_modules).
    const realA4Virtual = require.resolve('../../../tools/lib/a4-virtual');
    const copiedA4Virtual = path.join(parent, path.relative(repoRoot, realA4Virtual));
    fs.mkdirSync(path.dirname(copiedA4Virtual), { recursive: true });
    fs.symlinkSync(realA4Virtual, copiedA4Virtual);
    fs.mkdirSync(path.join(projectRoot, 'bin'), { recursive: true });
    const copiedScriptPath = path.join(projectRoot, 'bin', 'conversation-provenance-lint.js');
    fs.writeFileSync(copiedScriptPath, realScript, 'utf8');
    fs.mkdirSync(path.join(projectRoot, 'lib'), { recursive: true });
    // The planted heuristic: an ad-hoc early return keyed off one of the
    // classifier's own literal marker strings, exactly the pattern this lint exists
    // to forbid outside packages/shared/conversation-provenance.js.
    const plantedSource = [
      "'use strict';",
      '',
      'function isHumanPrompt(text) {',
      "  if (text.startsWith('Another Claude session')) return false;",
      '  return true;',
      '}',
      '',
      'module.exports = { isHumanPrompt };',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(projectRoot, 'lib', 'planted-provenance-bypass.js'), plantedSource, 'utf8');

    // require() the COPY, not the module already imported at the top of this
    // file (Node's require cache is keyed by resolved path, so this is a
    // genuinely separate module instance reading the copied bytes).
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const shippedCopy = require(copiedScriptPath);
    const violations = shippedCopy.run(projectRoot);

    assert.equal(violations.length, 1, 'the chain-exact lint script must fail on the planted heuristic');
    assert.equal(shippedCopy.formatViolation(violations[0]), 'lib/planted-provenance-bypass.js:4: Another Claude session',
      `must name the planted file:line -- got:\n${JSON.stringify(violations)}`);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});


test('usage display marker allowance is confined to the named previewLabel function', () => {
  const { parent, root } = makeTempRoot('conv-prov-usage-display-');
  try {
    writeFile(root, 'public/js/session-usage-view.js', [
      "'use strict';",
      'function previewLabel(text) {',
      "  return text.replace('<command-name>', '');",
      '}',
    ].join('\n'));
    assert.deepEqual(run(root), [], 'the display-only marker is allowed inside previewLabel');
    writeFile(root, 'public/js/session-usage-view.js', [
      "'use strict';",
      'function previewLabel(text) {',
      "  return text.replace('<command-name>', '');",
      '}',
      "const outside = '<command-name>';",
    ].join('\n'));
    const violations = run(root);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, 'public/js/session-usage-view.js');
    assert.equal(violations[0].line, 5); assert.equal(violations[0].pattern, '<command-name');
    writeFile(root, 'public/js/session-usage-view.js', 'function previewLabelRenamed(text) { return text; }');
    assert.match(run(root)[0].pattern, /^unresolved-function-allowance: previewLabel/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});


test('moved title cleanup retains its exact exemption but a sibling marker still fails', (t) => {
  const { parent, root } = makeTempRoot('conv-prov-moved-');
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  writeFile(root, 'lib/api/session-messages/parts/02-functions.js', '// <task-notification');
  writeFile(root, 'lib/api/session-messages/parts/03-unrelated.js', '// <task-notification');
  const hits = run(root).filter((hit) => hit.pattern === '<task-notification');
  assert.deepEqual(hits.map((hit) => hit.file), ['lib/api/session-messages/parts/03-unrelated.js']);
});

test('a browser v2 identity with missing provenance fails closed', () => {
  const { parent, root } = makeTempRoot('conv-prov-browser-missing-');
  try {
    writeFile(root, 'public/js/memda.js', '// @split-browser-entry v2 browser-identity\n');
    const violations = run(root);
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, 'public/js/memda.js');
    assert.match(violations[0].pattern, /browser-provenance:/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('canonical browser members preserve exact function allowances and reject a maintained outside hit', () => {
  const { parent, root } = makeTempRoot('conv-prov-browser-canonical-');
  const { analyze } = require('../../../tools/split-file/analyze');
  const { plan } = require('../../../tools/split-file/plan');
  const { sha256 } = require('../../../tools/split-file/emit-cjs');
  const { planPathFor } = require('../../../tools/logical-source');
  const { emitBrowserBatch } = require('../../../tools/split-file/browser-delivery');
  const entry = `${CTM_DIR}/public/js/message-renderer.js`;
  const source = `(function () {
  const MR = {};
  MR.parseCommandInvocation = function (text) { return '<command-name>' + text; };
  MR.parseSkillBody = function (text) { return 'Base directory for this skill' + text; };
  MR.parseLocalCommand = function (text) { return 'local-command-' + text; };
  MR.contextNoteLabel = function (text) { return 'This session is being continued' + text; };
  MR.outside = function () { return 'outside-clean'; };
  window.MR = MR;
})();\n`;
  try {
    const model = analyze(source, { kind: 'browser-iife', entry });
    const planned = plan(model, { entry, sourceSha256: sha256(source) });
    const html = '<script src="js/message-renderer.js"></script>';
    const batch = emitBrowserBatch({ families: [{ source, model, plan: planned }], companions: new Map([
      [`${CTM_DIR}/public/index.html`, { text: html, sha256: sha256(html), mode: 0o644 }],
    ]) });
    for (const [file, text] of batch.files) writeFile(parent, file, text);
    writeFile(parent, planPathFor(entry), JSON.stringify(planned));
    assert.deepEqual(run(root), [], 'canonical logical record is not a second manifest; exact function hits remain allowed');
    const member = [...batch.files].find(([file, text]) => file.endsWith('.js') && text.includes("return 'outside-clean'"))[0];
    writeFile(parent, member, batch.files.get(member).replace("return 'outside-clean'", "return '<task-notification'"));
    const violations = run(root);
    assert.equal(violations.length, 1, JSON.stringify(violations));
    assert.equal(violations[0].file, '<logical:public/js/message-renderer.js>');
    assert.equal(violations[0].pattern, '<task-notification');
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});
