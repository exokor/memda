'use strict';
// @test-inputs: ../lib/app-version-signature.js ../lib/cloudflare-setup.js ../lib/cloudflare-setup/ ../public/ ../server.js ../server/

// A4 file splits moved most of index.html / memda-session.js / the stylesheets / server.js into
// generated section and part files. The app-version watch (buildId + desktop/mobile asset hashes,
// server/parts/58-api-diagnostics.js) hashed only the entry files, so editing a section file
// (js/dashboard/NN-*.js, js/memda-session/NN-part.js, css parts, server/**) left the hashes unchanged
// and clients never learned that their cached shell was stale. expandSectionFiles derives the
// section files from the entries' generated marker lines; the watch lists go through it.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  expandSectionFiles,
  hashFileContents,
  computeAppVersionSignature,
} = require('../lib/app-version-signature');
const { projectDirs } = require('../../../tools/lib-repo-layout');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
// The layout, never a spelling of it: this project's directory is the ctm directory of the one
// layout table (tools/lib-repo-layout.js projectDirs) -- the older single-package layout's name in
// the tools tree, `packages/ctm` in the OSS export.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const P = `${CTM_DIR}/public`;
let tmpDir = '';

function write(rel, text) {
  const abs = path.join(tmpDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-app-version-a4-'));
  // one entry per marker kind the split tool generates
  write('pub/index.html', [
    '<link rel="stylesheet" href="css/page.css"><!-- @a4-style css/page.css -->',
    '<script>',
    '// @a4-moved dashboard/10-a -> ./js/dashboard/10-a.js',
    '</script>',
  ].join('\n'));
  write('pub/css/page.css', 'body{}\n');
  write('pub/js/dashboard/10-a.js', 'function a() {}\n');
  write('pub/js/view.js', [
    '// @a4-link-begin',
    "srv.$define('view/01-part', srv.$section('./view/01-part.js'));",
    '// @a4-link-end',
  ].join('\n'));
  write('pub/js/view/01-part.js', 'x\n');
  write('pub/css/app.css', '/* @a4-moved app/part-1 -> ./app/part-1.css */\n.tail{}\n');
  write('pub/css/app/part-1.css', '.head{}\n');
  write('srv/server.js', [
    "srv.$define('core/foundation', require('./server/core/foundation'));",
    "const { h } = require('./lib/h'); // @a4-plain-end",
  ].join('\n'));
  write('srv/server/core/foundation.js', "srv.$define('nested', require('./nested'));\n");
  write('srv/server/core/nested.js', 'n\n');
  write('srv/lib/h.js', 'h\n');
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('expandSectionFiles follows every generated marker kind, transitively, entry first', () => {
  const files = expandSectionFiles(tmpDir, ['pub/index.html', 'pub/js/view.js', 'pub/css/app.css', 'srv/server.js', 'missing.js']);
  assert.deepEqual(files, [
    'pub/index.html', 'pub/css/page.css', 'pub/js/dashboard/10-a.js',
    'pub/js/view.js', 'pub/js/view/01-part.js',
    'pub/css/app.css', 'pub/css/app/part-1.css',
    'srv/server.js', 'srv/server/core/foundation.js', 'srv/server/core/nested.js', 'srv/lib/h.js',
    'missing.js',
  ]);
});

test('an in-memory reader (boot static snapshot) is used instead of the disk; undefined falls back', () => {
  const seen = [];
  const files = expandSectionFiles(tmpDir, ['pub/css/app.css', 'srv/server/core/foundation.js'], (rel) => {
    seen.push(rel);
    return rel === 'pub/css/app.css' ? '/* @a4-moved app/part-9 -> ./app/part-9.css */\n' : undefined;
  });
  assert.deepEqual(files, ['pub/css/app.css', 'pub/css/app/part-9.css', 'srv/server/core/foundation.js', 'srv/server/core/nested.js']);
  assert.ok(seen.includes('pub/css/app/part-9.css'));
});

test('editing only a section file changes the asset hash and the stat signature of the expanded list', () => {
  const entries = ['pub/index.html'];
  const expanded = expandSectionFiles(tmpDir, entries);
  const before1 = computeAppVersionSignature({ root: tmpDir, desktopFiles: expanded });
  const entryOnly = hashFileContents(tmpDir, entries).hash;
  write('pub/js/dashboard/10-a.js', 'function a() { return 2; }\n');
  const after1 = computeAppVersionSignature({ root: tmpDir, desktopFiles: expanded, prevStatSig: before1.statSig });
  assert.notEqual(after1.statSig, before1.statSig, 'stat signature moves');
  assert.ok(after1.hashes, 'hashes recomputed');
  assert.notEqual(after1.hashes.desktop, before1.hashes.desktop, 'desktop hash moves');
  assert.equal(hashFileContents(tmpDir, entries).hash, entryOnly, 'the entry alone did not change (the old bug)');
});

test('real tree: the watch entries expand to real files, entry first, and a split entry follows its section', () => {
  const entries = [`${P}/index.html`, `${P}/js/memda-session.js`, `${P}/css/memda-session.css`, `${P}/m/app.js`];
  const files = expandSectionFiles(REPO_ROOT, entries);
  // This tree's watch entries carry no generated marker lines yet, so the expansion is the identity
  // here: it reorders nothing, adds nothing and invents no path.
  assert.deepEqual(files, entries);
  for (const f of files) assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), `${f} exists`);
  // A real split pair of this tree: the entry names its section file on a generated marker line, so
  // the section follows the entry -- the point of the expansion.
  const splitEntry = path.posix.join(path.posix.dirname(P), 'lib/cloudflare-setup.js');
  const splitFiles = expandSectionFiles(REPO_ROOT, [splitEntry]);
  assert.equal(splitFiles[0], splitEntry, 'entry first');
  assert.ok(splitFiles.length > 1, `${splitEntry} names its section file`);
  for (const f of splitFiles) assert.ok(fs.existsSync(path.join(REPO_ROOT, f)), `${f} exists`);
});

