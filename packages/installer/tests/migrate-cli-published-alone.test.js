'use strict';

// Split out of migrate-cli.test.js (it had reached the 1500-line file cap): the published-alone
// check reads only the installer's shipped sources, so it needs none of that file's migrate fixtures.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The CTM project dir from the tree's own resolver (layout-literal-lint), not a literal spelling.
const { projectDirs } = require('../../../tools/lib-repo-layout.js');

// Nothing the installer SHIPS may require a file outside `packages/installer/`.
//
// WHY THE RULE. `packages/installer/package.json` `files` is `bin/`, `lib/`, `README.md` and the package
// declares no `@memda/shared` dependency -- it is published ALONE. The tools -> OSS export rewrites a
// relative require that resolves outside `packages/installer/` into the workspace package name
// (`require('../../../shared/platform/secure-fs.js')` -> `require('@memda/shared/platform/secure-fs.js')`)
// unless the export is told to keep that exact (file, spec) relative, and a packed npm tarball has no
// sibling checkout to reach either. A MODULE-SCOPE edge like that dies at load, for example:
//
//   Error: Cannot find module '@memda/shared/platform/secure-fs.js'
//   Require stack: .../migrate/fs-writable.js <- files.js <- index-format.js <- index.js <- create-memda.js
//
// WHY THE FIRST VERSION MISSED IT. It read only `lib/migrate/index.js`'s own text. `fs-writable.js`
// is reached from index.js only TRANSITIVELY (index.js -> files.js -> fs-writable.js) and its 3-up
// specifier never appears in index.js at all, so neither the file nor its require was ever examined:
// the check was blind to every sibling of a sibling. This walks the whole SHIPPED tree instead.
//
// `MASKED_REQUIRE` reads a comment- and literal-masked copy, so a commented-out require (plugins.js's
// header quotes one) or JavaScript built inside a template literal (bin/migrate-unique-keys.js) does
// not count. THE ALLOW-LIST is the reviewed set of edges the published package TOLERATES, one row per
// (file relative to packages/installer/, specifier as this tree spells it); a new edge fails until reviewed.

const INSTALLER_DIR = path.join(__dirname, '..');
const SHIPPED_DIRS = ['lib', 'bin'];

// The reasons, one letter each, expanded in the assertion message.
const KEPT_RELATIVE = 'kept RELATIVE by the tools -> OSS export, so packages/installer/lib/../../shared resolves to packages/shared from the exported tree\'s own filesystem before `npm ci` links the workspaces';
const FUNCTION_SCOPE = 'function-scope: never evaluated at module load, so it cannot break the exported tree before `npm ci`; the export rewrites it to @memda/<pkg>/<subpath> (resolved at command time once the workspaces are linked) and bin/pack-release.js vendors it into vendor/ through packages/installer/lib/package-closure.js for the published tarball';
const NOT_ON_RUNTIME_PATH = 'a maintenance script bin/create-memda.js never requires, so the installed CLI never loads it';
// A MODULE-SCOPE require of a workspace package name (not a relative path): the export re-spells it with
// the code (a brand literal), and bin/pack-release.js resolves it through the checkout's own workspaces
// and VENDORS the file into vendor/ via packages/installer/lib/package-closure.js, so the published
// tarball loads it with no sibling checkout and no node_modules.
const VENDORED_WORKSPACE = 'a module-scope workspace-package require (the page map moved to @memda/shared): the export re-spells it with the code it names, and the published tarball has no sibling checkout, so bin/pack-release.js VENDORS the file into vendor/ through packages/installer/lib/package-closure.js and rewrites the specifier to reach the copy';

