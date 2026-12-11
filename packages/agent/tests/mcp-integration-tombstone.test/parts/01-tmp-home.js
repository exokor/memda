'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { POINTERS_FILE } = require('@memda/shared/platform/links.js');
const { projectBinDirName, resolveAgentDir } = require('@memda/shared/repo-root.js');
const RAW_NODE = '/opt/memda-raw24/bin/node';
// The script-directory name is the tree's own fact (packages/shared/repo-root.js), never a spelled layout
// segment: it is the one thing a fixture must join to reach a payload script.
const AGENT_BIN_DIR = projectBinDirName(resolveAgentDir(__dirname));



function tmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-tombstone-home-'));
}

function seedBaseFixture(homeDir) {
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  const codexDir = path.join(homeDir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), '');
}

function writeTombstones(homeDir, removed) {
  const memdaDir = path.join(homeDir, '.memda');
  fs.mkdirSync(memdaDir, { recursive: true });
  fs.writeFileSync(path.join(memdaDir, 'mcp-removed.json'), JSON.stringify({ removed }));
}

function opts(homeDir, extra = {}) {
  return { homeDir, includeAgentInstructions: false, includeProjectConfigs: false, ...extra };
}

function byTool(results, tool) {
  return results.find((r) => r.tool === tool);
}

