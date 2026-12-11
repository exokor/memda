'use strict';

// A4 split-section codemod (tools/split-section.js, tools/lib/a4-{scope,virtual,split}.js):
// a fixture entry is split, must behave identically, compose back byte-for-byte, stay stable
// under rebuild --check, fold back with unsplit, and refuse every documented hazard.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const realFs = require('node:fs');
// Fixtures here are split files that must be read PHYSICALLY; a Buffer read bypasses the A4 test fs
// hook (tools/lib/a4-test-fs.js) that hermetic runners preload and that would return the virtual text.
const fs = Object.assign(Object.create(realFs), {
  readFileSync(file, opts) {
    const buf = realFs.readFileSync(file);
    const enc = typeof opts === 'string' ? opts : opts && opts.encoding;
    return enc ? buf.toString(enc) : buf;
  },
});
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const { binScript } = require('../packages/shared/repo-root.js');
const BIN = binScript('split-section.js', __dirname);
const MODULE_LINK = path.join(REPO, 'packages', 'shared', 'module-link.js');
const { analyze, generate, verifyRoundTrip, SplitError } = require('../tools/lib/a4-split');
const { readVirtualSource, composeVirtual } = require('../tools/lib/a4-virtual');

const ENTRY = `require('./noop');
const path = require('path');
let counter = 0;
let label = 'init';
let flag;
const CONFIG = { max: 3 };
function bump() { counter++; return counter; }
// --- section begins (line 8)
let _cleanup = null;
const cache = new Map();
const base = path.join(__dirname, 'x');
function sectionFn(n) {
  label = 'from-section';
  counter += n;
  _cleanup ||= () => 1;
  flag ??= 'set';
  ++counter;
  counter = counter = counter + 0
  return helper(n) + CONFIG.max + base.length;
}
class Thing { constructor() { this.v = bump(); } }
class Sub extends Thing {}
if (CONFIG.max > 1) {
  cache.set('k', sectionFn(1));
}
label = label + '!'
// --- section ends (line 27)
function helper(n) { return n * 2; }
const early = cache.get('k');
label = 'after';
module.exports = { bump, sectionFn, get counter() { return counter; }, get label() { return label; }, get flag() { return flag; }, early, Sub, cache, getCleanup: () => _cleanup };
`;

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a4-split-'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"a4-fixture"}\n');
  fs.writeFileSync(path.join(dir, 'noop.js'), '');
});
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(name, text) {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), '{"name":"a4-fixture"}\n');
  fs.writeFileSync(path.join(d, 'noop.js'), '');
  fs.writeFileSync(path.join(d, 'main.js'), text);
  return path.join(d, 'main.js');
}

function cli(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args, '--module-link', MODULE_LINK], { cwd, encoding: 'utf8' });
}