test('app-version watch hashes the expanded lists, not the bare entry lists', () => {
  // server.js is a split loader: its program state lives on S (server/state.js), so the watch
  // lists are S.* bindings in the parts and init files. readLogicalSource restores the pre-split
  // spelling, so the bindings read bare here.
  const src = require('./helpers/source-slice').readLogicalSource(`${CTM_DIR}/server.js`);
  for (const kind of ['APP_BUILD_ID', 'DESKTOP_SHELL', 'MOBILE_SHELL']) {
    assert.match(src, new RegExp(`${kind}_WATCH_FILES = Object\\.freeze\\(`));
  }
  assert.match(src, /DESKTOP_SHELL_WATCH_FILES = Object\.freeze\(expandSectionFiles\(/);
  assert.match(src, /MOBILE_SHELL_WATCH_FILES = Object\.freeze\(expandSectionFiles\(/);
  assert.match(src, /buildFiles: APP_BUILD_ID_WATCH_FILES,\s*desktopFiles: DESKTOP_SHELL_WATCH_FILES,\s*mobileFiles: MOBILE_SHELL_WATCH_FILES,/);
  assert.match(src, /hashFileContents\(root, DESKTOP_SHELL_WATCH_FILES\)/);
  assert.match(src, /hashFileContents\(root, MOBILE_SHELL_WATCH_FILES\)/);
  assert.match(src, /hashFileContents\(root, APP_BUILD_ID_WATCH_FILES\)/);
  assert.doesNotMatch(src, /hashFileContents\(root, (?:APP_BUILD_ID|DESKTOP_SHELL|MOBILE_SHELL)_FILES\)/);
});

// The auth-continuity modules are ordinary `<script src>` files: no A4 marker line names
// them, so their bytes are in an asset epoch only when the shell list names them. Read the DEPLOYED
// list by evaluating the literal out of server/init/12.js instead of restating it here — the list is
// the thing under test and a copy of it in the test would drift. Nothing about the hashing below is
// re-implemented: hashFileContents / computeAppVersionSignature are the real boot-watch helpers.
function shellFilesFromInit(name) {
  const src = fs.readFileSync(path.join(REPO_ROOT, CTM_DIR, 'server', 'init', '12.js'), 'utf8');
  const match = new RegExp(`^S\\.${name} = Object\\.freeze\\(\\[[\\s\\S]*?\\]\\);$`, 'm').exec(src);
  assert.ok(match, `server/init/12.js declares S.${name}`);
  const sandbox = { S: {} };
  vm.runInNewContext(match[0], sandbox);
  const files = sandbox.S[name];
  assert.ok(Array.isArray(files) && files.length > 1, `S.${name} evaluates to a real list`);
  return files;
}

test('a change to only the shared auth-recovery / claim-recovery bytes moves the deployed shell epoch', () => {
  const desktop = shellFilesFromInit('DESKTOP_SHELL_FILES');
  const mobile = shellFilesFromInit('MOBILE_SHELL_FILES');
  // Which shell loads each module: public/index.html, public/m/index.html, public/m/claim.html —
  // the phone's claim page is the only claim-recovery.js consumer.
  const cases = [
    { rel: `${CTM_DIR}/public/js/auth-recovery-policy.js`, desktop: true, mobile: true },
    { rel: `${CTM_DIR}/public/js/auth-recovery-trace.js`, desktop: true, mobile: true },
    { rel: `${CTM_DIR}/public/m/claim-recovery.js`, desktop: false, mobile: true },
    // The recovery adapters — the same DesktopOwnerAccess on both surfaces, and the phone's
    // principal-access owner + More card (which renders the bounded trace) on the mobile shell only.
    { rel: `${CTM_DIR}/public/js/desktop-auth-bootstrap.js`, desktop: true, mobile: true },
    { rel: `${CTM_DIR}/public/m/principal-access.js`, desktop: false, mobile: true },
    { rel: `${CTM_DIR}/public/m/more.js`, desktop: false, mobile: true },
    // The phone's other asset — the
    // renderer that writes the group heads and the "⋯" door. public/m/index.html loads it and
    // public/m/sw.js precaches it, but this epoch did not name it, so its bytes moved no mobile hash.
    // The desktop epoch had the same gap (public/index.html loads it too) and it is now closed, so
    // BOTH epochs name it.
    { rel: `${CTM_DIR}/public/js/core/program-group-render.js`, desktop: true, mobile: true },
    // Follow-up: the rest of the desktop session-group
    // scripts, all ordinary <script src> files public/index.html loads with no A4 marker line. The
    // desktop epoch names every one (a change to any must reach an installed client); the phone epoch
    // names the two the phone page loads itself — the shared grouping rule (user-groups.js) and
    // active-session-groups.js, which public/m/index.html loads by tag too.
    { rel: `${CTM_DIR}/public/js/core/user-groups.js`, desktop: true, mobile: true },
    { rel: `${CTM_DIR}/public/js/core/active-session-groups.js`, desktop: true, mobile: true },
    // The "Search all N computers…"
    // popover module, loaded by public/index.html right after active-session-groups.js on the same
    // line. Desktop-only bytes — the phone page never loads it.
    { rel: `${CTM_DIR}/public/js/core/active-computer-picker.js`, desktop: true, mobile: false },
    // public/m/index.html now loads
    // service-groups.js (the phone Status model resolves its Automation rule), so both epochs name it.
    { rel: `${CTM_DIR}/public/js/core/service-groups.js`, desktop: true, mobile: true },
    { rel: `${CTM_DIR}/public/js/core/session-group-gesture-actions.js`, desktop: true, mobile: false },
    { rel: `${CTM_DIR}/public/js/core/session-group-menu.js`, desktop: true, mobile: false },
    { rel: `${CTM_DIR}/public/js/session-group-actions.js`, desktop: true, mobile: false },
    { rel: `${CTM_DIR}/public/js/session-pin-order.js`, desktop: true, mobile: false },
    { rel: `${CTM_DIR}/public/js/session-pin-order-ui.js`, desktop: true, mobile: false },
    { rel: `${CTM_DIR}/public/js/list-reorder-drag.js`, desktop: true, mobile: false },
  ];
  for (const c of cases) {
    assert.equal(desktop.includes(c.rel), c.desktop, `${c.rel} in DESKTOP_SHELL_FILES`);
    assert.equal(mobile.includes(c.rel), c.mobile, `${c.rel} in MOBILE_SHELL_FILES`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, c.rel)), `${c.rel} exists`);
  }
  // Boot watches the expanded lists; these modules are marker-free, so each one stays watched exactly
  // where it is listed.
  const watched = {
    desktop: expandSectionFiles(REPO_ROOT, desktop),
    mobile: expandSectionFiles(REPO_ROOT, mobile),
  };
  for (const c of cases) {
    for (const kind of ['desktop', 'mobile']) {
      if (c[kind]) assert.ok(watched[kind].includes(c.rel), `${c.rel} watched by the ${kind} epoch`);
    }
  }
  // The files the pre-integration watch hashed: the entries themselves. They must not move, or the
  // probe below would be measuring something other than the new module's own bytes.
  const entries = [`${CTM_DIR}/public/index.html`, `${CTM_DIR}/public/m/index.html`, `${CTM_DIR}/public/m/claim.html`];
  const entryBytesHash = hashFileContents(REPO_ROOT, entries).hash;
  cases.forEach((c, index) => {
    // Scratch copy of the real bytes: the test never writes a product file, and mutating exactly one
    // module in it is the "only this new asset changed" case.
    const overlayRoot = path.join(tmpDir, `shell-epoch-overlay-${index}`);
    for (const rel of new Set([...desktop, ...mobile])) {
      const to = path.join(overlayRoot, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, rel), to);
    }
    const listWithout = (list) => list.filter((rel) => rel !== c.rel);
    const preIntegration = {
      desktop: hashFileContents(overlayRoot, listWithout(desktop)).hash,
      mobile: hashFileContents(overlayRoot, listWithout(mobile)).hash,
    };
    const baseline = computeAppVersionSignature({ root: overlayRoot, desktopFiles: desktop, mobileFiles: mobile });
    fs.appendFileSync(path.join(overlayRoot, c.rel), `\n// asset-epoch probe: ${c.rel}\n`);
    const after = computeAppVersionSignature({ root: overlayRoot, desktopFiles: desktop, mobileFiles: mobile });
    assert.notEqual(after.statSig, baseline.statSig, `${c.rel} moves the watch stat signature`);
    for (const kind of ['desktop', 'mobile']) {
      assert.equal(
        after.hashes[kind] !== baseline.hashes[kind], c[kind],
        `${c.rel} ${c[kind] ? 'moves' : 'leaves alone'} the ${kind} hash`,
      );
      if (!c[kind]) continue;
      // …and without the module on the list the identical edit is invisible, which is the bug the
      // list entry above closes.
      assert.equal(hashFileContents(overlayRoot, listWithout(kind === 'desktop' ? desktop : mobile)).hash,
        preIntegration[kind], `${c.rel}: unlisted, the edit does not reach the ${kind} hash`);
    }
    assert.equal(hashFileContents(overlayRoot, entries).hash, entryBytesHash, `${c.rel}: the entries themselves did not change`);
  });
});

test('browser v2 members move exactly their consuming shell hashes', () => {
  const entry = 'pub/js/browser-epoch.js';
  const renderer = 'pub/js/renderer-epoch.js';
  const members = name => [`pub/js/${name}/core.js`, `pub/js/${name}/parts/01.js`, `pub/js/${name}/init/01.js`];
  for (const [file, name, role] of [[entry, 'browser-epoch', 'browser-identity'], [renderer, 'renderer-epoch', 'commonjs-loader']]) {
    write(file, [`// @split-browser-entry v2 ${role}`, ...members(name).map(member => `// @split-browser-member ${path.posix.relative(path.posix.dirname(file), member)}`)].join('\n'));
    for (const member of members(name)) write(member, '// original member\n');
  }
  const desktopFiles = expandSectionFiles(tmpDir, [entry, renderer]);
  const mobileFiles = expandSectionFiles(tmpDir, [renderer]);
  assert.deepEqual(desktopFiles, [entry, ...members('browser-epoch'), renderer, ...members('renderer-epoch')]);
  assert.deepEqual(mobileFiles, [renderer, ...members('renderer-epoch')]);
  for (const [member, movesMobile] of [[members('browser-epoch')[1], false], [members('renderer-epoch')[2], true]]) {
    const beforeHash = computeAppVersionSignature({ root: tmpDir, desktopFiles, mobileFiles }).hashes;
    write(member, `// changed ${member}\n`);
    const afterHash = computeAppVersionSignature({ root: tmpDir, desktopFiles, mobileFiles }).hashes;
    assert.notEqual(afterHash.desktop, beforeHash.desktop);
    assert.equal(afterHash.mobile !== beforeHash.mobile, movesMobile);
  }
});

test('browser v2 closure follows boot snapshot descriptors, never authored marker lookalikes', () => {
  const entry = 'pub/js/snapshot-browser.js';
  write(entry, '// @split-browser-entry v2 browser-identity\n// @split-browser-member snapshot-browser/disk.js\n');
  const snapshot = '// @split-browser-entry v2 browser-identity\n// @split-browser-member ./snapshot-browser/boot.js\n';
  assert.deepEqual(expandSectionFiles(tmpDir, [entry], file => file === entry ? snapshot : null), [entry, 'pub/js/snapshot-browser/boot.js']);
  assert.deepEqual(expandSectionFiles(tmpDir, [entry], () => null), [entry]);
  const ordinary = 'pub/js/ordinary-browser.js';
  write(ordinary, 'const example = `\n// @split-browser-member ordinary-browser/pretend.js\n`;\n');
  assert.deepEqual(expandSectionFiles(tmpDir, [ordinary]), [ordinary]);
});

test('browser v2 epoch descriptors reject malformed and foreign member references', () => {
  const entry = 'pub/js/strict-browser.js';
  for (const spec of ['../secret.js', '/absolute.js', 'other-browser/core.js', 'strict-browser/../secret.js', 'strict-browser/core.js?v=bad', 'strict-browser\\core.js']) {
    const source = `// @split-browser-entry v2 browser-identity\n// @split-browser-member ${spec}\n`;
    assert.throws(() => expandSectionFiles(tmpDir, [entry], () => source), /browser.*member/i, spec);
  }
});

const { createHash } = require('node:crypto');
const { encodeClassicEntry } = require('../lib/classic-script-asset');

function epochClassicDescriptor(entry) {
  const payload = Buffer.from('var epoch = 1;\n');
  const sha = createHash('sha256').update(payload).digest('hex');
  const entryUrl = '/' + entry.split('/public/')[1];
  return {
    version: 3, kind: 'browser-classic', entry, entryUrl, sourceSha256: sha,
    members: [{
      file: `${entry.slice(0, -3)}/parts/01.js`, url: `${entryUrl.slice(0, -3)}/parts/01.js`,
      mode: '100644', sha256: sha, payloadBytes: payload.length, originalRange: [0, payload.length], headerLines: 2,
    }],
  };
}

test('classic v3 app-version watches only validated typed members and member-only edits move their shell hash', () => {
  const entry = 'fixture/public/js/epoch-classic.js';
  const descriptor = epochClassicDescriptor(entry);
  const member = descriptor.members[0].file;
  write(entry, encodeClassicEntry(descriptor));
  write(member, '// @a4-moved pretend -> ../foreign.js\nvar epoch = 1;\n');
  const files = expandSectionFiles(tmpDir, [entry]);
  assert.deepEqual(files, [entry, member]);
  const beforeHash = computeAppVersionSignature({ root: tmpDir, desktopFiles: files });
  write(member, 'var epoch = 22;\n');
  const afterHash = computeAppVersionSignature({ root: tmpDir, desktopFiles: files });
  assert.notEqual(afterHash.statSig, beforeHash.statSig);
  assert.notEqual(afterHash.hashes.desktop, beforeHash.hashes.desktop);
  assert.equal(afterHash.hashes.mobile, beforeHash.hashes.mobile);
  const reads = [];
  assert.deepEqual(expandSectionFiles(tmpDir, [entry], file => {
    reads.push(file);
    return file === entry ? encodeClassicEntry(descriptor).toString() : null;
  }), files);
  assert.deepEqual(reads, [entry], 'typed member bodies never grant authored marker lookalikes meaning');
});

test('classic v3 app-version rejects malformed references, foreign owner binding and invalid descriptor UTF8', () => {
  const entry = 'fixture/public/js/strict-classic.js';
  const good = epochClassicDescriptor(entry);
  for (const mutate of [
    d => { d.members[0].file = 'fixture/public/js/other/parts/01.js'; },
    d => { d.members[0].mode = '120000'; },
    d => { d.entry = 'fixture/public/js/another.js'; },
    d => { d.entryUrl += '?bad'; },
  ]) {
    const descriptor = structuredClone(good);
    mutate(descriptor);
    const bytes = `// @split-classic-entry v3 served-classic-program\n// ${JSON.stringify(descriptor)}\n`;
    assert.throws(() => expandSectionFiles(tmpDir, [entry], () => bytes), error => /^BC-/.test(error.code));
  }
  const bytes = Buffer.concat([encodeClassicEntry(good).subarray(0, -1), Buffer.from([0xff, 10])]);
  write(entry, bytes);
  assert.throws(() => expandSectionFiles(tmpDir, [entry]), error => /^BC-/.test(error.code));
  // Canonical descriptor string fields are ASCII-only. The existing UTF8 text
  // read may decode an invalid byte to U+FFFD; no such value can pass the shared
  // schema/canonical framing. Keep the original single sync read and its ledger.
  const canonical = encodeClassicEntry(good);
  for (const token of ['fixture/public', '/js/strict-classic.js', good.sourceSha256, 'sourceSha256']) {
    const at = canonical.indexOf(Buffer.from(token));
    assert.notEqual(at, -1);
    const malformed = Buffer.from(canonical);
    malformed[at] = 0xff;
    write(entry, malformed);
    assert.throws(() => expandSectionFiles(tmpDir, [entry]), error => /^BC-/.test(error.code), token);
  }
  const lookalike = 'const example = `\n// @split-classic-entry v3 served-classic-program\n`;\n';
  assert.deepEqual(expandSectionFiles(tmpDir, [entry], () => lookalike), [entry]);
});

// Guard: public/index.html IS the desktop
// page (public/m/index.html + public/m/claim.html are the phone's), and every local
// script/stylesheet a page loads is an ordinary, marker-free URL — no A4 marker line names those
// bytes, so a shell's asset epoch moves for them only when its watch list names them. A file the
// list misses leaves an open tab running the stale bytes it already loaded
// (shouldPromptForClientReload compares exactly this epoch). These tests read the same source the
// server serves, extract every local <script src> / stylesheet href, and require each one to be
// covered by the boot watch list (entries plus their expandSectionFiles sections/parts). The
// desktop test failed on the pre-fix list, which named only ~1 in 6 of the page's assets; the phone
// test failed on its pre-fix list by 72 assets.
//
// Shared extraction: read one HTML entry page's served source and pull every local <script src> /
// <link rel="stylesheet"> URL out of it, resolved to a repo-relative path. Remote/protocol-relative
// URLs are not this repo's bytes and are skipped; the query/hash is dropped; the first spelling of a
// path wins.
function loadedLocalAssets(pageRel) {
  const html = fs.readFileSync(path.join(REPO_ROOT, pageRel), 'utf8');
  const loaded = new Map(); // repo-relative asset -> the raw URL the page spells
  const record = (raw) => {
    if (!raw) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return;
    const clean = raw.split('?')[0].split('#')[0];
    if (!clean) return;
    const rel = `${CTM_DIR}/public/${clean.replace(/^\//, '')}`;
    if (!loaded.has(rel)) loaded.set(rel, raw);
  };
  // Attribute order inside a tag is not fixed, so read each tag whole and pull the one attribute
  // that matters (<script src>, <link rel="stylesheet" href>).
  for (const tag of html.matchAll(/<script\b[^>]*>/g)) {
    const src = /\bsrc\s*=\s*"([^"]*)"/.exec(tag[0]);
    if (src) record(src[1]);
  }
  for (const tag of html.matchAll(/<link\b[^>]*>/g)) {
    if (!/\brel\s*=\s*"stylesheet"/.test(tag[0])) continue;
    const href = /\bhref\s*=\s*"([^"]*)"/.exec(tag[0]);
    if (href) record(href[1]);
  }
  return loaded;
}

