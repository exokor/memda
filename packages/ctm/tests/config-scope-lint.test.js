'use strict';

// Meta test: tools/config-scope-lint.js must fail on an undeclared key, a stale
// declaration, an admin key declared pool, a secret registry key and a non-pool registry row — and
// pass on the real tree.
//
// Two seams, both inside this package's own files:
//
//   * Plants a literal in a REAL FIXTURE TREE — a fresh mkdtemp'd directory (never a write
//     inside the repo), `git init`ed because the kv enumeration lists files through `git ls-files`.
//     The `git` spawn lives in tests/helpers/git-repo-fixture.js: a spawn call in THIS file would
//     classify it integration (tools/classify-test-tier.js) and tools/tier-placement-lint.js would then
//     fail it as mis-placed in the unit tier.
//   * The declaration-shape checks ((b) stale, (c)+(d), (e), (f)) inject their table through the
//     lint's exported `run({ root, modules })` seam. The lint loads its four tree-resident modules
//     through LITERAL specifiers of its own tree (a `--root`-derived specifier is a site the
//     require-graph ratchet refuses, and the declaration channel for such a site — tests/dynamic-
//     requires.json — is outside this change's file set), so `--root` narrows what is SCANNED,
//     not which declarations are read; see the lint's header. Injecting the patched table is the
//     equivalent proof and keeps every assertions' subject the real check code in checkFailures().
//
// The lint is driven through its exported `lint(argv)`/`run(...)` API rather than spawned, so the real
// CLI shape (exit code, stdout/stderr) is exercised in-process; the CLI itself is `lint()` plus a
// process.exit, and both cases are separately confirmed from the shell against the real tree.
//
// No process.env is touched at module scope; every fixture lives under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { gitIn } = require('./helpers/git-repo-fixture');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const lintMod = require('../../../tools/config-scope-lint.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CTM_DIR = projectDirs().ctm; // the older single-package layout in the tools tree, 'packages/ctm' in the export
const PUBLIC_INDEX = path.join(CTM_DIR, 'public', 'index.html');

const madeDirs = [];

test.after(() => {
  for (const dir of madeDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* REPORT: best-effort temp cleanup */
    }
  }
  madeDirs.length = 0;
});

/** A minimal fixture tree under os.tmpdir(): `files` are repo-relative path → content. */
function makeFixture({ files = {}, gitInit = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-config-scope-'));
  madeDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content);
  }
  if (gitInit) gitIn(dir)('init', '-q');
  return dir;
}

/** The real modules with a declaration table patched (the table-reading checks (b)..(e) see it). */
function withDeclarations(extra) {
  const modules = lintMod.loadModules();
  return { ...modules, scope: { ...modules.scope, DECLARATIONS: { ...modules.scope.DECLARATIONS, ...extra } } };
}

/** The real modules with a different v1 registry (the (f) check iterates registry.poolKeys()). */
function withRegistry(poolKeys) {
  const modules = lintMod.loadModules();
  return { ...modules, registry: { ...modules.registry, poolKeys: () => poolKeys } };
}

const scan = (dir) => lintMod.lint(['--root', dir]);
const structured = (dir, modules) => lintMod.run({ root: dir, modules });
const groupLines = (result, id) => {
  const group = result.failures.find((entry) => entry.id === id);
  return group ? group.lines : [];
};

test('the real tree passes with a per-scope summary', () => {
  const r = lintMod.lint([]); // default root = the bin file's repository root
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^\[config-scope-lint\] ok — \d+ key\(s\): pool \d+, machine \d+, secret \d+ \(/);
  const byFlag = lintMod.lint(['--root', REPO_ROOT]);
  assert.equal(byFlag.code, 0, byFlag.stderr);
  assert.equal(byFlag.stdout, r.stdout);
});