// No TOML parser is a repo dependency; check the managed table line-by-line:
// every non-blank, non-comment line is a header or `key = value` with
// balanced quotes/brackets, and no key repeats within one table.
function assertTomlShape(text) {
  const seen = new Set();
  let table = '';
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    if (t.startsWith('[')) {
      assert.ok(/^\[[^\]]+\]$/.test(t), `bad header: ${t}`);
      assert.ok(!seen.has(`H:${t}`), `duplicate table ${t}`);
      seen.add(`H:${t}`);
      table = t;
      continue;
    }
    const m = t.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    assert.ok(m, `bad line: ${t}`);
    assert.ok(!seen.has(`${table}:${m[1]}`), `duplicate key ${m[1]} in ${table}`);
    seen.add(`${table}:${m[1]}`);
    assert.equal((m[2].match(/"/g) || []).length % 2, 0, `unbalanced quotes: ${t}`);
    assert.equal((m[2].match(/\[/g) || []).length, (m[2].match(/\]/g) || []).length, `unbalanced brackets: ${t}`);
  }
}

function codexOpts(homeDir) {
  return opts(homeDir, { stdioScript: '/tmp/memda-mcp-stdio.js' });
}

function parseFails(text, format) {
  try {
    S.parseClientConfig(text, { format });
    return null;
  } catch (error) {
    return error;
  }
}

function loadOwnAuthority({ managedRuntime, releaseFilesystem }) {
  const source = fs.readFileSync(S.OWN_AUTHORITY_FILENAME, 'utf8');
  const context = {
    require: (id) => {
      if (id === 'node:fs') return fs;
      if (id === 'node:path') return path;
      // Matched by module file, not by the whole specifier: the OSS export rewrites the module's
      // cross-package require ('../../shared/x.js' -> a workspace specifier), never this test's text.
      if (typeof id === 'string' && id.endsWith('/managed-runtime.js')) return managedRuntime;
      if (typeof id === 'string' && id.endsWith('/release-filesystem.js')) return releaseFilesystem;
      throw new Error('unexpected require in the own authority module');
    },
    module: { exports: {} },
    // The module reads `process.platform` for its platform-dependent slot spelling (its injectable
    // `platform` option defaults to it). A `vm` context has no `process` of its own, so the host
    // build's is provided -- the module resolves only `platform` from it.
    process,
    __filename: S.OWN_AUTHORITY_FILENAME,
    __dirname: path.dirname(S.OWN_AUTHORITY_FILENAME),
  };
  vm.runInNewContext(source, context, { filename: S.OWN_AUTHORITY_FILENAME });
  return context.module.exports;
}

// The Memda entry directory inside a slot / flat payload, read from the module under test
// (`ownSlotEntryDir`) so the fixtures follow the layout the module itself expects: `memda` in the
// tools tree, `packages/agent` in the open-source export. The compatibility link at the installation
// root keeps its own `memda` name either way.
let ownEntryDirCache = null;
function ownEntryDir() {
  if (ownEntryDirCache === null) {
    ownEntryDirCache = loadOwnAuthority({ managedRuntime: {}, releaseFilesystem: {} }).ownSlotEntryDir();
  }
  return ownEntryDirCache;
}

// A test seam for `inspectReleaseOwnership`, expressing the SAME read-only law
// over a real temporary layout: a canonical root and `current` pointing at a
// relative `releases/<slot>` that is a real non-link directory.
function readOwnershipSeam() {
  return {
    inspectReleaseOwnership(installRoot) {
      const real = fs.realpathSync(installRoot);
      if (!fs.statSync(real).isDirectory()) throw new Error('unowned root');
      const layout = {
        installRoot: real,
        releasesDir: path.join(real, 'releases'),
        currentLink: path.join(real, 'current'),
        previousLink: path.join(real, 'previous'),
      };
      let current = null;
      let linkStat = null;
      try { linkStat = fs.lstatSync(layout.currentLink); } catch { linkStat = null; }
      if (linkStat && linkStat.isSymbolicLink()) {
        const target = fs.readlinkSync(layout.currentLink);
        const prefix = `releases${path.sep}`;
        if (target.startsWith(prefix) && target === path.join('releases', target.slice(prefix.length))) {
          const slotId = target.slice(prefix.length);
          const slotDir = path.join(layout.releasesDir, slotId);
          let slotStat = null;
          try { slotStat = fs.lstatSync(slotDir); } catch { slotStat = null; }
          if (slotStat && slotStat.isDirectory() && !slotStat.isSymbolicLink()) {
            current = { slotId, target, slotDir };
          }
        }
      }
      return { layout, rootExists: true, pointers: { current, previous: null } };
    },
  };
}

// The root's OWN declared role/receipt DATA, written as a REAL bounded metadata leaf (a regular
// non-link `package.json`), exactly the one the canonical reader reads. A PUBLIC role needs a MODERN
// captured install receipt (`memdaInstallReceipt.buildRuntime`, i.e. `available: true` plus the
// retained capture); a SOURCE role is the unmanaged declaration.
function writeOwnReceipt(codeRoot, { command = RAW_NODE, role = 'public' } = {}) {
  const manifest = {
    name: 'memda',
    version: '0.0.0',
    memdaRuntime: role === 'source'
      ? { schemaVersion: 1, role: 'source' }
      : { schemaVersion: 1, role: 'public', policySha256: 'c'.repeat(64) },
  };
  // A SOURCE root is a checkout, not an installed payload: it carries no install receipt at all.
  if (role !== 'source') {
    manifest.memdaInstallReceipt = {
      buildRuntime: { available: true, selectedPath: command, execPath: command },
    };
  }
  fs.writeFileSync(path.join(codeRoot, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function readOwnManifest(codeRoot) {
  const pkgPath = path.join(codeRoot, 'package.json');
  let stat;
  try { stat = fs.lstatSync(pkgPath); } catch { throw new Error('installed package metadata is missing'); }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('installed package metadata is unreadable');
  try { return JSON.parse(fs.readFileSync(pkgPath, 'utf8')); }
  catch { throw new Error('installed package metadata is malformed'); }
}

// A test seam for the canonical managed-runtime reader: the role/receipt DATA the caller's own code
// root declares, plus the fresh-probe and bookend outcomes the foundation owner would report.
//
// The seam keeps the ONE gate that decides whether a code root is even ELIGIBLE for a managed layout:
// the root must carry a real `package.json` (regular, non-link) declaring its own role, and a PUBLIC
// role must carry a MODERN captured receipt. A bare public template directory has no such metadata, so
// this seam refuses it -- exactly as the canonical reader does -- and NO layout is ever considered for
// it (never a source/PATH downgrade). The seam does not reproduce the ten-field/seven-field
// validation, the probe or the raw hashing; those stay the shared owner's, and ROOT's real
// Node-24/Node-25 runs are the qualification claim, not this file.
function managedRuntimeSeam({ role = 'public' } = {}) {
  return {
    readExpectedManagedRuntimeContext(codeRoot) {
      if (typeof codeRoot !== 'string' || !path.isAbsolute(codeRoot)) throw new Error('code root');
      const physical = fs.realpathSync(codeRoot);
      const manifest = readOwnManifest(physical);
      if (role === 'source') {
        return { schemaVersion: 1, role: 'source', codeRoot: physical, capture: null, npmRunner: null };
      }
      if (role !== 'public') {
        // An unknown role is reported as DATA so the OWNER's own finite role check decides.
        return { schemaVersion: 1, role, codeRoot: physical, capture: null, npmRunner: null };
      }
      const declared = manifest.memdaRuntime;
      if (!declared || declared.role !== 'public') throw new Error('managed runtime role is missing or malformed');
      const receipt = manifest.memdaInstallReceipt;
      if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)
          || !Object.prototype.hasOwnProperty.call(receipt, 'buildRuntime')) {
        throw new Error('managed public runtime has no captured install receipt');
      }
      const execPath = receipt.buildRuntime && receipt.buildRuntime.execPath;
      if (typeof execPath !== 'string' || !path.isAbsolute(execPath)) {
        throw new Error('managed public runtime receipt is unavailable');
      }
      return {
        schemaVersion: 1,
        role: 'public',
        codeRoot: physical,
        capture: { schemaVersion: 1, selectedPath: execPath, execPath, selectionSha256: 'a'.repeat(64) },
        npmRunner: null,
        manifestSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(physical, 'package.json'))).digest('hex'),
      };
    },
    async verifyManagedRuntimeContextAsync(context) {
      return { schemaVersion: 1, role: context.role };
    },
    // The cheap bookend the shared owner implements: re-check the ORIGINAL admitted metadata (its
    // digest) and re-project the stored selection. Later reads COMPARE, they never rebind.
    assertContextSelection(context) {
      const current = crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(context.codeRoot, 'package.json'))).digest('hex');
      if (context.manifestSha256 !== undefined && current !== context.manifestSha256) {
        throw new Error('managed runtime policy DATA changed since it was admitted');
      }
      return true;
    },
  };
}