function observe(entry) {
  const r = spawnSync(process.execPath, ['-e', `const m=require(${JSON.stringify(entry)});console.log(JSON.stringify([m.counter,m.label,m.flag,m.early,new m.Sub().v,typeof m.getCleanup(),m.sectionFn(0)]))`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('apply: behavior identical, virtual text == original, rebuild --check clean, unsplit restores', () => {
  const entry = fixture('basic', ENTRY);
  const cwd = path.dirname(entry);
  const expected = observe(entry);
  const r = cli(['apply', entry, '--from', '9', '--to', '27', '--out', path.join(cwd, 'sections', 'a.js'), '--id', 'a'], cwd);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /round-trip: OK/);
  const split = fs.readFileSync(entry, 'utf8');
  assert.match(split, /srv\.\$run\('a'\);/);
  assert.match(split, /srv\.\$set\('counter', srv\.\$inc\(counter, 1\), '\+\+'\)/);
  const section = fs.readFileSync(path.join(cwd, 'sections', 'a.js'), 'utf8');
  assert.match(section, /let base; srv\.\$step\(\(\) => \{ \(base = path\.join\(__dirname, 'x'\)\); \}, 'const'\);/);
  assert.match(section, /let Sub; srv\.\$step\(\(\) => \{ \(Sub = class Sub extends Thing \{\}\); \}, 'class'\);/);
  assert.match(section, /_cleanup \|\| srv\.\$set\('_cleanup', \(\) => 1, '\|\|='\)/);
  assert.match(section, /const __dirname = srv\.\$dirname;/);
  assert.equal(observe(entry), expected);
  assert.equal(readVirtualSource(entry), ENTRY);
  assert.equal(cli(['rebuild', entry, '--check'], cwd).status, 0);
  // a stale generated block is detected
  fs.writeFileSync(entry, split.replace("srv.$link();\n// @a4-link-end", "// @a4-link-end"));
  assert.equal(cli(['rebuild', entry, '--check'], cwd).status, 1);
  assert.equal(cli(['rebuild', entry], cwd).status, 0);
  assert.equal(fs.readFileSync(entry, 'utf8'), split);
  const u = cli(['unsplit', entry, '--id', 'a'], cwd);
  assert.equal(u.status, 0, u.stderr);
  assert.equal(fs.readFileSync(entry, 'utf8'), ENTRY);
  assert.equal(fs.existsSync(path.join(cwd, 'sections', 'a.js')), false);
});

test('check-all: a stale split fails and tells the contributor to run `rebuild <entry>`', () => {
  const entry = fixture('checkall', ENTRY);
  const cwd = path.dirname(entry);
  assert.equal(cli(['apply', entry, '--from', '9', '--to', '27', '--out', path.join(cwd, 'sections', 'a.js'), '--id', 'a'], cwd).status, 0);
  const git = (...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
  git('init', '-q');
  assert.equal(cli(['check-all', '--root', cwd], cwd).status, 0);
  const split = fs.readFileSync(entry, 'utf8');
  fs.writeFileSync(entry, split.replace("srv.$link();\n// @a4-link-end", "// @a4-link-end"));
  const bad = cli(['check-all', '--root', cwd], cwd);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /node tools\/split-section\.js rebuild/);
  assert.match(bad.stderr, /re-run `node tools\/split-section\.js check-all`/);
});

test('where: `<entry>:<V line>` maps a virtual line to the physical file:line (and the legacy form still works)', () => {
  const entry = fixture('where', ENTRY);
  const cwd = path.dirname(entry);
  assert.equal(cli(['apply', entry, '--from', '9', '--to', '27', '--out', path.join(cwd, 'sections', 'a.js'), '--id', 'a'], cwd).status, 0);
  const colon = cli(['where', `${entry}:12`], cwd);
  assert.equal(colon.status, 0, colon.stderr);
  assert.match(colon.stdout, /^V 12 -> .*sections[\\/]a\.js:\d+\n$/);
  assert.equal(cli(['where', entry, '12'], cwd).stdout, colon.stdout);
});

test('generated headers and tool usage point at the public contributor doc, not at internal docs', () => {
  assert.ok(fs.existsSync(path.join(REPO, 'docs', 'contributing', 'split-files.md')));
  const entry = fixture('hdr', ENTRY);
  const cwd = path.dirname(entry);
  assert.equal(cli(['apply', entry, '--from', '9', '--to', '27', '--out', path.join(cwd, 'sections', 'a.js'), '--id', 'a'], cwd).status, 0);
  const header = fs.readFileSync(path.join(cwd, 'sections', 'a.js'), 'utf8').split('\n').slice(0, 3).join('\n');
  assert.match(header, /docs\/contributing\/split-files\.md/);
  assert.doesNotMatch(header, /internal\/docs/);
  assert.doesNotMatch(fs.readFileSync(BIN, 'utf8'), /internal\/docs/);
});

test('two sections compose in order and a later edit in a section body survives rebuild', () => {
  const entry = fixture('two', ENTRY);
  const cwd = path.dirname(entry);
  const expected = observe(entry);
  assert.equal(cli(['apply', entry, '--from', '28', '--to', '28', '--out', path.join(cwd, 'b.js'), '--id', 'b'], cwd).status, 0);
  assert.equal(cli(['apply', entry, '--from', '9', '--to', '20', '--out', path.join(cwd, 'a.js'), '--id', 'a'], cwd).status, 0);
  assert.equal(observe(entry), expected);
  assert.equal(readVirtualSource(entry), ENTRY);
  const a = path.join(cwd, 'a.js');
  fs.writeFileSync(a, fs.readFileSync(a, 'utf8').replace('return helper(n)', 'counter = counter + 0;\n  return helper(n)'));
  assert.equal(cli(['rebuild', entry, '--check'], cwd).status, 1, 'a plain write to a shared let must be flagged stale');
  assert.equal(cli(['rebuild', entry], cwd).status, 0);
  assert.match(fs.readFileSync(a, 'utf8'), /srv\.\$set\('counter', counter \+ 0\);\n {2}return helper/);
  assert.equal(observe(entry), expected);
});

function refusal(text, from, to) {
  const entryAbs = path.join(dir, 'virtual-main.js');
  try {
    const a = analyze({ vText: text, entryAbs, sections: [{ id: 's', file: path.join(dir, 's.js'), from, to }], moduleLinkAbs: MODULE_LINK });
    const files = generate(a);
    const mm = verifyRoundTrip(files, entryAbs, text);
    return mm || null;
  } catch (error) {
    if (error instanceof SplitError) return error.message;
    throw error;
  }
}

test('refusals: top-level this / arguments / new.target / import.meta in moved static statements', () => {
  const ctx = /(?:top-level-this|top-level-arguments|top-level-new\.target|top-level-import\.meta)/;
  // A bare `const self = this` and a static arrow (`() => this`)
  assert.match(refusal('const self = this;\nconst viaArrow = () => this;\nmodule.exports = { self, viaArrow };\n', 1, 2), ctx);
  assert.match(refusal('const viaArrow = () => this;\nmodule.exports = { viaArrow };\n', 1, 1), /top-level-this/);
  assert.match(refusal('const self = this;\nmodule.exports = { self };\n', 1, 1), /top-level-this/);
  assert.match(refusal('const args = arguments;\nmodule.exports = { args };\n', 1, 1), /top-level-arguments/);
  // (top-level new.target / import.meta do not even parse as a CommonJS script, so the parser rejects them first)
  // inside a real function these are fine (own this/arguments)
  assert.equal(refusal('function f() { return [this, arguments]; }\nmodule.exports = { f };\n', 1, 1), null);
});

test('refusals: every hazard class the runbook documents', () => {
  assert.match(refusal('let x = 0;\nfunction f() { ({ x } = { x: 1 }); }\nfunction g() { return x; }\n', 2, 2), /destructuring assignment writes shared `x`/);
  assert.match(refusal('let x = 0;\nfunction f() { return x++; }\n', 2, 2), /postfix `x\+\+` used as a value/);
  assert.match(refusal('let x = 0;\nfunction f() { for (x of []) {} }\n', 2, 2), /for-in\/of target/);
  assert.match(refusal('const k = 1;\nfunction f() { k = 2; }\n', 2, 2), /write to shared const `k`/);
  assert.match(refusal('let x = 0;\nfunction f() { x=1; }\n', 2, 2), /non-canonical spacing/);
  assert.match(refusal('if (a) {\n  return;\n}\nfunction g() {}\n', 1, 3), /top-level-return/);
  assert.match(refusal('function f() {\n  return 1;\n}\n', 2, 3), /cuts the statement/);
  assert.match(refusal('const m = module.exports;\n', 1, 1), /uses `module`/);
  assert.match(refusal('const srv = 1;\nfunction f() {}\n', 2, 2), /namespace identifier `srv`/);
  assert.match(refusal('for (var i = 0; i < 2; i++) {}\nfunction f() { return i; }\n', 1, 1), /declares module-level `i`/);
  assert.match(refusal('let a = f()\nfunction f() { return 1; }\nfunction g() { return a; }\n', 1, 1), /non-canonical declaration/);
  // returns inside arrows are fine; ASI expression statements round-trip
  assert.equal(refusal('let x = 0;\n[1].forEach(() => { return; });\nx = 2\nfunction g() { return x; }\n', 2, 3), null);
});

test('composeVirtual is a pure function of the texts (no disk access needed)', () => {
  const entryAbs = path.join(dir, 'pure.js');
  const text = 'let x = 0;\nfunction f() { x += 2; return x; }\nfunction g() { return f(); }\n';
  const a = analyze({ vText: text, entryAbs, sections: [{ id: 'f', file: path.join(dir, 'pure-f.js'), from: 2, to: 2 }], moduleLinkAbs: MODULE_LINK });
  const files = generate(a);
  const composed = composeVirtual({ entryText: files.get(entryAbs), entryAbs, readSection: (f) => files.get(f) });
  assert.equal(composed.text, text);
  assert.deepEqual(composed.sections.map(s => [s.id, s.from, s.to]), [['f', 2, 2]]);
});

const PLAIN = `'use strict';

const path = require('path');
const { join: pjoin } = require('./noop-helpers');
const RE = /^[a-z]+$/;

function norm(s) { return String(s).trim().toLowerCase(); }
function valid(s) { return RE.test(norm(s)); }
function base(p) { return path.basename(pjoin(p)); }

function api(x) { return valid(x) ? base(\`/tmp/\${norm(x)}\`) : null; }

module.exports = { api, valid };
`;

test('plain mode: ordinary module, rebased requires, identical exports, virtual == original', () => {
  const entry = fixture('plain', PLAIN);
  const cwd = path.dirname(entry);
  fs.writeFileSync(path.join(cwd, 'noop-helpers.js'), "module.exports = { join: (p) => require('path').join(p) };\n");
  const probe = () => spawnSync(process.execPath, ['-e', `const m=require(${JSON.stringify(entry)});console.log(JSON.stringify([m.api(' Abc '),m.api('a1'),m.valid('x'),Object.keys(m)]))`], { encoding: 'utf8' }).stdout;
  const expected = probe();
  const helpersOut = path.join(cwd, 'lib', 'helpers.js');
  const r = cli(['apply', entry, '--from', '5', '--to', '9', '--out', helpersOut, '--id', 'helpers', '--mode', 'plain'], cwd);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const part = fs.readFileSync(helpersOut, 'utf8');
  assert.match(part, /^\/\/ @a4-section helpers mode=plain/);
  assert.match(part, /\n'use strict';\nconst path = require\('path'\);\nconst \{ join: pjoin \} = require\('\.\.\/noop-helpers'\);\n/);
  assert.match(part, /module\.exports = \{\n {2}RE, norm, valid, base,\n\};\n$|module\.exports = \{\n {2}norm, valid, base,\n\};\n$/);
  assert.doesNotMatch(part, /srv\./);
  const main = fs.readFileSync(entry, 'utf8');
  assert.match(main, /const \{ \/\/ @a4-plain-begin helpers\n {2}norm, valid, base,\n\} = require\('\.\/lib\/helpers'\); \/\/ @a4-plain-end\n/);
  assert.doesNotMatch(main, /a4-link/);
  assert.equal(probe(), expected);
  assert.equal(readVirtualSource(entry), PLAIN);
  assert.equal(cli(['rebuild', entry, '--check'], cwd).status, 0);
});

function plainRefusal(text, from, to) {
  const entryAbs = path.join(dir, 'plain-virtual.js');
  try {
    generate(analyze({ vText: text, entryAbs, sections: [{ id: 'p', file: path.join(dir, 'p', 'p.js'), from, to, mode: 'plain' }], moduleLinkAbs: MODULE_LINK }));
    return null;
  } catch (error) {
    if (error instanceof SplitError) return error.message;
    throw error;
  }
}

test('plain mode refuses what an ordinary module cannot express', () => {
  assert.match(plainRefusal('let n = 0;\nfunction inc() { n += 1; }\nfunction get() { inc(); return n; }\n', 1, 2), /mutable `n`/);
  // module-private state is fine: it moves with the functions that own it
  assert.equal(plainRefusal('let n = 0;\nfunction inc() { n += 1; return n; }\nfunction get() { return inc(); }\n', 1, 2), null);
  assert.match(plainRefusal('const cfg = load();\nfunction f() { return cfg; }\nfunction g() { return f(); }\nfunction load() { return 1; }\n', 2, 2), /declared at V line 1 by a non-require statement/);
  assert.match(plainRefusal("function f() { return require('./x'); }\nfunction g() { return f(); }\n", 1, 1), /relative or computed require/);
  assert.match(plainRefusal('function f() { return __dirname; }\nfunction g() { return f(); }\n', 1, 1), /uses `__dirname`/);
  assert.match(plainRefusal('f();\nfunction f() { return 1; }\n', 2, 2), /before the section's position at load time/);
  assert.match(plainRefusal('if (x) { y(); }\nfunction g() {}\n', 1, 1), /only functions, static declarations/);
});

test('merge-resolve: two lanes split different sections; the conflicted merge is regenerated', () => {
  const repo = path.join(dir, 'lanes');
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
  fs.copyFileSync(MODULE_LINK, path.join(repo, 'lib', 'module-link.js'));
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"lanes"}\n');
  fs.writeFileSync(path.join(repo, 'noop.js'), '');
  fs.writeFileSync(path.join(repo, 'main.js'), ENTRY);
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null', ...a], { cwd: repo, encoding: 'utf8' });
    return r;
  };
  const ss = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: repo, encoding: 'utf8' });
  assert.equal(git('init', '-q', '-b', 'main').status, 0);
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  const expected = observe(path.join(repo, 'main.js'));
  git('checkout', '-q', '-b', 'lane-b');
  assert.equal(ss('apply', 'main.js', '--from', '28', '--to', '28', '--out', 'parts/b.js', '--id', 'b').status, 0);
  git('add', '-A'); git('commit', '-q', '-m', 'split b');
  git('checkout', '-q', 'main');
  git('checkout', '-q', '-b', 'lane-a');
  assert.equal(ss('apply', 'main.js', '--from', '9', '--to', '20', '--out', 'parts/a.js', '--id', 'a').status, 0);
  git('add', '-A'); git('commit', '-q', '-m', 'split a');
  const merge = git('merge', '-q', '--no-edit', 'lane-b');
  assert.notEqual(merge.status, 0, 'the two generated link blocks must conflict textually');
  const r = ss('merge-resolve', 'main.js');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /2 section\(s\) \(1 ours, 1 theirs\)/);
  assert.equal(git('commit', '-q', '--no-edit').status, 0);
  assert.equal(ss('rebuild', 'main.js', '--check').status, 0);
  assert.equal(readVirtualSource(path.join(repo, 'main.js')), ENTRY);
  assert.equal(observe(path.join(repo, 'main.js')), expected);
});

