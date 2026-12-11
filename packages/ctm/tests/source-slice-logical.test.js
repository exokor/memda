'use strict';
// @test-inputs: ../server.js ../server/

// The CTM slice helper falls back to the LOGICAL SOURCE when the
// supplied text does not contain the named function but its sha256 equals a split entry file's
// current bytes. This is the mechanism that keeps the ~270 test files which slice
// server.js/db.js by name working after those files are split, with no test edit.
//
// The fixture is a temp repo root (nothing is written under this repo's
// lint/split-manifests/): `.gitattributes`, lint/split-manifests/app-entry.json (the checked-in
// fixture manifest) and app/{entry.js,entry/state.js,entry/parts/01-moved-fn.js,entry/init/01.js}. `root` is handed to the helper
// so the manifest index is read from that temp tree.
//
// The dashboard-HTML arm of the same fallback is unchanged and covered by
// packages/ctm/tests/source-slice.test.js.

const assert = require('node:assert/strict');
const test = require('node:test');
const { describe, it, before, after } = require('node:test');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice.js');
const { readSplitSource, isSplitLoader, splitSourceFiles } = require('../lib/split-logical-source');
const { readCtmServerSource } = require('./helpers/ctm-server-source');

const FIXTURE_DIR = path.resolve(__dirname, '..', '..', '..', 'tests', 'fixtures', 'logical-source');
const ENTRY = 'app/entry.js';
const PART = 'app/entry/parts/01-moved-fn.js';
const INIT = 'app/entry/init/01.js';

function makeTempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-source-slice-logical-'));
  const nonce = crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(path.join(root, '.gitattributes'), '# temp fixture repo root\n');
  fs.cpSync(path.join(FIXTURE_DIR, 'app'), path.join(root, 'app'), { recursive: true });
  const entryText = `${fs.readFileSync(path.join(FIXTURE_DIR, 'app', 'entry.js'), 'utf8')}// fixture nonce: ${nonce}\n`;
  fs.writeFileSync(path.join(root, ENTRY), entryText);
  fs.mkdirSync(path.join(root, 'lint', 'split-manifests'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURE_DIR, 'manifest-fixture.json'), path.join(root, 'lint', 'split-manifests', 'app-entry.json'));
  // A manifest without its plan is a broken split and throws; the fixture carries both.
  fs.mkdirSync(path.join(root, 'lint', 'split-plans'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURE_DIR, 'plan-fixture.json'), path.join(root, 'lint', 'split-plans', 'app-entry.json'));
  return { root, entryText };
}

