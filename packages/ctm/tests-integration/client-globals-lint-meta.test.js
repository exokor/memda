'use strict';

// Meta-tests for bin/client-globals-lint.js — builds fixture trees fresh in a
// tmp dir per test and exercises the real lint() entry point against them.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { lint } = require('../bin/client-globals-lint');

function makeFixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-client-globals-lint-${prefix}-`));
  const coreDir = path.join(root, 'public', 'js', 'core');
  fs.mkdirSync(coreDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'public'), { recursive: true });
  const configPath = path.join(root, 'client-globals.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    coreDir: 'public/js/core',
    coreGlob: '*.js',
    indexHtml: 'public/index.html',
  }, null, 2));
  return { root, coreDir, configPath };
}

function writeCore(fixture, name, content) {
  fs.writeFileSync(path.join(fixture.coreDir, name), content);
}

function writeIndexHtml(fixture, inlineScriptBody) {
  const html = `<!doctype html>\n<html><head></head><body>\n<script src="js/other.js"></script>\n<script>\n${inlineScriptBody}\n</script>\n</body></html>\n`;
  fs.writeFileSync(path.join(fixture.root, 'public', 'index.html'), html);
}

function run(fixture) {
  return lint({ projectRoot: fixture.root, configPath: fixture.configPath });
}

test('empty core dir passes cleanly', () => {
  const fixture = makeFixture('empty');
  writeIndexHtml(fixture, 'function inlineHelper() { return 1; }');
  const result = run(fixture);
  assert.equal(result.ok, true);
  assert.equal(result.fileCount, 0);
});

test('a needed symbol provided as a hoisted function in index.html passes', () => {
  const fixture = makeFixture('ok-needs');
  writeIndexHtml(fixture, 'function inlineHelper() { return 1; }');
  writeCore(fixture, 'consumer.js', [
    '//@needs: inlineHelper',
    'function useIt() { return inlineHelper(); }',
  ].join('\n'));
  const result = run(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test('duplicate @provides across two core files fails', () => {
  const fixture = makeFixture('dup-provides');
  writeIndexHtml(fixture, 'function inlineHelper() {}');
  writeCore(fixture, 'a.js', [
    '//@provides: sharedThing',
    'function sharedThing() {}',
  ].join('\n'));
  writeCore(fixture, 'b.js', [
    '//@provides: sharedThing',
    'function sharedThing() {}',
  ].join('\n'));
  const result = run(fixture);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => /duplicate @provides 'sharedThing'/.test(e)), JSON.stringify(result.errors));
});

test('@needs with no provider anywhere fails', () => {
  const fixture = makeFixture('unprovided-need');
  writeIndexHtml(fixture, 'function somethingElse() {}');
  writeCore(fixture, 'consumer.js', [
    '//@needs: neverDeclared',
    'function useIt() { return neverDeclared(); }',
  ].join('\n'));
  const result = run(fixture);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => /@needs 'neverDeclared' has no provider/.test(e)), JSON.stringify(result.errors));
});

test('a @provides for NAME that is not actually declared in that file fails (false provide)', () => {
  const fixture = makeFixture('false-provide');
  writeIndexHtml(fixture, 'function inlineHelper() {}');
  writeCore(fixture, 'liar.js', [
    '//@provides: notReallyHere',
    'function somethingUnrelated() {}',
  ].join('\n'));
  const result = run(fixture);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => /@provides 'notReallyHere' but does not declare/.test(e)), JSON.stringify(result.errors));
});

test('hoist-unsafe: @needs resolving to a const function expression in index.html fails', () => {
  const fixture = makeFixture('hoist-unsafe');
  writeIndexHtml(fixture, 'const riskyHelper = (x) => x + 1;');
  writeCore(fixture, 'consumer.js', [
    '//@needs: riskyHelper',
    'function useIt() { return riskyHelper(1); }',
  ].join('\n'));
  const result = run(fixture);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => /const\/let function expression/.test(e) && /riskyHelper/.test(e)), JSON.stringify(result.errors));
});

test('hoist-unsafe rule also fires for let function expressions', () => {
  const fixture = makeFixture('hoist-unsafe-let');
  writeIndexHtml(fixture, 'let riskyHelper = (x) => x + 1;');
  writeCore(fixture, 'consumer.js', [
    '//@needs: riskyHelper',
    'function useIt() { return riskyHelper(1); }',
  ].join('\n'));
  const result = run(fixture);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => /const\/let function expression/.test(e)), JSON.stringify(result.errors));
});

test('@needs satisfied by another core file\'s @provides passes without touching index.html', () => {
  const fixture = makeFixture('core-to-core');
  writeIndexHtml(fixture, 'function unrelated() {}');
  writeCore(fixture, 'provider.js', [
    '//@provides: sharedUtil',
    'function sharedUtil() { return 1; }',
  ].join('\n'));
  writeCore(fixture, 'consumer.js', [
    '//@needs: sharedUtil',
    'function useIt() { return sharedUtil(); }',
  ].join('\n'));
  const result = run(fixture);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

// Physical owner fixture regressions use real filesystem isolation in the integration tier.
const vm = require('node:vm');
const runOwner = require('../tests/helpers/browser-owner').runBrowserOwner;

function browserFixture(t, mutate) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'browser-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = 'public/js/owner.js';
  const files = ['public/js/owner/core.js', 'public/js/owner/part.js', 'public/js/owner/init.js'];
  const manifest = { version: 2, kind: 'browser-iife', entry, entryRole: 'browser-identity',
    files: [entry, ...files], browserFiles: [...files] };
  const write = (file, text) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  write(entry, '// @split-browser-entry v2 browser-identity\n');
  write(files[0], 'window.trace = ["core"];\n');
  write(files[1], 'window.trace.push("part");\n');
  write(files[2], 'window.trace.push("init"); window.distinct = window !== globalThis;\n');
  if (mutate) mutate({ root, entry, files, manifest, write });
  write('lint/split-manifests/owner.json', JSON.stringify(manifest));
  return { root, entry, files, write };
}

test('physical browser owner executes ordered members in the supplied distinct-window context', (t) => {
  const { root, entry, files } = browserFixture(t);
  const context = vm.createContext({ window: {} });
  const result = runOwner(entry, { root, context });
  assert.equal(result.context, context);
  assert.deepEqual(result.files, files.map(file => path.join(root, file)));
  assert.deepEqual(Array.from(context.window.trace), ['core', 'part', 'init']);
  assert.equal(context.window.distinct, true);
  assert.equal(context.trace, undefined);
});

test('physical browser owner distinguishes logical-record metadata from executable owners', (t) => {
  const { root, entry } = browserFixture(t, ({ entry, write }) => {
    write('lint/split-manifests/owner.logical.json', JSON.stringify({ version: 1, entry, statements: [] }));
  });
  const context = { window: {} };
  runOwner(entry, { root, context });
  assert.deepEqual(Array.from(context.window.trace), ['core', 'part', 'init']);
});

test('physical browser-owner errors retain the actual member filename', (t) => {
  const { root, entry, files } = browserFixture(t, ({ files: members, write }) => {
    write(members[1], 'throw new Error("physical member failed");\n');
  });
  assert.throws(() => runOwner(entry, { root, context: { window: {} } }), error => {
    assert.match(error.message, /physical member failed/);
    assert.ok(error.stack.includes(`${path.join(root, files[1])}:1`), error.stack);
    return true;
  });
});

test('physical browser-owner metadata and every later member are preflighted before any execution', (t) => {
  const cases = {
    missing: ({ root, files }) => fs.unlinkSync(path.join(root, files[2])),
    foreign: ({ manifest }) => manifest.browserFiles.push('public/js/foreign.js'),
    duplicate: ({ manifest, files }) => manifest.browserFiles.push(files[0]),
    html: ({ manifest, write }) => {
      manifest.files.push('public/page.html'); manifest.browserFiles.push('public/page.html');
      write('public/page.html', '<script>window.executed = true</script>');
    },
    entry: ({ manifest, entry }) => manifest.browserFiles.push(entry),
    outside: ({ manifest }) => {
      manifest.files.push('../outside.js'); manifest.browserFiles.push('../outside.js');
    },
    symlink: ({ root, files, write }) => {
      write('public/js/target.js', 'window.executed = true;');
      fs.unlinkSync(path.join(root, files[2]));
      fs.symlinkSync(path.join(root, 'public/js/target.js'), path.join(root, files[2]));
    },
    legacy: ({ manifest }) => { manifest.version = 1; delete manifest.browserFiles; },
    'missing browserFiles': ({ manifest }) => { delete manifest.browserFiles; },
    'unknown role': ({ manifest }) => { manifest.entryRole = 'unknown'; },
  };
  for (const [name, mutate] of Object.entries(cases)) {
    const { root, entry } = browserFixture(t, mutate);
    const context = { window: {} };
    assert.throws(() => runOwner(entry, { root, context }), /browser-owner:/, name);
    assert.equal(context.window.trace, undefined, `${name}: core must not execute`);
  }
});

test('physical browser-owner refuses missing, malformed or ambiguous manifests before execution', (t) => {
  for (const problem of ['missing', 'malformed', 'ambiguous']) {
    const { root, entry, write } = browserFixture(t);
    const manifestFile = path.join(root, 'lint/split-manifests/owner.json');
    if (problem === 'missing') fs.unlinkSync(manifestFile);
    else if (problem === 'malformed') fs.writeFileSync(manifestFile, '{');
    else write('lint/split-manifests/duplicate.json', fs.readFileSync(manifestFile, 'utf8'));
    const context = { window: {} };
    assert.throws(() => runOwner(entry, { root, context }), /browser-owner:/, problem);
    assert.equal(context.window.trace, undefined);
  }
});
