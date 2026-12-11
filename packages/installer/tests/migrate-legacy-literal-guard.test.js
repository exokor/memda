'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The guard for one class of bug (found in rehearsal): the export renames brand literals in
// code AND tests, so a migrator that reads a legacy input by a literal (`pkg.memda`) and a fixture that
// writes it by the same literal are BOTH re-spelled, and the exported tests prove nothing about a real
// legacy home. Two checks, meaningful in both trees:
//   1. every brand-spelled string literal in lib/migrate (outside keep blocks and comments) is listed
//      below with the reason it is NOT a legacy input; a new one fails until it is reviewed (a legacy
//      name comes from brand.js LEGACY instead);
//   2. the fixture home is LEGACY-spelled: in the export (where CURRENT differs) no name or JSON key the
//      fixture writes spells the current brand.
// SYNTHETIC only: the fixture is built under os.tmpdir().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LEGACY, CURRENT } = require('../lib/brand');
const { buildRealShapedHome } = require('./fixtures/synthetic-home');
const { TARGET_AGENT_DIR } = require('../lib/migrate/agent-config');
const { tmpDir } = require('./helpers');

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SPELLED = new RegExp(CURRENT.spellings.map(escapeRe).join('|'));

// Each string literal in `text` outside comments and `export: keep-begin/keep-end` blocks.
function stringLiterals(text) {
  const kept = text.replace(/\/\/ export: keep-begin[\s\S]*?\/\/ export: keep-end/g, (m) => m.replace(/[^\n]/g, ' '));
  const out = [];
  let i = 0;
  while (i < kept.length) {
    const c = kept[i];
    const next = kept[i + 1];
    if (c === '/' && next === '/') { while (i < kept.length && kept[i] !== '\n') i += 1; continue; }
    if (c === '/' && next === '*') { const end = kept.indexOf('*/', i + 2); i = end < 0 ? kept.length : end + 2; continue; }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      let depth = 0;
      while (j < kept.length) {
        if (kept[j] === '\\') { j += 2; continue; }
        if (c === '`' && kept[j] === '$' && kept[j + 1] === '{') { depth += 1; j += 2; continue; }
        if (c === '`' && depth && kept[j] === '}') { depth -= 1; j += 1; continue; }
        if (!depth && kept[j] === c) break;
        if (c !== '`' && kept[j] === '\n') break;
        j += 1;
      }
      out.push(kept.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return out;
}

// The code with strings, comments and keep blocks blanked: what is left is identifiers and syntax.
function codeOnly(text) {
  let code = text.replace(/\/\/ export: keep-begin[\s\S]*?\/\/ export: keep-end/g, (m) => m.replace(/[^\n]/g, ' '));
  for (const lit of stringLiterals(code)) code = code.replace(lit, ' '.repeat(lit.length));
  return code.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, (m) => ' '.repeat(m.length));
}

// A brand-spelled PROPERTY read (`pkg.memda`, `cfg.memda.x`): the shape of the bug this file guards,
// a legacy JSON key read by a literal name the export re-spells. Local variable names are not reads.
function spelledMemberReads(text) {
  const out = [];
  const re = /\.\s*([A-Za-z_$][\w$]*)/g;
  const code = codeOnly(text);
  let m;
  while ((m = re.exec(code))) if (SPELLED.test(m[1])) out.push(`.${m[1]}`);
  return out;
}

// Every `.js` file under lib/migrate, at any depth, sorted, keyed by its path RELATIVE to lib/migrate
// with forward slashes (`index/parts/01-fingerprint-source.js`). A top-level file keeps its bare name,
// so the REVIEWED keys below are unchanged; a file split into a directory of parts is scanned rather
// than skipped (a split moved index.js into index/, which the flat readdir missed).
function migrateFiles(dir) {
  const out = [];
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      const childAbs = path.join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (fs.statSync(childAbs).isDirectory()) walk(childAbs, childRel);
      else if (name.endsWith('.js')) out.push(childRel);
    }
  };
  walk(dir, '');
  return out.sort();
}

