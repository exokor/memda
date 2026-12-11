'use strict';
// @test-inputs: ../tools/logical-source/

// Item 3 (OSS export): the feature-manifest generator used to write a
// HARD-CODED `require('../../bin/lib-feature-registry-core')` into every
// manifest it renders. That specifier is only true in this checkout: the OSS
// export moves `tools/` -> `tools/` and `packages/ctm/` -> `packages/ctm/`,
// so the generated `packages/ctm/lib/feature-manifest.js` resolved
// `packages/bin/lib-feature-registry-core` and the destination's feature-manifest
// lint died with `Cannot find module '../../bin/lib-feature-registry-core'`.
//
// The registry core always ships NEXT TO the generator (`tools/` here, `tools/`
// in the export), so the specifier is now DERIVED from the manifest's own
// location. These tests pin both layouts:
//   1. this tree: the specifier resolves to the real core (and, in this checkout,
//      is byte-equal to what the committed manifests already require); and
//   2. a fixture tree in the export layout, where the generator is copied to
//      `<fixture>/tools/generate-feature-manifest.js` -- proving the specifier
//      follows the SCRIPT's own directory, not a hard-coded one.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
// The generator's own relative require of the mask library, resolved from THIS file: `tools/lib/lint-mask.js`
// here, `tools/lib/lint-mask.js` in the OSS export, where the copied script (at `tools/`) reaches it
// as `./lib/lint-mask` instead. The fixture below lays the stub out where the copied script looks.
const LINT_MASK_REL = path.relative(ROOT, require.resolve('../tools/lib/lint-mask.js'));
const { manifestRequireSpecifier, renderManifestFile, PROJECTS, OVERLAY_BY_PROJECT, overlayRequireSpecifier, run } = require('../tools/generate-feature-manifest');
const OVERRIDES = require('../tools/lib-feature-manifest-overrides.js');
const { workspaceDirectories, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
const { planSlug } = require('../tools/logical-source.js');
const { binDirName, binScript, BIN_DIR_CANDIDATES } = require('../packages/shared/repo-root');
const CORE = require.resolve('../tools/lib-feature-registry-core');
const resolvesToCore = (manifestPath, specifier) => path.resolve(path.dirname(manifestPath), `${specifier}.js`) === CORE;
// The directory this tree keeps its entry scripts in ('bin' here, 'tools' in the OSS export). A
// fixture that copies a script lays it out under the same name, so the copy finds its siblings where
// the copied code looks for them -- never a literal directory name (packages/shared/repo-root.js probes it).
const BIN_DIR = binDirName(__dirname);
// The export's own spellings, for the export-shaped fixture below, read off the same resolvers: the
// LAST bin-dir candidate is the name the export gives this tree's bin dir in either tree, and a
// project's workspace-directory spelling is the layout table's own `packages/<pkg>` key.
const EXPORT_BIN_DIR = BIN_DIR_CANDIDATES[BIN_DIR_CANDIDATES.length - 1];
const workspaceDir = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
const EXPORT_CTM_DIR = workspaceDir(NAME_TO_PROJECT.get('@memda/ctm'));
const EXPORT_AGENT_DIR = workspaceDir(NAME_TO_PROJECT.get('@memda/agent'));

// ── split manifests ──────────────────────────────────────────────────────────────────────────
//
// The generated manifest can be SPLIT, and then the file on disk is only a fragment of it: this
// checkout splits through the split machinery (tools/split-file.js + tools/logical-source.js, manifest
// under lint/split-manifests/, statements in the emitted parts), the OSS export through its A4
// sections (tools/split-section.js + tools/lib/a4-virtual.js, the entry wrapped in an
// `// @a4-link-begin` block). Reading the entry alone loses every declaration that moved into a
// section; rewriting the entry alone COLLAPSES the split -- the first real re-sync measured
// -2216 lines in the destination's packages/ctm/lib/feature-manifest.js, every member entry gone.
//
// Both hooks are PROBED by the module specifier that is the same in both layouts
// (`./split-section.js` next to the script, `./lib/a4-virtual.js` under it), so each is exercised
// here by a fixture carrying the probe target beside a copy of the generator. The fixtures are
// temp trees; nothing below writes into the checkout.

// The generator and the two modules it requires at load time, by name: the source is read through
// packages/shared/repo-root.js's bin resolver and laid out in the fixture under this tree's own bin
// directory name.
const GENERATOR_FILES = ['generate-feature-manifest.js', 'lib-repo-layout.js', 'logical-source.js', 'logical-source', 'lib-feature-manifest-overrides.js'];

const MANIFEST_ENTRY_REL = 'packages/ctm/lib/feature-manifest.js';
const MANIFEST_PART_REL = 'packages/ctm/lib/feature-manifest/parts/01-decls.js';
// The slug tools/logical-source.js spells for an entry: `/` -> `-`, extension dropped. DERIVED from
// the entry the fixture lays down, never written down: the export moves the entry to
// `packages/ctm/lib/feature-manifest.js`, so its manifest is `packages-ctm-lib-feature-manifest.json`
// there -- the destination renames the ledger files it ships to match.
const MANIFEST_SLUG = planSlug(MANIFEST_ENTRY_REL);

// The moved part's two statements, in the shape the splitter emits: line numbers here are what
// the plan below records, and the declaration line is the shape renderManifestFile renders (one
// line, JSON strings) -- which is also the shape loadExisting()'s parser reads.
const PART_LINES = [
  'FEATURES.push({',
  '  id: "ctm_moved_into_part",',
  '  env: "CTM_MOVED_INTO_PART",',
  '});',
  '',
  "if (process.env.CTM_MOVED_INTO_PART !== '0') {",
  '  FEATURES.push({ id: "ctm_moved_into_part", env: "CTM_MOVED_INTO_PART", owner: "ctm-split-owner", stage: "stable", defaultOn: true, since: "2026-01-02" });',
  '}',
  '',
];

function writeTree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
}