test('a planted ui_ literal fails (a) naming its file:line; a NOT_KEYS literal does not', () => {
  const dir = makeFixture({
    files: {
      [PUBLIC_INDEX]: "const a = 1;\nconst x = 'ui_new_thing';\nconst y = 'ui_unknown';\n",
      [path.join(CTM_DIR, 'public', 'app.js')]: '// const hidden = "ui_commented_out";\n',
    },
  });
  const r = scan(dir);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /\(a\) 1 key\(s\) would travel as pool with no declaration:/);
  assert.ok(
    r.stderr.includes(`ctm.ui.new_thing  ${CTM_DIR}/public/index.html:2`),
    `expected the key with its file:line, got:\n${r.stderr}`,
  );
  assert.equal(groupLines(structured(dir), 'a').length, 1);
  // `ui_unknown` is a NOT_KEYS value and `ui_commented_out` sits in a comment: neither is a key.
  assert.ok(!r.stderr.includes('ctm.ui.unknown'), 'ui_unknown is a value, not a key');
  assert.ok(!r.stderr.includes('commented_out'), 'a commented-out literal is not a key');
});

test('probe: the bare object-property and savePref()/savePrefs() shapes are enumerated too', () => {
  const dir = makeFixture({
    files: {
      // The three real writer shapes, verbatim: savePref takes the raw key (the function prefixes
      // `ui_`), savePrefs an object of raw keys, and a bare request body a `ui_<key>:` property.
      [path.join(CTM_DIR, 'public', 'w.js')]:
        "savePref('bare_one', true);\n" +
        'savePrefs({ bare_two: 1 });\n' +
        "fetch('/settings', { body: JSON.stringify({ ui_bare_three: 1 }) });\n",
    },
  });
  const result = structured(dir);
  const lines = groupLines(result, 'a').join('\n');
  for (const key of ['ctm.ui.bare_one', 'ctm.ui.bare_two', 'ctm.ui.bare_three']) {
    assert.ok(lines.includes(key), `expected ${key} in (a), got:\n${lines}`);
  }
});

test('(b) a declaration whose key is not enumerated is stale and fails', () => {
  const result = structured(REPO_ROOT, withDeclarations({
    'ctm.setting.__planted_stale__': { scope: 'machine', why: 'planted by the test' },
  }));
  assert.equal(result.code, 1);
  assert.ok(groupLines(result, 'b').includes('ctm.setting.__planted_stale__'), 'the stale row must be named');
});

test('declaring trusted_repo_roots pool fails (c) and (d)', () => {
  const result = structured(REPO_ROOT, withDeclarations({
    'ctm.setting.trusted_repo_roots': { scope: 'pool', why: 'planted by the test' },
  }));
  assert.equal(result.code, 1);
  assert.ok(groupLines(result, 'c').includes('ctm.setting.trusted_repo_roots'), 'MACHINE_FACT_RE (`_roots`) must trip (c)');
  assert.ok(groupLines(result, 'd').includes('ctm.setting.trusted_repo_roots'), 'an ADMIN_SETTING_KEYS key must trip (d)');
});

test('(e) a registry key declared secret fails', () => {
  const result = structured(REPO_ROOT, withDeclarations({
    'ctm.ui.theme_mode': { scope: 'secret', why: 'planted by the test' },
  }));
  assert.equal(result.code, 1);
  assert.ok(groupLines(result, 'e').includes('ctm.ui.theme_mode'), 'a secret registry key must trip (e)');
});

test('(f) a v1-registry row whose scopeOf is not pool fails', () => {
  const result = structured(REPO_ROOT, withRegistry([
    { key: 'ctm.setting.trusted_repo_roots', adapter: 'ctmSetting', arg: 'trusted_repo_roots' },
    ...lintMod.loadModules().registry.poolKeys(),
  ]));
  assert.equal(result.code, 1);
  assert.ok(
    groupLines(result, 'f').includes('ctm.setting.trusted_repo_roots → ctm.setting.trusted_repo_roots (machine)'),
    `expected the registry row in (f), got: ${JSON.stringify(groupLines(result, 'f'))}`,
  );
});