// Every brand-spelled literal the migrate code may hold, with why it is not a legacy input. The export
// renames these entries together with the code they describe, so the list holds in both trees.
const REVIEWED = {
  // Temp-dir and scratch prefixes, already spelled the target way in tools; they match only where CURRENT is that spelling (the export).
  'census.js': { "'memda-census-'": 'TARGET: a temp-dir prefix the census stages copies under' },
  'nested-sqlite.js': { "'memda-snapshot-'": 'TARGET: a temp-dir prefix for nested snapshots' },
  'rehearse.js': { "'memda-rehearsal'": 'TARGET: the default scratch dir name' },
  'run-staging.js': { "'memda clone probe\\n'": 'TARGET: the copy-on-write clone probe file content, written and removed in the target, never read as input' },
  // Read from the module: the export moves this one as a LAYOUT path, not as a brand spelling.
  'agent-config.js': { [`'${TARGET_AGENT_DIR[0]}'`]: 'TARGET: the agent dir of the new checkout (the export maps it to its own layout)' },
  'engine.js': {
    "'memda'": 'TARGET: maps.mapValue of the brand marker the migrated DB is stamped with (x2)',
    "'memda-plan-'": 'TARGET: a temp-dir prefix the planner stages copies under',
  },
  'sync/run.js': { '`refusing: the sync stage ${stage} is inside ${memdaHome}`': 'DOC: a refusal message; memdaHome is the target home variable interpolated into it, never a legacy input' },
  // The same stamp through the sync path: the migrated DB's brand marker written by maps.mapValue.
  'sync/db-delta.js': { "'memda'": 'TARGET: maps.mapValue of the brand marker the migrated DB is stamped with (x2)' },
  // The page map moved to @memda/shared: these paths are now thin re-exports of a
  // workspace package, and bin/pack-release.js vendors the file through lib/package-closure.js for the
  // published tarball -- never a legacy input read by a literal (the export re-spells it with the code).
  'sync/page-map.js': { "'@memda/shared/page-map'": 'TARGET: the workspace package the page reader moved to; bin/pack-release.js vendors it through lib/package-closure.js for the published tarball, never a legacy input' },
  'sync/page-map-worker.js': { "'@memda/shared/page-map-worker'": 'TARGET: the workspace package the page-pass worker moved to; bin/pack-release.js vendors it through lib/package-closure.js for the published tarball, never a legacy input' },
  'index/parts/01-fingerprint-source.js': { "'.create-memda.json'": 'TARGET: the installer\'s own install marker in the new root' },
  'receipt.js': { "'@memda/'": 'TARGET: the package scope the export rewrites cross-package requires into; the receipt closure resolves it, never a legacy input' },
  'pinned-defaults.js': {
    "'MEMDA_TELEMETRY'": 'CURRENT env name; a legacy key is matched through maps.mapName (env.find)',
    "'MEMDA_TELEMETRY_URL'": 'CURRENT env name; a legacy key is matched through maps.mapName (env.find)',
    "'MEMDA_FEEDBACK_URL'": 'CURRENT env name; a legacy key is matched through maps.mapName (env.find)',
  },
  'plugin-classes.js': { '`${action}: declared by plugin ${plugin} in package.json memda.migrate.home`': 'DOC: a reason string printed in the plan' },
};

test('every brand-spelled literal in lib/migrate is reviewed: none is a legacy input read by a literal', () => {
  const dir = path.join(__dirname, '..', 'lib', 'migrate');
  const found = {};
  for (const name of migrateFiles(dir)) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const lit of stringLiterals(text)) {
      if (!SPELLED.test(lit)) continue;
      // A code-site citation (a repo path to a .js file, `<dir>/<file>.js[:line]`) documents a writer
      // in a printed plan; it is never matched against data, so it is documentation by rule (and quoting
      // it here would spell repo layout in a test).
      if (/[\w-]+\/[\w./-]*\.js\b/.test(lit)) continue;
      (found[name] = found[name] || new Set()).add(lit);
    }
    for (const read of spelledMemberReads(text)) (found[name] = found[name] || new Set()).add(read);
  }
  const unreviewed = [];
  for (const [name, lits] of Object.entries(found)) for (const lit of lits) if (!(REVIEWED[name] && REVIEWED[name][lit])) unreviewed.push(`${name}: ${lit}`);
  assert.deepEqual(unreviewed, [], 'a brand-spelled literal in migrate code must be reviewed here; a LEGACY input comes from brand.js LEGACY, never a literal the export re-spells');
  // Stale = the literal is no longer in that file at all (an entry may match only in one tree: a
  // target-spelled prefix is "brand-spelled" only where CURRENT spells it).
  const stale = [];
  for (const [name, lits] of Object.entries(REVIEWED)) {
    const file = path.join(dir, name);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    for (const lit of Object.keys(lits)) if (!text.includes(lit)) stale.push(`${name}: ${lit}`);
  }
  assert.deepEqual(stale, [], 'a reviewed literal that is gone must leave the list');
});

test('the guard sees the exact bug it exists for: a legacy package.json key read as a property', () => {
  const spelled = CURRENT.spellings[11];
  const buggy = `const block = pkg.${spelled} ? pkg.${spelled}.migrate : undefined; // a comment naming pkg.${spelled} is fine`;
  assert.deepEqual(spelledMemberReads(buggy), [`.${spelled}`, `.${spelled}`]);
  assert.deepEqual(spelledMemberReads("const block = pkg[LEGACY.pluginManifestKey]; const s = 'x.y';"), []);
});

test('the fixture home is LEGACY-spelled in both trees: in the export no name or JSON key spells the current brand', (t) => {
  const currentOnly = CURRENT.spellings.filter((s) => !LEGACY.spellings.includes(s));
  const exported = CURRENT.homeDirName !== LEGACY.homeDirName;
  assert.equal(exported, currentOnly.length > 0, 'the current brand differs from the legacy one exactly in the export');
  const base = tmpDir(t, 'legacy-guard-');
  assert.equal(path.dirname(base), os.tmpdir(), 'the fixture root is under os.tmpdir()');
  const f = buildRealShapedHome({ base });
  const hits = [];
  const spellsCurrent = (s) => currentOnly.some((sp) => s.includes(sp));
  const keys = (v, out = []) => {
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keys(x, out); }
    return out;
  };
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const rel = path.relative(base, abs);
      if (spellsCurrent(name)) hits.push(`name ${rel}`);
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile() && name.endsWith('.json')) {
        let doc = null;
        try { doc = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { doc = null; /* expected: not every .json in a fixture is JSON */ }
        for (const k of keys(doc)) if (spellsCurrent(k)) hits.push(`key ${k} in ${rel}`);
      }
    }
  };
  walk(f.srcRoot);
  walk(f.legacySource);
  assert.deepEqual(hits, [], 'the fixture must write the legacy spelling (from brand.js LEGACY), never one the export re-spelled');
  assert.ok(fs.existsSync(path.join(f.srcRoot, 'plugins', LEGACY.pluginsManifestName)), 'the installed-plugins manifest is written under its legacy name');
});
