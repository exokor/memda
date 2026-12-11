'use strict';

// A4 member sections (tools/split-section.js --mode class|object, tools/lib/a4-members.js): a run
// of class methods / literal entries moves into a section file; the split module must behave
// identically (property descriptors, enumerability, accessors, statics, own-key order, evaluation
// order of literal entries), compose back byte-for-byte, survive rebuild/unsplit, and refuse every
// construct whose semantics would change.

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
const { readVirtualSource } = require('../tools/lib/a4-virtual');

const ENTRY = `'use strict';
const path = require('path');
let hits = 0;
const log = [];
function helper(x) { log.push(\`helper:\${x}\`); return x * 2; }
class Base { base() { return 'b'; } }
class Thing extends Base {
  constructor() { super(); this.v = 1; }
  first() { return 'first'; }
  // moved run begins (V 10)
  get size() { return this.v + helper(1); }
  set size(n) { this.v = n; }
  static make() { return new Thing(); }
  async work(a) { hits += a; return path.basename('/x/' + a) + Thing.name; }
  *gen() { yield helper(2); }
  'quoted-name'() { return arguments.length; }
  // moved run ends (V 16)
  last() { return hits; }
  static other() { return 'o'; }
}
const TABLE = {
  alpha: helper(1),
  // moved entries (V 23-28)
  beta: helper(2),
  async gamma(n) { hits++; return n + TABLE.alpha; },
  delta: () => hits,
  'eps-ilon': path.sep,
  dup: 1, dup: helper(3),
  zeta: helper(4),
};
const LIST = [
  { id: 'a', v: helper(5) },
  { id: 'b', v: helper(6) },
  { id: 'c', v: helper(7) },
];
module.exports = { Thing, TABLE, LIST, log, get hits() { return hits; } };
`;

// Everything observable about the three constructs, as JSON.
const PROBE = `
const m = require(process.argv[1]);
const d = (o) => Reflect.ownKeys(o).map((k) => { const x = Object.getOwnPropertyDescriptor(o, k); return [String(k), typeof x.value, !!x.get, !!x.set, x.enumerable, x.writable, x.configurable, typeof x.value === 'function' ? x.value.name : null]; });
(async () => {
  const t = new m.Thing(); t.size = 5;
  const out = {
    proto: d(m.Thing.prototype), statics: d(m.Thing), size: t.size, work: await t.work(3), gen: [...t.gen()], q: t['quoted-name'](1, 2),
    last: t.last(), make: m.Thing.make() instanceof m.Thing, base: t.base(), ctorOk: (() => { try { new m.Thing.prototype.first(); return 'constructible'; } catch (e) { return e.constructor.name; } })(),
    src: m.Thing.prototype.gen.toString() + // (methods with R3 writes change text: srv.$set)
       Object.getOwnPropertyDescriptor(m.Thing.prototype, 'size').get.toString(),
    table: d(m.TABLE), keys: Object.keys(m.TABLE), beta: m.TABLE.beta, dup: m.TABLE.dup, gamma: await m.TABLE.gamma(1), delta: m.TABLE.delta(),
    list: m.LIST, log: m.log, hits: m.hits,
  };
  console.log(JSON.stringify(out));
})();
`;

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a4-members-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function fixture(name, text) {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), '{"name":"a4-members-fixture"}\n');
  fs.writeFileSync(path.join(d, 'main.js'), text);
  return path.join(d, 'main.js');
}

function cli(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args, '--module-link', MODULE_LINK], { cwd, encoding: 'utf8' });
}