test('source (4) — an undeclared setSetting() prefix head fails (a) with key + file:line; declared/internal heads do not', () => {
  const dir = makeFixture({
    files: {
      [path.join(CTM_DIR, 'lib', 'w.js')]:
        "db.setSetting('newfam_' + id, x);\n" +
        "db.setSetting('backup_retention_days', v);\n" +
        "db.setSetting('queue_draft_' + id, v);\n" +
        'db.setSetting(`memda_draft_${id}`, v);\n' +
        "const KEY = 'usage_limit.account_label.';\ndb.setSetting(KEY + id, v);\n" +
        'db.setSetting(SOME_IMPORTED_KEY, v);\n',
    },
  });
  const r = scan(dir);
  assert.equal(r.code, 1, r.stderr);
  const lines = groupLines(structured(dir), 'a').join('\n');
  assert.ok(
    lines.includes(`ctm.setting.newfam_  ${CTM_DIR}/lib/w.js:1`),
    `expected ctm.setting.newfam_ with its file:line, got:\n${lines}`,
  );
  // A DECLARED pool key, the two internal per-session families, and a declared family head never trip (a).
  for (const key of ['ctm.setting.backup_retention_days', 'ctm.setting.queue_draft_', 'ctm.setting.memda_draft_', 'ctm.setting.usage_limit.account_label.']) {
    assert.ok(!lines.includes(key), `${key} must not trip (a), got:\n${lines}`);
  }
  // An indirect key (a variable from another module) is not seen — the documented limit of source (4).
  assert.ok(!lines.includes('some_imported_key'), `an indirect key is not enumerated, got:\n${lines}`);
});

test('a --root that is not a git work tree exits 2 (the kv enumeration cannot run)', () => {
  const dir = makeFixture({ gitInit: false });
  const r = scan(dir);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, '');
  assert.ok(r.stderr.includes('kv scan failed under'), r.stderr);
});

test('a fixture tree with no undeclared key is not a false failure for (a), (c) or (f)', () => {
  const dir = makeFixture({ files: { [PUBLIC_INDEX]: '<html><body>clean</body></html>\n' } });
  const result = structured(dir);
  assert.equal(result.code, 1, 'only (b) fires: the fixture enumerates a slice of the real tree');
  assert.deepEqual(groupLines(result, 'a'), []);
  assert.deepEqual(groupLines(result, 'c'), []);
  assert.deepEqual(groupLines(result, 'f'), []);
  // (b) is expected here — the fixture enumerates only its own files, so most real declarations are
  // "stale" by construction. That is the fixture's cut, not a defect under test.
  assert.ok(groupLines(result, 'b').length > 0);
});

test('maskComments keeps columns/line numbers and does not hide a real literal on a code line', () => {
  const masked = lintMod.maskComments("const a = 'ui_kept'; // 'ui_dropped'\n/* 'ui_blocked' */\n");
  assert.equal(masked.split('\n')[0].length, "const a = 'ui_kept'; // 'ui_dropped'".length);
  assert.ok(masked.includes("'ui_kept'"), 'a literal before a comment survives');
  assert.ok(!masked.includes('ui_dropped'), 'a line comment is masked');
  assert.ok(!masked.includes('ui_blocked'), 'a block comment is masked');
  assert.equal(masked.split('\n')[0].indexOf("'ui_kept'"), "const a = 'ui_kept';".indexOf("'ui_kept'"));
});

test('the exported CLI surface is exactly the documented option set', () => {
  assert.deepEqual(lintMod.parseArgs([]), { root: REPO_ROOT });
  assert.deepEqual(lintMod.parseArgs(['--root', '/tmp/x']), { root: '/tmp/x' });
  assert.deepEqual(lintMod.parseArgs(['--root=/tmp/y']), { root: '/tmp/y' });
  assert.equal(typeof lintMod.lint, 'function');
  assert.equal(typeof lintMod.run, 'function');
  assert.equal(typeof lintMod.scanSettingWriters, 'function', 'source (4) is exported for the test');
});