test('requirersOf counts a module that requires the entry, never a different module that only shares its basename', () => {
  const { requirersOf } = require('../tools/split-section');
  const repo = path.join(dir, 'requirers');
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests', 'page.test', 'parts'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"requirers"}\n');
  fs.writeFileSync(path.join(repo, 'lib', 'models-tab.js'), 'module.exports = 1;\n');
  // A real requirer through a relative literal.
  fs.writeFileSync(path.join(repo, 'app.js'), "require('./lib/models-tab');\n");
  // A test whose own part is named after the entry: resolves to a different module.
  fs.writeFileSync(path.join(repo, 'tests', 'page.test.js'), "require('./page.test/parts/01-models-tab');\n");
  fs.writeFileSync(path.join(repo, 'tests', 'page.test', 'parts', '01-models-tab.js'), 'module.exports = 2;\n');
  // A non-literal specifier stays on the conservative basename check.
  fs.writeFileSync(path.join(repo, 'dyn.js'), "require('./lib/' + 'models-tab');\n");
  const r = spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const found = requirersOf(path.join(repo, 'lib', 'models-tab.js')).sort();
  assert.deepEqual(found, ['app.js', 'dyn.js']);
});

test('composeVirtual lineMap maps every V line to its physical file:line', () => {
  const entryAbs = path.join(dir, 'map.js');
  const text = 'let x = 0;\nconst y = 1;\nfunction f() { x += 2; return x + y; }\nfunction g() { return f(); }\n';
  const files = generate(analyze({ vText: text, entryAbs, sections: [{ id: 'f', file: path.join(dir, 'map-f.js'), from: 3, to: 3 }], moduleLinkAbs: MODULE_LINK }));
  const lineMap = [];
  const composed = composeVirtual({ entryText: files.get(entryAbs), entryAbs, readSection: (f) => files.get(f), lineMap });
  assert.equal(composed.text, text);
  const vLines = text.split('\n');
  lineMap.forEach(([file, line], i) => {
    const physical = files.get(file).split('\n')[line - 1];
    if (!physical.includes('srv.$set')) assert.equal(physical, vLines[i], `V ${i + 1}`);
  });
  assert.equal(lineMap[2][0], path.join(dir, 'map-f.js'));
});