// The REAL shared release-filesystem admission owner, so a test that must not restate a layout law
// (the win32 pointer set) exercises the shipped reader end to end instead of a seam.
function realReleaseFilesystem() {
  return require('@memda/shared/release-filesystem.js');
}

function ownAuthorityApi(overrides = {}) {
  return loadOwnAuthority({
    managedRuntime: managedRuntimeSeam(overrides.managedRuntime || {}),
    releaseFilesystem: overrides.releaseFilesystem || readOwnershipSeam(),
  });
}

// The two spellings of ONE physical installation: the explicit installation
// root the installer CLI passes, and the release slot a daemon/CTM process's
// own module root resolves to.
function installPaths(installRoot) {
  const real = fs.realpathSync(installRoot);
  const currentSlot = fs.realpathSync(path.join(real, 'current'));
  return {
    installRoot: real,
    currentSlot,
    slotDir: currentSlot,
    script: path.join(real, 'memda', 'bin', 'memda-mcp-stdio.js'),
    slotScript: path.join(currentSlot, ownEntryDir(), 'bin', 'memda-mcp-stdio.js'),
  };
}

// A real temporary installation: two release slots, the authored `current`
// pointer and the authored `memda` -> `current/memda` compatibility link.
//
// `platform: 'win32'` writes the SAME installation in its native Windows shape: the pointer
// SET is the `pointers.json` fact and there is NO `current`/`previous`/`memda` directory entry at
// all, because a directory link is never traversable there (the installer's compatibility phase
// SKIPS every `{ type: 'dir' }` row) and the installer names the ACTIVE RELEASE instead.
function writeManagedInstall(installRoot, { current = 's0', slots = ['s0', 's1'], platform = 'posix' } = {}) {
  for (const slotId of slots) {
    const slotDir = path.join(installRoot, 'releases', slotId);
    const binDir = path.join(slotDir, ownEntryDir(), 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'memda-mcp-stdio.js'), `// slot ${slotId}\n`);
    // The slot's OWN qualified public metadata: the canonical reader refuses a code root with no
    // modern captured receipt, so a slot fixture that is meant to be admitted must carry one.
    writeOwnReceipt(slotDir);
  }
  if (platform === 'win32') {
    for (const dir of ['.state', path.join('.state', 'config'), '.staging', 'receipts']) {
      fs.mkdirSync(path.join(installRoot, dir), { recursive: true });
    }
    writePointerSet(installRoot, { current: path.join('releases', current), previous: null });
    return installRoot;
  }
  fs.symlinkSync(path.join('releases', current), path.join(installRoot, 'current'));
  fs.symlinkSync(path.join('current', ownEntryDir()), path.join(installRoot, 'memda'));
  return installRoot;
}

// The win32 pointer SET fact, exactly as `packages/installer/lib/release-slots-win32.js#writePointer`
// maintains it (the stored targets are relative `releases/<slot>` spellings).
function writePointerSet(installRoot, { current = null, previous = null } = {}) {
  fs.writeFileSync(
    path.join(installRoot, POINTERS_FILE),
    `${JSON.stringify({ schema: 1, current, previous }, null, 2)}\n`,
  );
}

// The two win32 spellings of the SAME installation: the installer names the ACTIVE RELEASE's own
// payload script (there is no `<install>/memda` entry to name), and a daemon's own module root IS
// that release slot directory.
function win32Paths(installRoot, { current = 's0' } = {}) {
  const real = fs.realpathSync(installRoot);
  const slotDir = path.join(real, 'releases', current);
  return {
    installRoot: real,
    slotDir,
    script: path.join(slotDir, ownEntryDir(), AGENT_BIN_DIR, 'memda-mcp-stdio.js'),
  };
}