// The shared body of both shell guards: every local asset the page loads is covered by the boot
// watch list (entries plus their expandSectionFiles sections/parts) or named in the page's
// deliberate-exclusion map, and every loaded/watched path is a real file.
function assertShellWatchesPageAssets({ label, pageRel, listName, minAssets, deliberatelyUnwatched }) {
  const loaded = loadedLocalAssets(pageRel);
  assert.ok(loaded.size >= minAssets, `the ${label} page loads a broad local asset set (saw ${loaded.size})`);
  // The boot watch list, derived from the entries exactly as server/init/12.js derives it.
  const watched = new Set(expandSectionFiles(REPO_ROOT, shellFilesFromInit(listName)));
  const missing = [...loaded.keys()].filter((rel) => !watched.has(rel) && !deliberatelyUnwatched.has(rel));
  assert.deepEqual(
    missing, [],
    `local ${label} assets ${pageRel} loads but the ${listName} epoch does not watch:\n  ${missing.join('\n  ')}`,
  );
  for (const rel of [...loaded.keys(), ...deliberatelyUnwatched.keys()]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} exists`);
  }
  // Every count in the epoch comes from real files; an entry that names nothing is a typo, not a watch.
  for (const rel of watched) assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} watched but missing`);
}

test('DESKTOP_SHELL_FILES names every local script/stylesheet public/index.html loads', () => {
  // Deliberate exclusions: local URLs index.html loads that must NOT move the desktop epoch. Each
  // entry is `<repo-relative asset> -> <one-line reason>`; keep it small and justified. It is empty
  // today because every local asset the desktop page loads is desktop-shell bytes.
  const DELIBERATELY_UNWATCHED = new Map([
    // example: ['packages/ctm/public/js...', 'why this file is not desktop-shell code'],
  ]);
  assertShellWatchesPageAssets({
    label: 'desktop',
    pageRel: `${CTM_DIR}/public/index.html`,
    listName: 'DESKTOP_SHELL_FILES',
    minAssets: 101,
    deliberatelyUnwatched: DELIBERATELY_UNWATCHED,
  });
});

