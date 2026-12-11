'use strict';
// @test-inputs: ../tools/generate-route-golden.js ../tools/lib-repo-layout.js ../tools/logical-source.js ../tools/lib/lint-mask.js ../packages/ctm/lint/route-golden.json ../tools/logical-source/

// Route-golden generator, layout + split awareness.
//
// tools/generate-route-golden.js used to resolve its project directory from a literal
// `path.join(__dirname, '..', 'packages/ctm')` and to read whatever `server.js`
// happened to hold. The OSS export moves that directory to `packages/ctm/` and renames
// the script's own directory to `tools/`, so the literal join resolved to a path that
// does not exist there -- and after the split, `server.js` is only a loader, so the
// `_handleHttpRequest` scan found nothing even in tools.
//
// The two tests below pin both halves: the CTM directory comes from the layout resolver
// (tools/lib-repo-layout.js), and the scanned text is the LOGICAL source of a split entry
// (tools/logical-source.js: manifest + plan + parts), in this checkout and in an
// export-shaped fixture with no `packages/ctm/` directory at all.
//
// Fixtures are temp trees; nothing here writes into the checkout.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..');
const generator = require('../tools/generate-route-golden.js');
const { CTM_DIR_CANDIDATES } = require('../packages/shared/repo-root');
// The CTM project's directory as THIS tree spells it -- `packages/ctm/` here, `packages/ctm/`
// in the OSS export -- so the expectation below is the layout's, never a written-down name.
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout.js');
const { BIN_DIR_CANDIDATES } = require('../packages/shared/repo-root.js');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// The export's own spellings, for the export-shaped fixture below (which has no
// `packages/ctm/` directory in either tree): the workspace-directory name a project carries
// in the layout table, and the directory name the export gives this tree's bin dir -- the LAST
// candidate packages/shared/repo-root.js probes, which is that name in both trees. Read off the resolvers,
// never written down.
const workspaceDir = (project) => [...NAME_TO_PROJECT].find(([name, id]) => id === project && name.includes('/') && !name.startsWith('@'))[0];
const EXPORT_CTM_DIR = workspaceDir(NAME_TO_PROJECT.get('@memda/ctm'));
const EXPORT_BIN_DIR = BIN_DIR_CANDIDATES[BIN_DIR_CANDIDATES.length - 1];

// Files the fixture tree carries a copy of. tools/ -> tools/ is the export's own rename
// (the export's routing config), so the fixture spells it the way the export does.
const COPIED = [
  ['tools/generate-route-golden.js', `${EXPORT_BIN_DIR}/generate-route-golden.js`],
  ['tools/lib-repo-layout.js', `${EXPORT_BIN_DIR}/lib-repo-layout.js`],
  ['tools/logical-source.js', `${EXPORT_BIN_DIR}/logical-source.js`],
  ['tools/logical-source', `${EXPORT_BIN_DIR}/logical-source`],
  ['tools/lib/lint-mask.js', 'tools/lib/lint-mask.js'],
];

const SERVER_SOURCE = `'use strict';
async function _handleHttpRequest(url, res) {
  if (url.pathname === '/api/alpha') return res.end('alpha');
  return handleApi(url, res);
}

async function handleApi(url, res) {
  if (url.pathname.startsWith('/api/beta/')) return res.end('beta');
  return res.end('none');
}
`;

// The same two functions in the split shape: the entry is only a loader, the dispatcher
// lives in one part, and the plan puts the part's two top-level statements back in their
// original positions -- so the logical view is the pre-split program above.
const ENTRY_LOADER = `'use strict';
module.exports = require('./server/state.js');
`;
const ENTRY_STATE = `'use strict';
module.exports = {};
`;
const PART_SOURCE = `async function _handleHttpRequest(url, res) {
  if (url.pathname === '/api/alpha') return res.end('alpha');
  return handleApi(url, res);
}

async function handleApi(url, res) {
  if (url.pathname.startsWith('/api/beta/')) return res.end('beta');
  return res.end('none');
}
`;

function writeFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
}