// The OTHER spelling of the SAME payload script: the POSIX-style installation-root compatibility path
// a caller would name, which a win32 installation never creates and the own authority must therefore
// refuse. Built from the same derived names, so no layout segment is spelled here.
function posixCompatSpelling(installRoot) {
  return path.join(fs.realpathSync(installRoot), ownEntryDir(), AGENT_BIN_DIR, 'memda-mcp-stdio.js');
}

// A real temporary FLAT public payload: the payload's own `packages/agent/bin/memda-mcp-stdio.js` over real
// non-link directories, NO installer control at the root and the root's own qualified public metadata.
function writeFlatPayload(root, { command = RAW_NODE, receipt = true } = {}) {
  const binDir = path.join(root, ownEntryDir(), 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'memda-mcp-stdio.js'), '// flat\n');
  if (receipt) writeOwnReceipt(root, { command });
  return root;
}

// A real temporary FLAT payload directory, always removed.
async function withFlatPayload(fn, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-own-authority-flat-'));
  writeFlatPayload(root, options);
  try {
    return await fn(root);
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  }
}

function flatScriptOf(root) {
  return path.join(fs.realpathSync(root), ownEntryDir(), 'bin', 'memda-mcp-stdio.js');
}

// A real temporary installation of one named shape; always removed.
async function withInstall(prefix, fn, options) {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  writeManagedInstall(installRoot, options);
  try {
    return await fn(installRoot);
  } finally {
    try { fs.rmSync(installRoot, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
  }
}

// ---------------------------------------------------------------------------
// Arrays of tables are valid TOML
// 1.0 and the live ~/.codex/config.toml contains them (the Codex hooks
// construct). An `array-table` node stays OPAQUE — nothing under it is decoded,
// indexed or editable — but a REPEATED `[[a]]` appends another source entry
// instead of refusing, and a header whose path passes THROUGH an array-table
// (`[[a.b]]`, `[a.b]`) is absorbed into it.
// ---------------------------------------------------------------------------

// Synthetic (no user values): the Codex hooks construct — two SessionStart
// elements, EACH with its own nested hooks entry — then `[hooks.state]` with
// two quoted per-file trust sub-tables, then a Memda MCP block.
function codexHooksFixture() {
  return [
    'model = "gpt-5"',
    '',
    '[[hooks.SessionStart]]',
    'matcher = "startup|resume|clear|compact"',
    '',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    'command = "/path/to/hook-a"',
    '',
    '[[hooks.SessionStart]]',
    'matcher = "startup"',
    '',
    '[[hooks.SessionStart.hooks]]',
    'type = "command"',
    'command = "/path/to/hook-b"',
    '',
    '[hooks.state]',
    '',
    '[hooks.state."/x/config.toml:session_start:0:0"]',
    'trusted_hash = "sha256:00"',
    '',
    '[hooks.state."/x/config.toml:session_start:1:0"]',
    'trusted_hash = "sha256:00"',
    '',
    '[mcp_servers."memda"]',
    `command = ${JSON.stringify(S.memdaMcpStdioConfig().command)}`,
    `args = [${JSON.stringify(S.memdaMcpStdioScript())}]`,
    'enabled = true',
    '',
  ].join('\n');
}
exports.tmpHome = tmpHome;
exports.seedBaseFixture = seedBaseFixture;
exports.writeTombstones = writeTombstones;
exports.opts = opts;
exports.byTool = byTool;
exports.assertTomlShape = assertTomlShape;
exports.codexOpts = codexOpts;
exports.parseFails = parseFails;
exports.loadOwnAuthority = loadOwnAuthority;
exports.ownEntryDir = ownEntryDir;
exports.readOwnershipSeam = readOwnershipSeam;
exports.writeOwnReceipt = writeOwnReceipt;
exports.readOwnManifest = readOwnManifest;
exports.managedRuntimeSeam = managedRuntimeSeam;
exports.ownAuthorityApi = ownAuthorityApi;
exports.realReleaseFilesystem = realReleaseFilesystem;
exports.installPaths = installPaths;
exports.writeManagedInstall = writeManagedInstall;
exports.writePointerSet = writePointerSet;
exports.win32Paths = win32Paths;
exports.posixCompatSpelling = posixCompatSpelling;
exports.writeFlatPayload = writeFlatPayload;
exports.withFlatPayload = withFlatPayload;
exports.flatScriptOf = flatScriptOf;
exports.withInstall = withInstall;
exports.codexHooksFixture = codexHooksFixture;