// A tools-shaped tree (the generator under tools/, the projects at the root -- `packages/ctm`
// is what the layout resolver names the CTM project here) carrying a copy of the generator with
// its two split hooks stubbed out on demand. `probe` runs one script against it in a child process,
// which is the only way to make the copied module resolve its own `__dirname` and repository root.
function splitFixture(t, { a4 = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'feature-manifest-split-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const name of GENERATOR_FILES) {
    const dest = path.join(root, BIN_DIR, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(binScript(name, __dirname), dest, { recursive: true });
  }
  // Both are required by the generator at load time and neither is under test here: the file walk
  // and the comment/code mask.
  writeTree(root, {
    'tools/lib/lint-mask.js': 'module.exports = { maskNonCode: (s) => s };\n',
    [`${BIN_DIR}/flag-lint.js`]: 'module.exports = { collectFiles: () => [], loadConfig: () => ({ roots: [], exclude: [] }) };\n',
  });
  // The generator resolves BOTH project directories at module load, so a tree carrying neither
  // would crash before any assertion; only the CTM one matters to these fixtures.
  fs.mkdirSync(path.join(root, 'memda', 'lib'), { recursive: true });

  if (a4) {
    // The export's split hooks, stubbed: the writer records the delegation, the reader hands back
    // text this test can recognise per file (and names the files a lint must not scan physically).
    writeTree(root, {
      [`${BIN_DIR}/split-section.js`]: [
        "'use strict';",
        "const fs = require('node:fs');",
        'module.exports = {',
        '  writeVirtual(file, content) {',
        "    fs.appendFileSync('splitter-calls.json', `${JSON.stringify({ file, bytes: content.length })}\\n`);",
        "    fs.writeFileSync(file, '// merged through the section splitter\\n');",
        '  },',
        '};',
        '',
      ].join('\n'),
      [`${BIN_DIR}/lib/a4-virtual.js`]: [
        "'use strict';",
        "const path = require('node:path');",
        'module.exports = {',
        '  readVirtualSource: (file) => `// virtual ${path.basename(file)}\\n` + \'process.env.CTM_IN_LINK_SECTION;\' + "\\n",',
        '  readLintSource: (file) => `// lint view of ${path.basename(file)}\\n` + \'process.env.CTM_FROM_LINT_SOURCE;\' + "\\n",',
        '  isLinkSectionFile: (file) => /part-\\d+\\.js$/.test(file),',
        '};',
        '',
      ].join('\n'),
    });
    writeTree(root, { [`${MANIFEST_ENTRY_REL}`]: "'use strict';\nmodule.exports = { FEATURES: [] };\n" });
    return { root, probe: (code) => spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8' }) };
  }

  writeTree(root, {
    // The pre-split program, reconstructed from the plan: the entry is only a loader and the two
    // declarations live in a part whose own bytes are NOT the manifest.
    [MANIFEST_ENTRY_REL]: "'use strict';\nmodule.exports = require('./feature-manifest/state.js');\n",
    'packages/ctm/lib/feature-manifest/state.js': "'use strict';\nmodule.exports = { FEATURES: [] };\n",
    [MANIFEST_PART_REL]: `${PART_LINES.join('\n')}`,
    // Manifest + plan of record (tools/split-file.js writes the same two shapes); paths are
    // repo-root-relative and posix. Two top-level statements in the part, at their original lines.
    [`lint/split-manifests/${MANIFEST_SLUG}.json`]: `${JSON.stringify({
      version: 1,
      entry: MANIFEST_ENTRY_REL,
      kind: 'cjs',
      planSha256: '0'.repeat(64),
      state: 'packages/ctm/lib/feature-manifest/state.js',
      files: [MANIFEST_ENTRY_REL, 'packages/ctm/lib/feature-manifest/state.js', MANIFEST_PART_REL],
      names: {},
      splices: [],
    }, null, 2)}\n`,
    [`lint/split-plans/${MANIFEST_SLUG}.json`]: `${JSON.stringify({
      kind: 'cjs',
      layout: { dir: 'packages/ctm/lib/feature-manifest', parts: 'parts', init: 'init', state: 'state.js' },
      state: { pure: [], bound: [], mutable: [], kinds: {} },
      parts: [{ id: '01-decls', alias: 'p01', names: [], ranges: [[1, 4], [4, 8]] }],
      init: [],
    }, null, 2)}\n`,
  });
  // The logical read parses the parts with acorn; the fixture has no install of its own, so it
  // borrows this checkout's. Without it the reader falls back to the parts' load order, which
  // still carries the moved declaration -- the assertions below hold either way.
  const acorn = path.join(ROOT, 'node_modules', 'acorn');
  if (fs.existsSync(acorn)) {
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    fs.symlinkSync(acorn, path.join(root, 'node_modules', 'acorn'), 'dir');
  }
  return { root, probe: (code) => spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8' }) };
}

test('split manifest: the logical text is read, so a declaration that moved into a part is not lost', (t) => {
  const { probe } = splitFixture(t);
  const probed = probe(`
    const fs = require('node:fs');
    const g = require('./${BIN_DIR}/generate-feature-manifest.js');
    const entry = require('node:path').resolve(${JSON.stringify(MANIFEST_ENTRY_REL)});
    const part = require('node:path').resolve(${JSON.stringify(MANIFEST_PART_REL)});
    // The project prefix is the FIXTURE tree's own CTM directory (the generator resolves it at load
    // through the layout table, never a literal here), and the manifest lookup below keys on
    // exactly that spelling.
    const occurrences = g.scanOccurrences(new Map([['lib/feature-manifest.js', entry], ['lib/feature-manifest/parts/01-decls.js', part]]), g.PROJECTS.ctm.dir);
    process.stdout.write(JSON.stringify({
      entryBytes: fs.readFileSync(entry, 'utf8'),
      logical: g.readManifestText(entry),
      existing: [...g.loadExisting(entry).entries()],
      sites: [...occurrences.entries()].map(([name, occs]) => [name, occs.map((o) => o.file)]),
    }));
  `);
  assert.equal(probed.status, 0, probed.stderr);
  const out = JSON.parse(probed.stdout);

  // The file on disk is only a fragment: the entry never mentions the moved declaration.
  assert.doesNotMatch(out.entryBytes, /CTM_MOVED_INTO_PART/);
  assert.match(out.logical, /process\.env\.CTM_MOVED_INTO_PART/, 'readManifestText must return the logical source, not the entry bytes');
  assert.match(out.logical, /env: "CTM_MOVED_INTO_PART"/);
  // ...so a regeneration keeps the moved entry's real since/owner instead of re-stamping it.
  assert.deepEqual(out.existing, [['CTM_MOVED_INTO_PART', { since: '2026-01-02', owner: 'ctm-split-owner' }]]);
  // And the named occurrence is the ENTRY's (its pre-split coordinate), counted once: the part the
  // split emitted out of it is not scanned a second time.
  assert.deepEqual(out.sites, [['CTM_MOVED_INTO_PART', ['lib/feature-manifest.js']]]);
});

test('split manifest: writing it back with no section splitter refuses instead of collapsing the split', (t) => {
  const { root, probe } = splitFixture(t);
  const probed = probe(`
    const fs = require('node:fs');
    const g = require('./${BIN_DIR}/generate-feature-manifest.js');
    const entry = require('node:path').resolve(${JSON.stringify(MANIFEST_ENTRY_REL)});
    const out = { splitter: g.sectionSplitter(), reader: g.virtualSourceReader() };
    try { out.wrote = g.writeManifestText(entry, '// REGENERATED\\n'); } catch (error) { out.refused = error.message; }
    out.after = fs.readFileSync(entry, 'utf8');
    process.stdout.write(JSON.stringify(out));
  `);
  assert.equal(probed.status, 0, probed.stderr);
  const out = JSON.parse(probed.stdout);

  assert.equal(out.splitter, null, 'this tree carries no A4 section splitter');
  assert.equal(out.reader, null, 'this tree carries no A4 virtual-source reader');
  assert.equal(out.wrote, undefined);
  // The message names the entry by its repository-relative path and its manifest by that path's slug,
  // so both are the fixture tree's own spellings (the export leads with `packages/ctm/...`).
  assert.equal(out.refused,
    `${MANIFEST_ENTRY_REL} is a split entry `
    + `(lint/split-manifests/${MANIFEST_SLUG}.json) with no section splitter next to this script; `
    + 'regenerate it through the splitter, or unsplit it first');
  assert.equal(out.after, fs.readFileSync(path.join(root, MANIFEST_ENTRY_REL), 'utf8'), 'the refusal must leave the entry untouched');
  assert.ok(fs.existsSync(path.join(root, 'lint', 'split-manifests', `${MANIFEST_SLUG}.json`)), 'the refusal names the manifest that is really there');
  assert.ok(fs.existsSync(path.join(root, MANIFEST_PART_REL)), 'the refusal must leave the emitted part in place');
});

test('split manifest (A4): the export writes through its section splitter and scans entries through the virtual reader', (t) => {
  const { root, probe } = splitFixture(t, { a4: true });
  const probed = probe(`
    const fs = require('node:fs');
    const g = require('./${BIN_DIR}/generate-feature-manifest.js');
    const path = require('node:path');
    const entry = path.resolve(${JSON.stringify(MANIFEST_ENTRY_REL)});
    // The two sibling files are named through the fixture tree's own CTM directory, the same spelling
    // scanOccurrences is given below, so the three keys agree with the entry in either layout.
    const ctm = g.PROJECTS.ctm.dir;
    const files = new Map([
      ['lib/feature-manifest.js', entry],
      ['lib/feature-manifest/part-01.js', path.resolve(ctm, 'lib/feature-manifest/part-01.js')],
      ['lib/other.js', path.resolve(ctm, 'lib/other.js')],
    ]);
    const out = { wrote: g.writeManifestText(entry, '// REGENERATED\\n') };
    out.entry = fs.readFileSync(entry, 'utf8');
    out.calls = fs.readFileSync('splitter-calls.json', 'utf8').trim().split('\\n').map((l) => JSON.parse(l));
    out.sites = [...g.scanOccurrences(files, ctm).entries()].map(([name, occs]) => [name, occs.map((o) => o.file).sort()]);
    process.stdout.write(JSON.stringify(out));
  `);
  assert.equal(probed.status, 0, probed.stderr);
  const out = JSON.parse(probed.stdout);

  assert.equal(out.wrote, 'sections', 'the writer must delegate to the section splitter');
  assert.match(out.entry, /merged through the section splitter/);
  assert.equal(out.calls.length, 1);
  assert.equal(out.calls[0].file, path.join(root, MANIFEST_ENTRY_REL));
  assert.equal(out.calls[0].bytes, '// REGENERATED\n'.length);

  // The entry is scanned through readLintSource and the section file it links is skipped (its code
  // is already part of the entry's virtual text), so each read is counted exactly once.
  assert.deepEqual(out.sites, [['CTM_FROM_LINT_SOURCE', ['lib/feature-manifest.js', 'lib/other.js']]]);
});

test('this tree: each project manifest\'s specifier resolves to the real registry core', () => {
  for (const project of [PROJECTS.ctm, PROJECTS.memda]) {
    const specifier = manifestRequireSpecifier(project.manifestOut);
    assert.ok(resolvesToCore(project.manifestOut, specifier), `${project.manifestOut} -> ${specifier}`);
    assert.ok(specifier.startsWith('.') && !specifier.includes('\\'), specifier);
  }
  // The committed manifests carry exactly that line, so a `--write` never rewrites it. Only in a
  // tree that does not declare workspaces: the OSS export's committed manifests are transform
  // products (a path-mapped copy of this checkout's line), regenerated by the destination itself.
  if (workspaceDirectories(ROOT).declared) return;
  for (const project of [PROJECTS.ctm, PROJECTS.memda]) {
    const source = fs.readFileSync(project.manifestOut, 'utf8');
    const line = source.split('\n').find((l) => l.includes('lib-feature-registry-core'));
    assert.equal(line, `const { registerFeature } = require('${manifestRequireSpecifier(project.manifestOut)}');`);
  }
});

test('rendered manifests require the specifier computed for their own path', () => {
  const manifestPath = PROJECTS.ctm.manifestOut;
  const rendered = renderManifestFile(PROJECTS.ctm.label, [], [], manifestPath);
  const line = rendered.split('\n').find((l) => l.includes('lib-feature-registry-core'));
  assert.equal(line, `const { registerFeature } = require('${manifestRequireSpecifier(manifestPath)}');`);
});

// ── the flag-default overlay block ───────────────────────────────
//
// The committed memda manifest declares its flag-default overlay through packages/shared/overlays.js:
// it requires the reader, reads OWNER_DEFAULTS, exposes OWNER_OVERLAY_PRESENT, and flips each
// declared flag's defaultOn. That block was authored by hand; the generator must re-emit it
// exactly, or a `--write` silently drops it as hand-edit drift. Only the memda project carries an
// overlay today (ctm does not), so the block is emitted conditionally on the project key.
test('the memda manifest renders the overlay block and ctm does not', () => {
  assert.deepEqual(OVERLAY_BY_PROJECT, { ctm: null, memda: { name: 'feature-defaults' } });

  const memda = renderManifestFile(PROJECTS.memda.label, [], [], PROJECTS.memda.manifestOut, 'memda');
  const lines = memda.split('\n');
  assert.ok(lines.includes(`const { readOverlay } = require('${overlayRequireSpecifier(PROJECTS.memda.manifestOut)}');`),
    'requires the overlay reader from the manifest-relative specifier');
  assert.ok(lines.includes("const OWNER_DEFAULTS = readOverlay('feature-defaults');"), 'reads the feature-defaults overlay');
  assert.ok(lines.includes('const OWNER_OVERLAY_PRESENT = Object.keys(OWNER_DEFAULTS).length > 0;'));
  assert.ok(lines.includes('module.exports = { FEATURES, OWNER_OVERLAY_PRESENT };'));
  assert.ok(memda.includes('for (const [id, value] of Object.entries(OWNER_DEFAULTS))'), 'emits the default-flip loop');

  const ctm = renderManifestFile(PROJECTS.ctm.label, [], [], PROJECTS.ctm.manifestOut, 'ctm');
  assert.equal(ctm.includes('readOverlay'), false, 'ctm carries no overlay');
  assert.ok(ctm.split('\n').includes('module.exports = { FEATURES };'));

  // The specifier resolves to the real reader in THIS tree, and the file on disk is what it points
  // at -- so the emitted require is loadable, not a dangling path.
  const resolved = path.resolve(path.dirname(PROJECTS.memda.manifestOut), `${overlayRequireSpecifier(PROJECTS.memda.manifestOut)}.js`);
  assert.equal(resolved, require.resolve('../packages/shared/overlays.js'));
});

test('the renderer\'s overlay block is byte-identical to the committed memda manifest', () => {
  // The head block: the loader require through the `const FEATURES = [` opener. The tail block: the
  // closing `];` to EOF. Everything between them is the entry list, which depends on the source
  // scan -- these two regions are what the generator must not drift on.
  const region = (text, pick) => pick(text.split('\n'));
  const head = (lines) => lines.slice(lines.findIndex((l) => l.includes('lib-feature-registry-core')),
    lines.findIndex((l) => l === 'const FEATURES = [') + 1);
  const tail = (lines) => lines.slice(lines.lastIndexOf('];'));

  const rendered = renderManifestFile(PROJECTS.memda.label, [], [], PROJECTS.memda.manifestOut, 'memda');
  const committed = fs.readFileSync(PROJECTS.memda.manifestOut, 'utf8');

  // The head block carries the two loader requires, and a tree whose committed manifests are
  // transform PRODUCTS spells them the destination's way: the OSS export declares workspaces, and
  // its packages/agent/lib/feature-manifest.js requires the overlay reader by PACKAGE NAME
  // (`@memda/shared/overlays`) -- a cross-package edge the export hoists -- where the generator
  // computes the manifest-relative specifier. The byte comparison is therefore meaningful only
  // where the committed manifest is authored in this layout, exactly the rule the registry-core test
  // above applies by the same derived condition (the layout table's own `declared`). The tail block
  // below the entry list names no specifier and is compared in both layouts.
  if (!workspaceDirectories(ROOT).declared) {
    assert.deepEqual(region(rendered, head), region(committed, head), 'overlay head block');
  }
  assert.deepEqual(region(rendered, tail), region(committed, tail), 'overlay tail block');
});

test('export layout: a generator copied to tools/ requires ../../../tools/lib-feature-registry-core', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generate-feature-manifest-export-'));
  try {
    // Export-shaped fixture: scripts under tools/, manifests under packages/<pkg>/lib/. The root
    // manifest's `workspaces` is what makes the layout resolver read these two directories as the
    // CTM and agent projects (projectDirs), which the generator resolves at module load.
    fs.mkdirSync(path.join(root, EXPORT_BIN_DIR), { recursive: true });
    // The mask stub goes exactly where this tree resolves it (`tools/lib/` here, `tools/lib/` in the
    // OSS export), so the directory is derived from that resolved path, not spelled twice.
    fs.mkdirSync(path.dirname(path.join(root, LINT_MASK_REL)), { recursive: true });
    fs.mkdirSync(path.join(root, EXPORT_CTM_DIR, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(root, EXPORT_AGENT_DIR, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"memda","private":true,"workspaces":["packages/*"]}\n');
    fs.writeFileSync(path.join(root, EXPORT_CTM_DIR, 'package.json'), '{"name":"@memda/ctm","version":"0.0.0"}\n');
    fs.writeFileSync(path.join(root, EXPORT_AGENT_DIR, 'package.json'), '{"name":"@memda/agent","version":"0.0.0"}\n');
    fs.copyFileSync(binScript('generate-feature-manifest.js', __dirname), path.join(root, EXPORT_BIN_DIR, 'generate-feature-manifest.js'));
    // The generator's other module-load-time requires (`./lib-repo-layout.js` for the project
    // directories, `./logical-source.js` for a split manifest's logical read,
    // `./lib-feature-manifest-overrides.js` for the force-lists, `../tools/lib/lint-mask`) must resolve
    // beside the copy -- only the specifier under test is computed from __dirname.
    fs.copyFileSync(binScript('lib-repo-layout.js', __dirname), path.join(root, EXPORT_BIN_DIR, 'lib-repo-layout.js'));
    fs.copyFileSync(binScript('logical-source.js', __dirname), path.join(root, EXPORT_BIN_DIR, 'logical-source.js'));
    fs.cpSync(binScript('logical-source', __dirname), path.join(root, EXPORT_BIN_DIR, 'logical-source'), { recursive: true });
    fs.copyFileSync(binScript('lib-feature-manifest-overrides.js', __dirname), path.join(root, EXPORT_BIN_DIR, 'lib-feature-manifest-overrides.js'));
    fs.writeFileSync(path.join(root, LINT_MASK_REL), 'module.exports = { maskNonCode: (s) => s };\n');
    fs.writeFileSync(path.join(root, EXPORT_BIN_DIR, 'flag-lint.js'), 'module.exports = { collectFiles: () => [], loadConfig: () => ({ roots: [], exclude: [] }) };\n');
    fs.writeFileSync(path.join(root, EXPORT_BIN_DIR, 'lib-feature-registry-core.js'), 'module.exports = { registerFeature() {} };\n');

    // The copied generator runs in a child process rooted at the fixture (static
    // specifiers only, so no dynamic require in this file): it prints the specifiers
    // and writes the manifest it renders, then a second child requires that manifest,
    // which is what the destination's lint does with it.
    const probe = [
      `const g = require('./${EXPORT_BIN_DIR}/generate-feature-manifest.js');`,
      "const fs = require('node:fs');",
      `const ctm = require('node:path').resolve('${EXPORT_CTM_DIR}/lib/feature-manifest.js');`,
      `const agent = require('node:path').resolve('${EXPORT_AGENT_DIR}/lib/feature-manifest.js');`,
      `fs.writeFileSync('${EXPORT_CTM_DIR}/lib/emitted-manifest.js', g.renderManifestFile('ctm', [], [], ctm));`,
      "process.stdout.write(JSON.stringify({ ctm: g.manifestRequireSpecifier(ctm), agent: g.manifestRequireSpecifier(agent) }));",
    ].join('\n');
    // The generator's two split hooks probe `./split-section.js` / `./lib/a4-virtual.js` beside the
    // copy; this fixture carries neither, which is this tree's own shape.
    const runProbe = (code) => spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8' });
    const probed = runProbe(probe);
    assert.equal(probed.status, 0, probed.stderr);
    assert.deepEqual(JSON.parse(probed.stdout), {
      ctm: '../../../tools/lib-feature-registry-core',
      agent: '../../../tools/lib-feature-registry-core',
    });
    const emitted = fs.readFileSync(path.join(root, EXPORT_CTM_DIR, 'lib', 'emitted-manifest.js'), 'utf8');
    assert.match(emitted, /^const \{ registerFeature \} = require\('\.\.\/\.\.\/\.\.\/tools\/lib-feature-registry-core'\);$/m);
    const loaded = runProbe(`require('./${EXPORT_CTM_DIR}/lib/emitted-manifest.js');`);
    assert.equal(loaded.status, 0, loaded.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ── reproducibility ──────────────────────────────────────────────────────────────────
//
// The export FORCES this generator, so a
// declaration that lives only in the committed manifest -- one the raw scan cannot derive, because
// its read moved onto boolFlag/intFlag/strFlag or was retired -- is silently LOST on the next
// sync. The override tables (tools/lib-feature-manifest-overrides.js) are what keep those names
// declared. These two tests are the ratchet: they fail if a forced/removed override names a flag
// the generator then drops, and if a regeneration would lose a name the committed manifest holds.

const readEnvNames = (text) => new Set([...text.matchAll(/env: "([A-Z0-9_]+)"/g)].map((m) => m[1]));

// run() prints its report on stdout; keep the TAP stream clean while it works.
function generate(project) {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    return readEnvNames(run(project, {}).content);
  } finally {
    process.stdout.write = write;
  }
}

function overrideNames(projectKey) {
  const names = [];
  for (const table of ['F5_STABLE_OVERRIDES', 'ENV_FLAGS_TUNABLE_OVERRIDES', 'CONFIG_OVERRIDES', 'OPTOUT_OVERRIDES', 'PINNED_OVERRIDES', 'REMOVED_OVERRIDES']) {
    for (const entry of OVERRIDES[table][projectKey] || []) names.push([table, entry.env]);
  }
  for (const env of OVERRIDES.TRIAGED_OPTOUT[projectKey] || []) names.push(['TRIAGED_OPTOUT', env]);
  return names;
}

test('every forced/removed override names a flag the regenerated manifest declares', () => {
  for (const [key, project] of Object.entries(PROJECTS)) {
    const generated = generate(project);
    for (const [table, env] of overrideNames(key)) {
      assert.ok(generated.has(env), `${key}: ${table} forces ${env} but a regeneration drops it`);
    }
  }
});

test('a regeneration declares every name the committed manifests declare, plus the rename targets', () => {
  for (const [key, project] of Object.entries(PROJECTS)) {
    const generated = generate(project);
    const committed = readEnvNames(fs.readFileSync(project.manifestOut, 'utf8'));
    const lost = [...committed].filter((name) => !generated.has(name));
    assert.deepEqual(lost, [], `${key}: the committed manifest declares names a regeneration drops: ${lost.join(', ')}`);
  }
});