const OUTSIDE_TOLERATED = [
  // doctor.js loads the win32 root pair and the seam's path/link primitives at startup.
  ['lib/doctor.js', '../../shared/platform/secure-fs.js', KEPT_RELATIVE],
  ['lib/doctor.js', '../../shared/platform/fs-path.js', KEPT_RELATIVE],
  ['lib/doctor.js', '../../shared/platform/links.js', KEPT_RELATIVE],
  // service.js loads the win32 killTree at startup.
  ['lib/service.js', '../../shared/platform/process-tree.js', KEPT_RELATIVE],
  // source.js loads egressProxyActive at module scope.
  ['lib/source.js', '../../shared/network/egress-proxy', KEPT_RELATIVE],
  // service-unit.js's module-scope seam loads, reached through the cutover path.
  ['lib/service-unit.js', '../../shared/platform/fs-replace.js', KEPT_RELATIVE],
  ['lib/service-unit.js', '../../shared/platform/service-windows.js', KEPT_RELATIVE],
  ['lib/service-unit.js', '../../shared/platform/windows-service-record.js', KEPT_RELATIVE],
  ['lib/service-unit.js', '../../shared/platform/local-endpoint.js', KEPT_RELATIVE],
  ['lib/service-unit.js', '../../shared/network/egress-proxy', KEPT_RELATIVE],
  // aux-units.js writes through the same atomic-write implementation.
  ['lib/cutover/aux-units.js', '../../../shared/platform/fs-replace.js', KEPT_RELATIVE],
  // memda-app.js loads the same atomic-write pair at module scope; reached through the
  // `service --memda-app` / `--build-memda-app` path (bin/create-memda.js:432 requires it lazily).
  ['lib/memda-app.js', '../../shared/platform/fs-replace.js', KEPT_RELATIVE],
  // checkout-helpers.js reads this process's user id through the platform seam (the switch's real-uid fix).
  ['lib/cutover/checkout-helpers.js', '../../../shared/platform/secure-fs.js', KEPT_RELATIVE],
  // run-staging.js loads the platform seam at module scope (ownership/identity for the shared-temp
  // stale-staging sweep), reached through the migrate path the CLI runs.
  ['lib/migrate/run-staging.js', '../../../shared/platform/secure-fs.js', KEPT_RELATIVE],
  // The platform-seam routes this change added (chmod / rename / service-manager program):
  // env-step.js's agent-config chmod, the overlay translator's chmod + atomic rename, and service-unit.js's
  // service-manager probe and journal tail.
  ['lib/cutover/env-step.js', '../../../shared/platform/secure-fs.js', KEPT_RELATIVE],
  ['lib/migrate/files/parts/03-translate-overlay.js', '../../../../../shared/platform/secure-fs.js', KEPT_RELATIVE],
  ['lib/migrate/files/parts/03-translate-overlay.js', '../../../../../shared/platform/fs-replace.js', KEPT_RELATIVE],
  ['lib/service-unit.js', '../../shared/platform/session-env.js', KEPT_RELATIVE],
  ['lib/service-unit.js', '../../shared/platform/systemd-user.js', KEPT_RELATIVE],
  // run-tools.js is the installer's own test/lint runner; its resolver load is optional (try/catch)
  // and an inline marker walk covers a tree that does not ship packages/shared.
  ['bin/run-tools.js', '../../shared/repo-root.js', KEPT_RELATIVE],
  // service-unit.js's three lazy reads: the pinned runtime cache root, the release policy, CTM's env path.
  ['lib/service-unit.js', '../../shared/public-runtime.js', FUNCTION_SCOPE],
  ['lib/service-unit.js', '../../shared/release-runtime-policy.json', FUNCTION_SCOPE],
  ['lib/service-unit.js', `../../${projectDirs().ctm}/lib/env-file-path`, FUNCTION_SCOPE],
  // the unique-keys maintenance script (dev tooling; not reachable from the CLI).
  ['bin/migrate-unique-keys.js', '../../../tools/lib-repo-layout.js', NOT_ON_RUNTIME_PATH],
  // the page map moved to @memda/shared: the installer ships these thin re-exports
  // and pack-release vendors the shared implementation next to them for the published tarball.
  ['lib/migrate/sync/page-map.js', '@memda/shared/page-map', VENDORED_WORKSPACE],
  ['lib/migrate/sync/page-map-worker.js', '@memda/shared/page-map-worker', VENDORED_WORKSPACE],
];

// Every `.js`/`.cjs` under the package's shipped directories, absolute, sorted.
function shippedSources() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith('.js') || entry.name.endsWith('.cjs')) out.push(abs);
    }
  };
  for (const dir of SHIPPED_DIRS) walk(path.join(INSTALLER_DIR, dir));
  return out.sort();
}

// `source` with every comment and every string/template/regex-literal CONTENT blanked to spaces --
// delimiters and newlines kept, so every offset and line number survives. Masking comments alone
// would not do: lib/plugins.js's header quotes a `require('@memda/shared/plugin-install')` that must
// not count, and bin/migrate-unique-keys.js builds JavaScript inside a template literal.
function maskNonCode(source) {
  const out = source.split('');
  const blank = (from, to) => {
    for (let k = Math.max(0, from); k < Math.min(to, out.length); k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  // A `/` can START a regex literal only after an operator or opening bracket (the same rule
  // lib/migrate/receipt.js uses), so a `//` inside a regex is not read as a comment.
  const REGEX_AFTER = new Set(['=', '(', ',', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '^', '~', '<', '>']);
  let i = 0;
  let canRegex = true;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      let j = i;
      while (j < source.length && source[j] !== '\n') j += 1;
      blank(i, j); i = j; continue;
    }
    if (ch === '/' && next === '*') {
      let j = i + 2;
      while (j < source.length && !(source[j] === '*' && source[j + 1] === '/')) j += 1;
      blank(i, j + 2); i = j + 2; continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === ch) break;
        if (ch !== '`' && source[j] === '\n') break; // an unterminated one-line string
        j += 1;
      }
      blank(i + 1, j); i = j + 1; canRegex = false; continue;
    }
    if (ch === '/' && canRegex) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < source.length) {
        const c = source[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '\n') break;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { closed = true; break; }
        j += 1;
      }
      if (closed) { blank(i + 1, j); i = j + 1; canRegex = false; continue; }
    }
    if (!/\s/.test(ch)) canRegex = REGEX_AFTER.has(ch);
    i += 1;
  }
  return out.join('');
}