// A tree shaped like the export: root manifest with `workspaces: ["packages/*"]`, the CTM
// project at `packages/ctm/`, the entry scripts at `tools/`. Deliberately NO
// `packages/ctm/` directory: the literal join the generator used to carry has
// nothing to resolve against here.
function exportFixture(t, { split }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'route-golden-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const [from, to] of COPIED) {
    const dest = path.join(root, ...to.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, from), dest, { recursive: true });
  }

  writeFiles(root, {
    'package.json': '{"name":"memda","private":true,"workspaces":["packages/*"]}\n',
    [`${EXPORT_CTM_DIR}/package.json`]: '{"name":"@memda/ctm","version":"0.0.0"}\n',
    // The table scan's router; the fixture register()s nothing, so `table` is empty.
    [`${EXPORT_CTM_DIR}/lib/api-router.js`]: `'use strict';
const routes = [];
function listRegisteredRoutes() { return routes.slice(); }
module.exports = { listRegisteredRoutes };
`,
  });

  if (!split) {
    writeFiles(root, { [`${EXPORT_CTM_DIR}/server.js`]: SERVER_SOURCE });
    return root;
  }

  writeFiles(root, {
    [`${EXPORT_CTM_DIR}/server.js`]: ENTRY_LOADER,
    [`${EXPORT_CTM_DIR}/server/state.js`]: ENTRY_STATE,
    [`${EXPORT_CTM_DIR}/server/parts/01-dispatch.js`]: PART_SOURCE,
    // The split manifest (tools/split-file.js writes the same shape) and its plan of record; the
    // normalized read needs both. Paths are repo-root-relative, posix.
    'lint/split-manifests/packages-ctm-server.json': `${JSON.stringify({
      version: 1,
      entry: `${EXPORT_CTM_DIR}/server.js`,
      kind: 'cjs',
      planSha256: '0'.repeat(64),
      state: `${EXPORT_CTM_DIR}/server/state.js`,
      files: [`${EXPORT_CTM_DIR}/server.js`, `${EXPORT_CTM_DIR}/server/state.js`, `${EXPORT_CTM_DIR}/server/parts/01-dispatch.js`],
      names: {},
      splices: [],
    }, null, 2)}\n`,
    'lint/split-plans/packages-ctm-server.json': `${JSON.stringify({
      kind: 'cjs',
      layout: { dir: `${EXPORT_CTM_DIR}/server`, parts: 'parts', init: 'init', state: 'state.js' },
      state: { pure: [], bound: [], mutable: [], kinds: {} },
      // Two ranges: the two top-level statements (lines 1-4 and 4-9 of the part), which is
      // what the splitter records from the pre-split file.
      parts: [{ id: '01-dispatch', alias: 'p01', names: ['_handleHttpRequest', 'handleApi'], ranges: [[1, 4], [4, 9]] }],
      init: [],
    }, null, 2)}\n`,
  });
  // The normalized read parses the parts with acorn (tools/logical-source.js); the fixture
  // has no install of its own, so it borrows this checkout's. Without it the reader falls
  // back to load order, which still finds the functions -- the assertion below holds either
  // way, and the test reports which view it read.
  const acorn = path.join(REPO_ROOT, 'node_modules', 'acorn');
  if (fs.existsSync(acorn)) {
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    fs.symlinkSync(acorn, path.join(root, 'node_modules', 'acorn'), 'dir');
  }
  return root;
}

function runGenerator(root) {
  const stdout = execFileSync(process.execPath, [path.join(root, EXPORT_BIN_DIR, 'generate-route-golden.js')], {
    cwd: root,
    encoding: 'utf8',
  });
  return { stdout, golden: JSON.parse(fs.readFileSync(path.join(root, 'packages', 'ctm', 'lint', 'route-golden.json'), 'utf8')) };
}

const EXPECTED_CHAIN = [
  { kind: 'exact', spec: '/api/alpha' },
  { kind: 'prefix', spec: '/api/beta/' },
];

test('route golden: this checkout scans the logical server.js and reproduces the committed golden byte-for-byte', () => {
  const source = generator.readServerSource();
  assert.match(source, /^async function _handleHttpRequest\(/m, 'the logical view still carries the dispatcher');
  assert.equal(generator.CTM_DIR, CTM_DIR, 'the CTM directory is derived from the layout, not written down');
  assert.equal(generator.SERVER_ENTRY_REL, `${generator.CTM_DIR}/server.js`);
  assert.equal(path.dirname(generator.GOLDEN_PATH), path.join(REPO_ROOT, generator.CTM_DIR, 'lint'));

  const chain = generator.buildChain(source);
  const table = generator.buildTable();
  const union = Array.from(new Set([...chain.map((e) => e.spec), ...table.map((e) => e.spec)])).sort();
  const regenerated = `${JSON.stringify({ chain, table, union }, null, 2)}\n`;
  assert.equal(regenerated, fs.readFileSync(generator.GOLDEN_PATH, 'utf8'),
    'regenerating in memory must equal the checked-in golden byte-for-byte (no diff)');
});

test('route golden: an unsplit export layout (packages/ctm) resolves its project from the layout', (t) => {
  const root = exportFixture(t, { split: false });

  const { stdout, golden } = runGenerator(root);

  const legacyCtmDir = CTM_DIR_CANDIDATES.find((dir) => dir !== CTM_DIR_CANDIDATES[CTM_DIR_CANDIDATES.length - 1]);
  if (legacyCtmDir) assert.equal(fs.existsSync(path.join(root, legacyCtmDir)), false, 'the fixture carries no legacy project directory');
  assert.match(stdout, /^chain: 2 entries$/m, stdout);
  assert.deepEqual(golden.chain, EXPECTED_CHAIN);
  assert.deepEqual(golden.table, []);
  assert.deepEqual(golden.union, ['/api/alpha', '/api/beta/']);
});

test('route golden: a split export layout is scanned through the parts (logical source)', (t) => {
  const root = exportFixture(t, { split: true });
  // The entry the generator would have read as-is carries no dispatcher at all.
  assert.doesNotMatch(fs.readFileSync(path.join(root, EXPORT_CTM_DIR, 'server.js'), 'utf8'), /_handleHttpRequest/);

  const { stdout, golden } = runGenerator(root);

  assert.match(stdout, /^chain: 2 entries$/m, stdout);
  assert.deepEqual(golden.chain, EXPECTED_CHAIN);
  assert.deepEqual(golden.union, ['/api/alpha', '/api/beta/']);
});