test('MOBILE_SHELL_FILES names every local script/stylesheet public/m/*.html loads', () => {
  // The phone's two HTML entry pages. claim.html is the only claim-recovery.js consumer; index.html
  // is the app shell. Every local asset either page loads is phone-shell bytes, so the map is empty
  // for the same reason the desktop one is.
  const DELIBERATELY_UNWATCHED = new Map([
    // example: ['packages/ctm/public/m...', 'why this file is not phone-shell code'],
  ]);
  assertShellWatchesPageAssets({
    label: 'phone',
    pageRel: `${CTM_DIR}/public/m/index.html`,
    listName: 'MOBILE_SHELL_FILES',
    minAssets: 100,
    deliberatelyUnwatched: DELIBERATELY_UNWATCHED,
  });
  assertShellWatchesPageAssets({
    label: 'phone claim',
    pageRel: `${CTM_DIR}/public/m/claim.html`,
    listName: 'MOBILE_SHELL_FILES',
    minAssets: 5,
    deliberatelyUnwatched: DELIBERATELY_UNWATCHED,
  });
});

// Lazy loads (both shells): local files a shell loads without a tag in its HTML — a dynamic
// createElement('script') with a local src, new Worker('...'), importScripts('...'), a dynamic
// import('...') or a CSS @import. The tag census above cannot see any of them, so each one is named
// here with `<loader file>:<line>` that loads it and the source text the loader spells. `shells`
// says which asset epoch must move when the file's bytes change. This test asserts each entry is
// (a) watched by every named shell and (b) still spelled by its loader's source — deleting the
// loader fails the test instead of leaving the entry to rot. The line is a locator for a reader,
// deliberately not asserted (a line move in the loader is not a regression); the needle is.
const LAZY_LOADED_ASSETS = Object.freeze([
  // public/js/setup-private-services-github-card.js holds GITHUB_CARD_ASSETS and appends each as a
  // <script> when the GitHub card opens. public/index.html loads the card script by tag; the two it
  // injects are desktop-shell bytes that no tag names.
  { file: `${CTM_DIR}/public/js/setup-github-lifetime.js`, shells: ['desktop'], loader: `${CTM_DIR}/public/js/setup-private-services-github-card.js`, line: 25, needle: '/js/setup-github-lifetime.js' },
  { file: `${CTM_DIR}/public/js/setup-github-accounts.js`, shells: ['desktop'], loader: `${CTM_DIR}/public/js/setup-private-services-github-card.js`, line: 25, needle: '/js/setup-github-accounts.js' },
  // Both shells load image-normalize.js by tag and it spins up this Worker on first use.
  { file: `${CTM_DIR}/public/js/image-normalize-worker.js`, shells: ['desktop', 'mobile'], loader: `${CTM_DIR}/public/js/image-normalize.js`, line: 48, needle: '/js/image-normalize-worker.js' },
  // The worker imports the shared decision module.
  { file: `${CTM_DIR}/public/js/image-normalize-decision.js`, shells: ['desktop', 'mobile'], loader: `${CTM_DIR}/public/js/image-normalize-worker.js`, line: 19, needle: '/js/image-normalize-decision.js' },
  // The desktop's client-health worker + the core it imports.
  { file: `${CTM_DIR}/public/js/client-health-worker.js`, shells: ['desktop'], loader: `${CTM_DIR}/public/js/client-health-main.js`, line: 1404, needle: 'js/client-health-worker.js' },
  { file: `${CTM_DIR}/public/js/client-health-core.js`, shells: ['desktop'], loader: `${CTM_DIR}/public/js/client-health-worker.js`, line: 4, needle: 'client-health-core.js' },
  // machine-access.css is loaded by tag on both shells and @imports this stylesheet.
  { file: `${CTM_DIR}/public/css/machine-hub.css`, shells: ['desktop', 'mobile'], loader: `${CTM_DIR}/public/css/machine-access.css`, line: 17, needle: '/css/machine-hub.css' },
  // public/m/machines.js pulls the shared diff algorithm in the browser only when a diff is shown
  // (the desktop page loads prompt-diff.js by tag instead).
  { file: `${CTM_DIR}/public/js/prompt-diff.js`, shells: ['mobile'], loader: `${CTM_DIR}/public/m/machines.js`, line: 1787, needle: '/js/prompt-diff.js' },
  // public/m/app.js dynamic-imports the More tab's module on first open.
  { file: `${CTM_DIR}/public/m/more.js`, shells: ['mobile'], loader: `${CTM_DIR}/public/m/app.js`, line: 4204, needle: './more.js' },
]);

test('LAZY_LOADED_ASSETS are watched and their loaders still reference them', () => {
  const watched = {
    desktop: new Set(expandSectionFiles(REPO_ROOT, shellFilesFromInit('DESKTOP_SHELL_FILES'))),
    mobile: new Set(expandSectionFiles(REPO_ROOT, shellFilesFromInit('MOBILE_SHELL_FILES'))),
  };
  for (const entry of LAZY_LOADED_ASSETS) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, entry.file)), `${entry.file} exists`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, entry.loader)), `${entry.loader} exists`);
    const loader = fs.readFileSync(path.join(REPO_ROOT, entry.loader), 'utf8');
    assert.ok(loader.includes(entry.needle), `${entry.loader}:${entry.line} still references ${entry.needle}`);
    for (const shell of entry.shells) {
      assert.ok(watched[shell].has(entry.file), `${entry.file} watched by the ${shell} epoch`);
    }
  }
});