test('a moved function is sliced out of the logical source by digest fallback', () => {
  const { root, entryText } = makeTempRepo();
  try {
    assert.ok(!entryText.includes('movedFn'), 'the fixture entry no longer declares the moved function');
    const { text } = extractFunctionSource(entryText, 'movedFn', { root });
    assert.match(text, /^function movedFn\(value\) \{/);
    assert.match(text, /return value \* 2;/);
    assert.ok(text.trimEnd().endsWith('}'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// A repository that consumes this one as its core runs ITS OWN split entries' tests through this
// helper with no `root`: the manifest index of the checkout the process runs in (the nearest ancestor
// of the cwd carrying lint/split-manifests/) is searched after this repo's own.
test('with no root, the caller checkout (an ancestor of the cwd) is searched too', () => {
  const { root, entryText } = makeTempRepo();
  const cwd = process.cwd();
  try {
    process.chdir(path.join(root, 'app'));
    const { text } = extractFunctionSource(entryText, 'movedFn');
    assert.match(text, /^function movedFn\(value\) \{/);
    assert.throws(() => extractFunctionSource(entryText, 'nowhereFn'), /not found$/);
  } finally {
    process.chdir(cwd);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a name that exists nowhere still throws `/not found$/`', () => {
  const { root, entryText } = makeTempRepo();
  try {
    assert.throws(() => extractFunctionSource(entryText, 'nowhereFn', { root }), /not found$/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('an unrelated source with no matching manifest entry rethrows the original error', () => {
  const { root } = makeTempRepo();
  try {
    assert.throws(() => extractFunctionSource('function only() {}\n', 'missingFn', { root }), /not found$/);
    assert.throws(() => extractFunctionSource('function only() {}\n', 'missingFn'), /not found$/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a non-not-found error is never retried against the logical source', () => {
  const { root } = makeTempRepo();
  try {
    assert.throws(() => extractFunctionSource(entryTextWithUnbalancedBraces(), 'movedFn', { root }),
      /braces do not balance/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function entryTextWithUnbalancedBraces() {
  return `${fs.readFileSync(path.join(FIXTURE_DIR, 'app', 'entry.js'), 'utf8')}\nasync function movedFn(value) {\n  return value * 2;\n`;
}

function makeBrowserFrontendFixture(t, role) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-frontend-'));
  const entry = `${CTM_DIR}/public/js/frontend-fixture.js`;
  const file = path.join(root, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.join(root, 'lint', 'split-manifests'), { recursive: true });
  fs.writeFileSync(file, `// @split-browser-entry v2 ${role}\nmodule.exports = { filename: __filename };\n`);
  fs.writeFileSync(path.join(root, 'lint', 'split-manifests', 'frontend-fixture.json'), JSON.stringify({
    version: 2, kind: 'browser-iife', entry, entryRole: role,
    files: [entry], browserFiles: [],
  }));
  t.after(() => {
    require('../bin/frontend-source').clearFrontendModule(file, { root });
    delete require.cache[file];
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, file };
}

test('browser v2 frontend loading uses the physical Node entry and its real module cache', t => {
  const { root, file } = makeBrowserFrontendFixture(t, 'commonjs-loader');
  const frontend = require('../bin/frontend-source');
  const direct = require(file);
  assert.equal(frontend.loadFrontendModule(file, { root }), direct);
  assert.equal(direct.filename, file);
  const fresh = frontend.loadFrontendModule(file, { root, fresh: true });
  assert.notEqual(fresh, direct);
  assert.equal(fresh, require(file));
  frontend.clearFrontendModule(file, { root });
  assert.equal(require.cache[file], undefined);
});

test('browser-only identity entries refuse invented frontend CommonJS execution', t => {
  const { root, file } = makeBrowserFrontendFixture(t, 'browser-identity');
  assert.throws(() => require('../bin/frontend-source').loadFrontendModule(file, { root }), /browser.*(?:identity|CommonJS)/i);
});

test('browser v2 frontend source reads cannot silently return a descriptor without its logical record', t => {
  const { root, file } = makeBrowserFrontendFixture(t, 'browser-identity');
  assert.throws(() => require('../bin/frontend-source').readFrontendSource(file, { root }), /plan|logical|BR-/i);
});

test('canonical browser source reads reject a member replaced by a symlink', t => {
  const { analyze } = require('../../../tools/split-file/analyze');
  const { plan } = require('../../../tools/split-file/plan');
  const { emitBrowserBatch } = require('../../../tools/split-file/browser-delivery');
  const { sha256 } = require('../../../tools/split-file/emit-cjs');
  const { planPathFor } = require('../../../tools/logical-source');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-browser-read-link-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = `${CTM_DIR}/public/js/frontend-fixture.js`;
  const source = '(function () { function value() { return "ok"; } window.Owner = value; })();\n';
  const model = analyze(source, { entry, kind: 'browser-iife' });
  const planned = plan(model, { entry, sourceSha256: sha256(source) });
  const html = '<script src="js/frontend-fixture.js"></script>';
  const batch = emitBrowserBatch({ families: [{ source, model, plan: planned }], companions: new Map([
    [`${CTM_DIR}/public/index.html`, { text: html, sha256: sha256(html), mode: 0o644 }],
  ]) });
  for (const [file, text] of [...batch.files, [planPathFor(entry), JSON.stringify(planned)]]) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, text);
  }
  const frontend = require('../bin/frontend-source');
  assert.equal(frontend.readFrontendSource(path.join(root, entry), { root }), source);
  const member = batch.manifests.get(entry).browserFiles[1];
  const replacement = path.join(root, 'foreign.js');
  fs.writeFileSync(replacement, batch.files.get(member));
  fs.unlinkSync(path.join(root, member));
  fs.symlinkSync(replacement, path.join(root, member));
  assert.throws(() => frontend.readFrontendSource(path.join(root, entry), { root }),
    error => error.code === 'BR-LOGICAL' && /symlink/.test(error.message));
});

// packages/ctm/lib/split-logical-source.js, the
// CTM-local helper the six server.js-reading lints go through after the server.js split. The loader
// IS the manifest, so these fixtures are hand-written loaders in a temp dir, never the
// real server.js. Folded into this file rather than a file of its own: tests/ sits at its
// test-file-count ceiling.
describe('split-logical-source: the loader is the manifest', () => {
  let dir;
  let loaderPath;

  // A loader in the shape: the marker first line, the state require (spelled `const S =...`), then
  // one bare require per emitted file -- the two forms the real packages/ctm/server.js uses.
  const LOADER_TEXT = [
    '// Split entry loader for server.js -- the entry itself keeps no statements.',
    "const S = require('./server/state');",
    'S.__module = module;',
    "require('./server/parts/01-first');",
    "require('./server/parts/02-second');",
    '',
  ].join('\n');

  const STATE_TEXT = [
    "'use strict';",
    'module.exports = Object.create(null);',
    '',
  ].join('\n');
  const FIRST_TEXT = 'function first() { return 1; }\n';
  const SECOND_TEXT = 'function second() { return 2; }\n';
  const ORDINARY_TEXT = 'function plain() { return 0; }\n';

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'split-logical-source-'));
    fs.mkdirSync(path.join(dir, 'server', 'parts'), { recursive: true });
    loaderPath = path.join(dir, 'server.js');
    fs.writeFileSync(loaderPath, LOADER_TEXT);
    fs.writeFileSync(path.join(dir, 'server', 'state.js'), STATE_TEXT);
    fs.writeFileSync(path.join(dir, 'server', 'parts', '01-first.js'), FIRST_TEXT);
    fs.writeFileSync(path.join(dir, 'server', 'parts', '02-second.js'), SECOND_TEXT);
    fs.writeFileSync(path.join(dir, 'ordinary.js'), ORDINARY_TEXT);
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('isSplitLoader recognises the first line and nothing else', () => {
    assert.equal(isSplitLoader(LOADER_TEXT), true);
    assert.equal(isSplitLoader(ORDINARY_TEXT), false);
    assert.equal(isSplitLoader('// Split-loggable sources are elsewhere.\n'), false);
    assert.equal(isSplitLoader(''), false);
  });

  it('splitSourceFiles lists the loaded files in load order, resolving against the loader dir', () => {
    assert.deepEqual(splitSourceFiles(loaderPath), [
      path.join(dir, 'server', 'state.js'),
      path.join(dir, 'server', 'parts', '01-first.js'),
      path.join(dir, 'server', 'parts', '02-second.js'),
    ]);
    assert.deepEqual(splitSourceFiles(path.join(dir, 'ordinary.js')), []);
  });

  it('readSplitSource returns the concatenation with one @@part marker per loaded file, in order', () => {
    const text = readSplitSource(loaderPath);
    const markers = text.split('\n').filter((line) => line.startsWith('// @@part '));
    assert.equal(markers.length, 3);
    assert.deepEqual(markers.map((line) => path.basename(line.slice('// @@part '.length).trim())),
      ['state.js', '01-first.js', '02-second.js']);
    // Load order, and every body present verbatim.
    assert.ok(text.indexOf(STATE_TEXT.trimEnd()) < text.indexOf(FIRST_TEXT.trimEnd()));
    assert.ok(text.indexOf(FIRST_TEXT.trimEnd()) < text.indexOf(SECOND_TEXT.trimEnd()));
    // The loader's own statements are not part of the split source (the entry keeps none).
    assert.equal(text.includes('S.__module = module;'), false);
  });

  it('readSplitSource returns an ordinary file unchanged', () => {
    const ordinary = path.join(dir, 'ordinary.js');
    assert.equal(readSplitSource(ordinary), fs.readFileSync(ordinary, 'utf8'));
  });

  it('a loader whose require target is missing throws naming the path', () => {
    const broken = path.join(dir, 'broken.js');
    fs.writeFileSync(broken, [
      '// Split entry loader for broken.js -- the entry itself keeps no statements.',
      "require('./server/state');",
      "require('./server/gone');",
      '',
    ].join('\n'));
    assert.throws(() => readSplitSource(broken), (error) => {
      assert.match(error.message, /split-logical-source:/);
      assert.match(error.message, /server[/\\]gone\.js/);
      return true;
    });
  });

  it('the real packages/ctm/server.js reads as one source either way', () => {
    const entry = path.join(__dirname, '..', 'server.js');
    // Two split spellings are in service, so the tree decides which reader applies:
    // * the `// Split entry loader` file whose `require`s this helper concatenates (tools), and
    //   * an A4 `// @a4-link` entry whose `// @a4-section` files the shared reader family splices back
    //     (packages/ctm/bin/ctm-server-source.js).
    // Unsplit reads as the file's own text through either. Whichever it is, the declaration
    // server-create-fanout-lint and round3-target-lint measure must still be in the text.
    const text = isSplitLoader(fs.readFileSync(entry, 'utf8')) ? readSplitSource(entry) : readCtmServerSource();
    assert.match(text, /(?:^|\n)(?:async )?function handleCreate\s*\(/);
  });
});

// The produced call is `readLogicalSource(require('node:path').resolve(<the
// ORIGINAL read expression>))`, so the helper is handed an ABSOLUTE filename and has to accept one
// beside the repository-relative API. The manifest index and tools/logical-source.js are keyed by
// repository-relative POSIX paths, so an absolute entry is normalized against the resolved root
// first; without that normalization the lookup misses and the read silently returns the THIN entry
// loader instead of the logical source -- the exact bug this pass exists to prevent.
describe('readLogicalSource accepts the absolute filename the retarget pass produces', () => {
  let root;
  let entryText;

  before(() => { ({ root, entryText } = makeTempRepo()); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('an absolute entry reads the same logical source as the repository-relative spelling', () => {
    assert.ok(!entryText.includes('movedFn'), 'the entry on disk is the thin one; movedFn lives in a part');
    const relative = readLogicalSource(ENTRY, { root });
    const absolute = readLogicalSource(path.join(root, ENTRY), { root });
    assert.match(absolute, /function movedFn\(value\) \{/, 'the absolute read gets the logical source');
    assert.equal(absolute, relative, 'one entry, one text, whichever spelling names it');
  });

  it('an absolute entry with no manifest keeps the plain-file fallback', () => {
    const partAbsolute = path.join(root, PART);
    const plain = fs.readFileSync(partAbsolute, 'utf8');
    assert.equal(readLogicalSource(partAbsolute, { root }), plain, 'no manifest for this file: its own bytes');
    assert.equal(readLogicalSource(PART, { root }), plain, 'and the relative spelling is unchanged');
  });

  it('the caller-supplied root still decides which tree is read', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-source-slice-other-root-'));
    try {
      // Same entry name, different tree: the absolute name of THIS root must not resolve against the
      // other one, and an entry the other root does not hold reads from its own bytes.
      fs.cpSync(path.join(FIXTURE_DIR, 'app'), path.join(elsewhere, 'app'), { recursive: true });
      fs.writeFileSync(path.join(elsewhere, ENTRY), '// other root entry\n');
      assert.equal(readLogicalSource(path.join(elsewhere, ENTRY), { root: elsewhere }), '// other root entry\n');
      assert.match(readLogicalSource(path.join(root, ENTRY), { root }), /function movedFn\(value\) \{/);
    } finally { fs.rmSync(elsewhere, { recursive: true, force: true }); }
  });
});

// readLogicalSource('packages/ctm/server.js') rebuilds the pre-split server.js from
// the plan's per-statement line ranges. A dropped pure const reclaims the lines it left behind (its
// comments, and the empty line the emitter left where the declaration text was removed) from the head
// of the NEXT statement's block -- and only from that block's leading trivia. A stale recording
// (a statement inserted above, or grown, since the sidecar was written) can claim more surplus than
// the block still has trivia; the drain then cut the following statement in half and the reassembled
// program did not parse at all -- `SyntaxError: Unexpected keyword 'function' (4382:0)`, with the
// `createAgentAutoUpdateRuntime({` object body spread across four emitted fragments. dal-parity (which
// feeds this text to acorn) was the suite that died on it; this test is the one that must.
describe('the reassembled logical source is one program', () => {
  it('acorn parses the server entry reassembled from its split parts', () => {
    // The source-order reassembly runs only when acorn resolves; without it the reader silently falls
    // back to a load-order concatenation that happens to parse. Resolve acorn the way the reader does
    // (packages/ctm/node_modules, then a root install) so a missing dependency fails here
    // loudly instead of turning this regression test into a no-op.
    assert.ok(require.resolve('acorn'), 'acorn must resolve for the source-order reassembly');
    const acorn = require('acorn');
    const text = readLogicalSource(`${CTM_DIR}/server.js`);
    const program = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'script' });
    assert.equal(program.type, 'Program');
    // ...and the statement whose body the stale surplus used to shred is emitted whole, declaration
    // and trailing object literal included: a reassembly that repaired the parse by dropping text
    // would pass the parse above and fail here.
    assert.match(text, /^const _agentAutoUpdate = require\('\.\/lib\/agent-auto-update-runtime'\)\.createAgentAutoUpdateRuntime\(\{$/m);
    assert.match(text, /^  clearNonDeterministicResumeBlocks,$\n^\}\);$/m);
  });
});

// V3 runtime fixtures capture the actual resolver response. Logical readers above
// remain inspection APIs; neither descriptor filenames nor extracted slices are VM input.
function makeClassicCaptureFixture(t, payloads) {
  const { encodeClassicEntry, classicMemberHeader } = require('../lib/classic-script-asset');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-frontend-capture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = `${CTM_DIR}/public/js/captured-program.js`;
  const entryUrl = '/js/captured-program.js';
  const source = Buffer.from(payloads.join(''));
  const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  const sourceSha256 = sha(source);
  let offset = 0;
  const members = payloads.map((payload, index) => {
    const id = String(index + 1).padStart(2, '0');
    const payloadBytes = Buffer.byteLength(payload);
    const originalRange = [offset, offset + payloadBytes];
    offset += payloadBytes;
    return {
      file: `${entry.slice(0, -3)}/parts/${id}.js`, url: `${entryUrl.slice(0, -3)}/parts/${id}.js`,
      mode: '100644', sha256: sha(Buffer.from(payload)), payloadBytes, originalRange, headerLines: 2,
    };
  });
  const descriptor = { version: 3, kind: 'browser-classic', entry, entryUrl, sourceSha256, members };
  const files = new Map([[entry, encodeClassicEntry(descriptor)]]);
  members.forEach((member, index) => files.set(member.file, Buffer.from(
    classicMemberHeader({ entry, sourceSha256, index: index + 1 }) + payloads[index],
  )));
  for (const [relative, bytes] of files) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, bytes, { mode: 0o644 });
  }
  return { root, entry, entryUrl, source, descriptor, files, file: path.join(root, entry) };
}

test('frontend capture accepts non-executable Git100644 files under different checkout umasks', async t => {
  const frontend = require('../bin/frontend-source');
  const fixture = makeClassicCaptureFixture(t, ['window.ordinaryPermissions = true;\n']);
  for (const mode of [0o644, 0o664, 0o600]) {
    for (const file of fixture.files.keys()) fs.chmodSync(path.join(fixture.root, file), mode);
    const captured = await frontend.captureFrontendProgram(fixture.file, { root: fixture.root });
    assert.deepEqual(captured.data, fixture.source);
    assert.equal(captured.role, 'served-classic-program');
    assert.equal(fs.statSync(fixture.file).mode & 0o777, mode);
  }
});

test('captured frontend response owns its cohort, URL, source role and response SHA; exposed buffers cannot mutate it', async t => {
  const frontend = require('../bin/frontend-source');
  const fixture = makeClassicCaptureFixture(t, [
    'window.forwardValue = later();\n',
    'function later() { return "original"; }\nwindow.originalUrl = document.currentScript.src;\n',
  ]);
  const captured = await frontend.captureFrontendProgram(fixture.file, { root: fixture.root });
  assert.equal(captured.url, fixture.entryUrl);
  assert.equal(captured.role, 'served-classic-program');
  assert.equal(captured.sha256, crypto.createHash('sha256').update(fixture.source).digest('hex'));
  assert.deepEqual(captured.data, fixture.source);
  captured.data.fill(0);
  fs.writeFileSync(fixture.file, 'throw new Error("newer disk");\n');
  fs.unlinkSync(path.join(fixture.root, fixture.descriptor.members[0].file));
  const context = { window: {}, document: {} };
  frontend.runFrontendProgram(captured, context);
  assert.equal(context.window.forwardValue, 'original');
  assert.equal(context.window.originalUrl, fixture.entryUrl);
  assert.equal(Object.hasOwn(context.document, 'currentScript'), false);
  assert.deepEqual(captured.data, fixture.source);
});

test('captured classic and original physical responses preserve one global declaration phase and one execution checkpoint', async t => {
  const frontend = require('../bin/frontend-source');
  const fixture = makeClassicCaptureFixture(t, [
    'trace.push(before);\nvar before = 7;\ntrace.push(later());\ntry { lexical; } catch (error) { trace.push(error.name); }\nlet lexical = 4;\nqueueMicrotask(function() { trace.push("microtask"); });\nnew MutationObserver(function() { trace.push("observer"); }).observe(document);\n',
    'function later() { return "forward"; }\nbareGlobal = 9;\ntrace.push("body-complete");\nwindow.sourceUrl = document.currentScript.src;\nwindow.globalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "before");\n',
  ]);
  const split = await frontend.captureFrontendProgram(fixture.file, { root: fixture.root });
  fs.writeFileSync(fixture.file, fixture.source);
  const ordinary = await frontend.captureFrontendProgram(fixture.file, { root: fixture.root });
  assert.equal(ordinary.role, 'physical');
  assert.equal(split.sha256, ordinary.sha256);
  const contexts = [];
  for (const capture of [ordinary, split]) {
    const context = {
      trace: [], document: {}, queueMicrotask,
      MutationObserver: function MutationObserver(callback) { this.observe = () => queueMicrotask(callback); },
    };
    context.window = context;
    frontend.runFrontendProgram(capture, context);
    assert.deepEqual(context.trace, [undefined, 'forward', 'ReferenceError', 'body-complete']);
    assert.equal(context.bareGlobal, 9, 'sloppy bare global write survives');
    assert.equal(Object.hasOwn(context, 'lexical'), false, 'lexical binding stays out of global properties');
    assert.equal(context.sourceUrl, fixture.entryUrl);
    contexts.push(context);
  }
  await Promise.resolve();
  for (const context of contexts) {
    assert.deepEqual(context.trace, [undefined, 'forward', 'ReferenceError', 'body-complete', 'microtask', 'observer']);
  }
  assert.deepEqual({ ...contexts[0].globalDescriptor }, { ...contexts[1].globalDescriptor });
});

test('captured classic duplicate lexical declaration is an early error before any initializer runs', async t => {
  const frontend = require('../bin/frontend-source');
  const fixture = makeClassicCaptureFixture(t, ['window.initialized = true;\nlet duplicate;\n', 'let duplicate;\n']);
  const captured = await frontend.captureFrontendProgram(fixture.file, { root: fixture.root });
  const context = { window: {}, document: {} };
  assert.throws(() => frontend.runFrontendProgram(captured, context), error => error.name === 'SyntaxError');
  assert.equal(context.window.initialized, undefined);
});

test('frontend capture rejects changed members, symlinks, executable mode and foreign descriptor ownership', async t => {
  const frontend = require('../bin/frontend-source');
  const fixture = makeClassicCaptureFixture(t, ['window.value = "captured";\n']);
  const member = fixture.descriptor.members[0];
  const memberFile = path.join(fixture.root, member.file);
  fs.appendFileSync(memberFile, '// changed\n');
  await assert.rejects(frontend.captureFrontendProgram(fixture.file, { root: fixture.root }), error => /^BC-/.test(error.code));
  fs.writeFileSync(memberFile, fixture.files.get(member.file));
  fs.chmodSync(memberFile, 0o755);
  await assert.rejects(frontend.captureFrontendProgram(fixture.file, { root: fixture.root }), /mode 100644/);
  fs.chmodSync(memberFile, 0o644);
  const target = path.join(fixture.root, 'foreign.js');
  fs.renameSync(memberFile, target);
  fs.symlinkSync(target, memberFile);
  await assert.rejects(frontend.captureFrontendProgram(fixture.file, { root: fixture.root }), /nonphysical/);
  fs.unlinkSync(memberFile);
  fs.renameSync(target, memberFile);
  const { encodeClassicEntry } = require('../lib/classic-script-asset');
  const foreign = structuredClone(fixture.descriptor);
  foreign.entry = foreign.entry.replace(CTM_DIR + '/', 'elsewhere/');
  foreign.members[0].file = foreign.members[0].file.replace(CTM_DIR + '/', 'elsewhere/');
  fs.writeFileSync(fixture.file, encodeClassicEntry(foreign));
  await assert.rejects(frontend.captureFrontendProgram(fixture.file, { root: fixture.root }), /does not own/);
});

test('classic frontend Node loading always refuses and logical/slice text cannot forge a captured response', t => {
  const frontend = require('../bin/frontend-source');
  const fixture = makeClassicCaptureFixture(t, ['window.effect = true;\n']);
  assert.throws(() => frontend.loadFrontendModule(fixture.file, { root: fixture.root }), /no CommonJS entry/);
  fs.mkdirSync(path.join(fixture.root, 'lint', 'split-manifests'), { recursive: true });
  fs.writeFileSync(path.join(fixture.root, 'lint', 'split-manifests', 'captured-program.json'), JSON.stringify({
    version: 3, kind: 'browser-classic', entry: fixture.entry, entryRole: 'commonjs-loader', files: [fixture.entry],
  }));
  assert.throws(() => frontend.loadFrontendModule(fixture.file, { root: fixture.root, fresh: true }), /no CommonJS entry/);
  const context = {};
  assert.throws(() => frontend.runFrontendProgram({
    url: fixture.entryUrl, data: fixture.source, role: 'served-classic-program',
    sha256: crypto.createHash('sha256').update(fixture.source).digest('hex'),
  }, context), error => error.code === 'BC-CAPTURE');
  assert.equal(context.effect, undefined);
});

test('classic inspection refuses absent or downgraded owners and capture refuses a symlink public root', async t => {
  const frontend = require('../bin/frontend-source');
  const fixture = makeClassicCaptureFixture(t, ['window.effect = true;\n']);
  assert.throws(() => frontend.readFrontendSource(fixture.file, { root: fixture.root }), error => error.code === 'BC-LOGICAL');
  const ownerFile = path.join(fixture.root, 'lint', 'split-manifests', fixture.entry.replaceAll('/', '-') + '.json');
  fs.mkdirSync(path.dirname(ownerFile), { recursive: true });
  fs.writeFileSync(ownerFile, JSON.stringify({ version: 1, kind: 'cjs', entry: fixture.entry, files: [fixture.entry] }));
  assert.throws(() => frontend.readFrontendSource(fixture.file, { root: fixture.root }), error => error.code === 'BC-LOGICAL');
  const publicRoot = path.join(fixture.root, CTM_DIR, 'public');
  const physical = publicRoot + '-physical';
  fs.renameSync(publicRoot, physical);
  fs.symlinkSync(physical, publicRoot, 'dir');
  await assert.rejects(frontend.captureFrontendProgram(fixture.file, { root: fixture.root }), /nonphysical public capture root/);
});