function observe(entry) {
  const r = spawnSync(process.execPath, ['-e', PROBE, entry], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('class + object + array member sections: identical behavior, descriptors and key order; V == original; rebuild/unsplit', () => {
  const entry = fixture('all', ENTRY);
  const cwd = path.dirname(entry);
  const expected = observe(entry);
  assert.equal(expected.proto.find(p => p[0] === 'work')[4], false, 'class methods are non-enumerable (the property this mode must keep)');
  const apply = (from, to, out, mode) => {
    const r = cli(['apply', entry, '--from', String(from), '--to', String(to), '--out', path.join(cwd, 'main', out), '--mode', mode], cwd);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout;
  };
  assert.match(apply(10, 16, 'methods.js', 'class'), /mode: class \(6 members of class Thing; expect \{"proto":\["size","work","gen","quoted-name"\],"static":\["make"\],"after":\{"proto":\["last"\],"static":\["other"\]\}\}\)/);
  assert.match(apply(23, 28, 'table.js', 'object'), /mode: object \(6 members of object TABLE; expect \{"keys":\["beta","gamma","delta","eps-ilon","dup"\]\}\)/);
  assert.match(apply(32, 33, 'list.js', 'object'), /mode: object \(2 members of array LIST; expect \{"length":2\}\)/);
  const main = fs.readFileSync(entry, 'utf8');
  assert.match(main, /\n {2}static \{ srv\.\$attach\(this, 'main\/methods'\); \} \/\/ @a4-members main\/methods\n/);
  assert.match(main, /\n {2}\.\.\.srv\.\$members\('main\/table'\), \/\/ @a4-members main\/table\n {2}zeta: helper\(4\),\n/);
  assert.match(main, /\n {2}\.\.\.srv\.\$members\('main\/list'\), \/\/ @a4-members main\/list\n/);
  const methods = fs.readFileSync(path.join(cwd, 'main', 'methods.js'), 'utf8');
  assert.match(methods, /^\/\/ @a4-section main\/methods mode=class /);
  assert.match(methods, /srv\.\$members\(\(\) => class a4\$Members \{\n\/\/ @a4-prelude-end\n {2}\/\/ moved run begins/);
  assert.match(methods, /hits = v; \}/, 'the moved methods read module state through mirrors');
  assert.deepEqual(observe(entry), expected);
  assert.equal(readVirtualSource(entry), ENTRY);
  assert.equal(cli(['rebuild', entry, '--check'], cwd).status, 0);
  for (const id of ['main/list', 'main/methods', 'main/table']) assert.equal(cli(['unsplit', entry, '--id', id], cwd).status, 0);
  assert.equal(fs.readFileSync(entry, 'utf8'), ENTRY);
});

test('the generated key check fires at load when a section drifts from its expectation', () => {
  const entry = fixture('drift', ENTRY);
  const cwd = path.dirname(entry);
  assert.equal(cli(['apply', entry, '--from', '23', '--to', '28', '--out', path.join(cwd, 't.js'), '--mode', 'object'], cwd).status, 0);
  const t = path.join(cwd, 't.js');
  fs.writeFileSync(t, fs.readFileSync(t, 'utf8').replace("  beta: helper(2),\n", "  beta: helper(2),\n  extra: 1,\n"));
  const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(entry)})`], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /member section t produced keys .*"extra".*run tools\/split-section\.js rebuild/);
  assert.equal(cli(['rebuild', entry, '--check'], cwd).status, 1, 'a hand edit to the section is stale until rebuild');
  assert.equal(cli(['rebuild', entry], cwd).status, 0);
  assert.equal(spawnSync(process.execPath, ['-e', `require(${JSON.stringify(entry)})`], { encoding: 'utf8' }).status, 0);
});

function refusal(text, from, to, mode) {
  const entryAbs = path.join(dir, 'virtual-main.js');
  try {
    const files = generate(analyze({ vText: text, entryAbs, sections: [{ id: 's', file: path.join(dir, 's.js'), from, to, mode }], moduleLinkAbs: MODULE_LINK }));
    return verifyRoundTrip(files, entryAbs, text);
  } catch (error) {
    if (error instanceof SplitError) return error.message;
    throw error;
  }
}

test('class mode refusals', () => {
  const cls = (body) => `class A extends B {\n  keep() {}\n${body}\n  tail() {}\n}\n`;
  assert.equal(refusal(cls('  a() { return 1; }\n  static b() {}'), 3, 4, 'class'), null);
  assert.match(refusal(cls('  constructor() { super(); }'), 3, 3, 'class'), /the constructor stays in the entry/);
  assert.match(refusal(cls('  a() { return super.a(); }'), 3, 3, 'class'), /`super` in a moved member/);
  assert.match(refusal(cls('  a() { return this.#p; }\n  #p = 1;'), 3, 3, 'class'), /#private name `#p`/);
  assert.match(refusal(cls('  x = () => this.y;'), 3, 3, 'class'), /class field `x`/);
  assert.match(refusal(cls('  static { init(); }'), 3, 3, 'class'), /static block/);
  assert.match(refusal(cls('  [key]() {}'), 3, 3, 'class'), /computed method key/);
  assert.match(refusal(cls('  0() {}'), 3, 3, 'class'), /integer-like method key/);
  assert.match(refusal(cls('  keep() {}'), 3, 3, 'class'), /`keep` is defined both inside and outside/);
  assert.match(refusal(cls('  get v() { return 1; }\n  set v(x) {}'), 3, 3, 'class'), /`v` is defined both inside and outside/);
  assert.match(refusal('class A {\n  static s = f();\n  a() {}\n}\n', 3, 3, 'class'), /static field before the moved run/);
  assert.match(refusal('class A {\n  a() { return A.name; }\n  static s = f();\n}\n', 2, 2, 'class'), /static field after the moved run/);
  assert.match(refusal('class A {\n  a() { return A.name; }\n  static { A.log = new A().a(); }\n}\n', 2, 2, 'class'), /static block after the moved run/);
  assert.equal(refusal('class A {\n  a() {}\n  static n = 1;\n}\n', 2, 2, 'class'), null);
  assert.match(refusal('class A {\n  a() {}\n  [Symbol.iterator]() {}\n}\n', 2, 2, 'class'), /computed method after the moved run/);
  assert.match(refusal('class A {\n  a() {\n  }\n}\n', 2, 2, 'class'), /cuts the member/);
  assert.match(refusal('class A { a() {}\n  b() {}\n}\n', 1, 1, 'class'), /strictly inside ONE top-level class|inside the braces/);
  assert.match(refusal('const A = class {\n  a() {}\n};\n', 2, 2, 'class'), /strictly inside ONE top-level class declaration/);
});

test('object / array mode refusals', () => {
  const obj = (body) => `const O = {\n  keep: 1,\n${body}\n  tail: 2,\n};\n`;
  assert.equal(refusal(obj('  a: f(),\n  b() { return this; },'), 3, 4, 'object'), null);
  assert.match(refusal(obj('  get g() { return 1; },'), 3, 3, 'object'), /getter `g`/);
  assert.match(refusal(obj('  ...other,'), 3, 3, 'object'), /spread `\.\.\.` in the moved run/);
  assert.match(refusal(obj('  __proto__: null,'), 3, 3, 'object'), /`__proto__` key/);
  assert.match(refusal(obj('  [k]: 1,'), 3, 3, 'object'), /computed key/);
  assert.match(refusal(obj('  7: 1,'), 3, 3, 'object'), /integer-like key `7`/);
  assert.match(refusal(obj('  keep: 3,'), 3, 3, 'object'), /duplicate key `keep`/);
  assert.match(refusal(obj('  a: () => this,'), 3, 3, 'object'), /`this` outside a function/);
  assert.match(refusal(obj('  a() { return super.x; },'), 3, 3, 'object'), /`super` in a moved member/);
  assert.match(refusal('const O = {\n  a: 1\n  , b: 2,\n};\n', 2, 2, 'object'), /`,` after the last moved entry must be inside the range/);
  assert.match(refusal('const O = {\n  a: [\n    1],\n  b: 2,\n};\n', 2, 2, 'object'), /cuts the member/);
  assert.match(refusal('const L = [\n  1,\n  , 3,\n];\n', 2, 2, 'object'), /holes/);
  assert.match(refusal('const L = [\n  ...xs,\n  3,\n];\n', 2, 2, 'object'), /spread element/);
  assert.match(refusal('function f() {\n  return 1;\n}\n', 2, 2, 'object'), /needs a range strictly inside ONE top-level/);
  assert.match(refusal(obj('  m: module.exports,'), 3, 3, 'object'), /uses `module`/);
});

test('several member sections of one class keep the original own-key order (each re-appends only what the entry keeps)', () => {
  const text = "'use strict';\nclass K {\n  a() { return 1; }\n  b() { return 2; }\n  c() { return 3; }\n  d() { return 4; }\n  static e() { return 5; }\n  f() { return 6; }\n  static g() { return 7; }\n}\nmodule.exports = { K };\n";
  const entry = fixture('multi', text);
  const cwd = path.dirname(entry);
  const keys = () => {
    const r = spawnSync(process.execPath, ['-e', `const { K } = require(${JSON.stringify(entry)}); console.log(JSON.stringify([Reflect.ownKeys(K.prototype), Reflect.ownKeys(K), new K().b() + new K().f() + K.e() + K.g()]))`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const expected = keys();
  for (const [from, to, out] of [[7, 8, 'y.js'], [4, 5, 'x.js'], [3, 3, 'w.js']]) {
    const r = cli(['apply', entry, '--from', String(from), '--to', String(to), '--out', path.join(cwd, out), '--mode', 'class'], cwd);
    assert.equal(r.status, 0, r.stderr + r.stdout);
  }
  assert.equal(keys(), expected);
  assert.equal(readVirtualSource(entry), text);
});

test('writeVirtual (generators owning a split file) re-splits member sections by member index', () => {
  const rows = (ids) => ids.map(i => `  // row ${i}\n  { id: "${i}" },`).join('\n');
  const text = (ids) => `'use strict';\nconst ROWS = [\n${rows(ids)}\n];\nmodule.exports = { ROWS };\n`;
  const entry = fixture('regen', text(['a', 'b', 'c', 'd', 'e', 'f']));
  const cwd = path.dirname(entry);
  assert.equal(cli(['apply', entry, '--from', '5', '--to', '10', '--out', path.join(cwd, 'rows.js'), '--mode', 'object'], cwd).status, 0); // rows b..d
  const { writeVirtual } = require('../tools/split-section');
  const next = text(['a', 'a2', 'b', 'c', 'd', 'e', 'f', 'g']);
  writeVirtual(entry, next, { moduleLink: MODULE_LINK });
  assert.equal(readVirtualSource(entry), next);
  assert.match(fs.readFileSync(path.join(cwd, 'rows.js'), 'utf8'), /\{ id: "a2" \},\n {2}\/\/ row b\n {2}\{ id: "b" \},\n {2}\/\/ row c\n {2}\{ id: "c" \},\n\/\/ @a4-epilogue-begin/, 'same member indexes (2nd..4th)');
  const r = spawnSync(process.execPath, ['-e', `console.log(require(${JSON.stringify(entry)}).ROWS.map(r => r.id).join(''))`], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'aa2bcdefg', r.stderr);
  assert.equal(cli(['rebuild', entry, '--check'], cwd).status, 0);
});