const lineOf = (source, index) => source.slice(0, index).split('\n').length;

// Every `require(...)` of `file`, read from a masked copy: `{ spec, line }`, spec null for a computed
// require. The masked copy keeps the quote delimiters, so the specifier is read back out of the RAW
// source at the same offsets.
function requiresIn(file) {
  const source = fs.readFileSync(file, 'utf8');
  const masked = maskNonCode(source);
  const out = [];
  const call = /\brequire\s*\(/g;
  let match;
  while ((match = call.exec(masked)) !== null) {
    const open = masked.indexOf('(', match.index);
    let i = open + 1;
    while (i < masked.length && /\s/.test(masked[i])) i += 1;
    const quote = source[i];
    if (quote !== "'" && quote !== '"') { out.push({ spec: null, line: lineOf(source, match.index) }); continue; }
    let end = i + 1;
    while (end < masked.length && masked[end] !== quote) end += 1;
    out.push({ spec: source.slice(i + 1, end), line: lineOf(source, match.index) });
  }
  return out;
}

// The tools -> OSS export rewrites a FUNCTION_SCOPE edge to the workspace package name
// (`../../shared/public-runtime.js` -> `@<scope>/shared/public-runtime.js`) but leaves this file's
// row strings as written, so in the exported tree a FUNCTION_SCOPE row must also match that bare
// spelling: the edge, minus its `@<scope>/`, is the row's tail after its `../` hops (a row whose
// project dir is `packages/<pkg>` ends in `<pkg>/<subpath>`). Only FUNCTION_SCOPE rows take this
// spelling; a KEPT_RELATIVE row stays relative in the export by definition.
function exportSpellingRow(tolerated, rel, spec) {
  if (spec.startsWith('.')) return null;
  const tail = spec.replace(/^@[^/]+\//, '');
  for (const [key, why] of tolerated) {
    if (why !== FUNCTION_SCOPE || !key.startsWith(`${rel} `)) continue;
    const rowTail = key.slice(rel.length + 1).replace(/^(\.\.\/)+/, '');
    if (rowTail === tail || rowTail.endsWith(`/${tail}`)) return key;
  }
  return null;
}

// Does `spec`, required from `file`, name a path under `packages/installer/`?
function resolvesInsideInstaller(file, spec) {
  const rel = path.relative(INSTALLER_DIR, path.resolve(path.dirname(file), spec));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

test('nothing the installer ships requires a file outside packages/installer/ (the published-alone rule)', () => {
  const tolerated = new Map(OUTSIDE_TOLERATED.map(([file, spec, why]) => [`${file} ${spec}`, why]));
  const seen = new Set();
  const offenders = [];
  let examined = 0;
  for (const file of shippedSources()) {
    const rel = path.relative(INSTALLER_DIR, file).split(path.sep).join('/');
    for (const edge of requiresIn(file)) {
      examined += 1;
      // A computed require has no statically known path to judge; lib/package-closure.js refuses one
      // at pack time unless the source carries the `pack-closure: runtime-require` marker.
      if (edge.spec === null) continue;
      if (edge.spec.startsWith('node:')) continue;
      if (edge.spec.startsWith('.') && resolvesInsideInstaller(file, edge.spec)) continue;
      const key = `${rel} ${edge.spec}`;
      if (tolerated.has(key)) { seen.add(key); continue; }
      const exported = exportSpellingRow(tolerated, rel, edge.spec);
      if (exported) { seen.add(exported); continue; }
      offenders.push(`${rel}:${edge.line} require('${edge.spec}')`);
    }
  }
  assert.ok(examined > 50, `the walk must read the shipped tree (${examined} require call(s) seen)`);
  assert.equal(
    offenders.length,
    0,
    `a require that leaves packages/installer/ dies on load in the published/exported package -- inline the file `
    + `or keep the edge relative inside packages/installer/ (the exported package rewrites it to @memda/<pkg>/<subpath>):\n  ${offenders.join('\n  ')}`,
  );
  // The allow-list must not rot: every row still names a require a shipped file really makes. A row
  // that no longer matches is an allowance nothing needs, and it would hide a later reintroduction.
  for (const [row, why] of tolerated) {
    assert.ok(seen.has(row), `stale allow-list row "${row}" (${why}): no shipped file requires it any more`);
  }
});

