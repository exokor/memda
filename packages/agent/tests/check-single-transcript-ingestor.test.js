'use strict';

// The single-ingestor lint against fixture
// trees in temp dirs. The lint takes --root, so these tests never edit real files.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  findTranscriptRootLiterals, PERMANENT_ALLOWLIST, FORBIDDEN_EXISTING_FILES, discoverPlugins, main,
} = require('../scripts/check-single-transcript-ingestor');
const { resolveRepoRoot } = require('@memda/shared/repo-root');

// This project's directory under the repo root, taken from the layout rather than spelled out.
const PROJECT_DIR = path.relative(resolveRepoRoot(__dirname), path.resolve(__dirname, '..'));

const roots = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function fixture(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-single-ingestor-')));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    // a null body names a directory the allowlist expects to exist
    if (body === null) { fs.mkdirSync(path.join(root, rel), { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

// A repo-shaped fixture (project tree + plugins tree) whose project tree already carries every
// built-in allowlist path, so the built-in list resolves there and only the plugin-declared
// entries under test can produce findings.
function repoFixture(files) {
  const builtin = {};
  for (const entry of PERMANENT_ALLOWLIST) builtin[`${PROJECT_DIR}/${entry}`] = entry.endsWith('/') ? null : 'module.exports = 1;\n';
  const root = fixture({ ...builtin, ...files });
  return { root, memda: path.join(root, PROJECT_DIR) };
}

function pluginConfig(section) {
  return JSON.stringify({ 'single-transcript-ingestor': section });
}

// Runs the CLI entry point in-process; returns its exit code and what it wrote to stdout/stderr.
function run(root, extra = []) {
  const out = [];
  const err = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  try {
    const status = main(root ? ['--root', root, ...extra] : extra);
    return { status, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = realLog;
    console.error = realError;
  }
}

function allowlistFile(root, entries) {
  const file = path.join(root, '..', `allow-${path.basename(root)}.json`);
  fs.writeFileSync(file, JSON.stringify(entries));
  roots.push(file);
  return file;
}

const ROOT_JOIN = "const p = require('node:path').join(home, '.claude', 'projects');\n";

test('the real tree passes', () => {
  const result = run(null);
  assert.equal(result.status, 0, result.stderr);
});

test('a transcript-root path in a non-allowlisted file exits 1 naming file:line', () => {
  const root = fixture({ 'memory/consolidation.js': `'use strict';\n\n${ROOT_JOIN}` });
  const result = run(root, ['--allowlist-file', allowlistFile(root, [])]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /memory\/consolidation\.js:3 transcript-root literal "\.claude"/);
  assert.match(result.stderr, /memory\/consolidation\.js:3 transcript-root literal "projects"/);
});

test('the same text in a comment does not trip the lint', () => {
  const root = fixture({
    'memory/consolidation.js': `'use strict';\n// ${ROOT_JOIN}/* ${ROOT_JOIN} */\nmodule.exports = 1;\n`,
  });
  const result = run(root, ['--allowlist-file', allowlistFile(root, [])]);
  assert.equal(result.status, 0, result.stderr);
});

test('the env names and single-string roots are caught, in strings and as identifiers', () => {
  assert.deepEqual(findTranscriptRootLiterals("const a = env.CODEX_HOME;").map((h) => h.literal), ['CODEX_HOME']);
  assert.deepEqual(findTranscriptRootLiterals("const a = '~/.codex/sessions';").map((h) => h.literal), ['.codex/sessions']);
  assert.deepEqual(findTranscriptRootLiterals("db.prepare('SELECT 1 FROM sessions');"), []);
  assert.deepEqual(findTranscriptRootLiterals("const t = 'sessions', u = 'projects';"), [], 'bare segments alone are table names');
});

test('allowlisted files and directories are skipped; test directories are not scanned', () => {
  const root = fixture({
    'llm/codex-cli.js': ROOT_JOIN,
    'sources/ingest.js': ROOT_JOIN,
    'tests/fixture.test.js': ROOT_JOIN,
    'memory/clean.js': "module.exports = 1;\n",
  });
  const result = run(root, ['--allowlist-file', allowlistFile(root, ['llm/codex-cli.js', 'sources/'])]);
  assert.equal(result.status, 0, result.stderr);
});

test('an allowlist entry naming a file that does not exist exits 1', () => {
  const root = fixture({ 'memory/clean.js': 'module.exports = 1;\n' });
  const result = run(root, ['--allowlist-file', allowlistFile(root, ['llm/gone.js'])]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /allowlist entry names a file that does not exist: llm\/gone\.js/);
});

test('every built-in allowlist entry exists in the real tree (the lint enforces this on itself)', () => {
  const real = path.resolve(__dirname, '..');
  for (const entry of PERMANENT_ALLOWLIST) assert.ok(fs.existsSync(path.join(real, entry)), `${entry} must exist`);
  // core names no plugin: exemptions a plugin needs come from its own lint-allowlists.json
  assert.ok(!PERMANENT_ALLOWLIST.some((entry) => entry.startsWith('plugins/')), 'no plugin path in the built-in allowlist');
});

test('a plugin-declared scanRoot is scanned and findings stay repo-relative', () => {
  const { memda } = repoFixture({
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'] }),
    'plugins/demo/src/harvester.js': ROOT_JOIN,
  });
  const result = run(memda);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /plugins\/demo\/src\/harvester\.js:1 transcript-root literal "\.claude"/);
  assert.match(result.stderr, /plugins\/demo\/src\/harvester\.js:1 transcript-root literal "projects"/);
});

test('a plugin-declared allow entry suppresses its finding; an explicit allowlist still replaces everything', () => {
  const files = {
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'], allow: ['src/harvester.js'] }),
    'plugins/demo/src/harvester.js': ROOT_JOIN,
  };
  const { memda } = repoFixture(files);
  assert.equal(run(memda).status, 0);
  // --allowlist-file replaces the built-in list and the plugin entries with it
  const replaced = run(memda, ['--allowlist-file', allowlistFile(memda, [])]);
  assert.equal(replaced.status, 1);
  assert.match(replaced.stderr, /plugins\/demo\/src\/harvester\.js:1 transcript-root literal "\.claude"/);
});

test('a plugin allow entry naming a missing file is reported', () => {
  const { memda } = repoFixture({
    'plugins/demo/lint-allowlists.json': pluginConfig({ scanRoots: ['src'], allow: ['src/gone.js'] }),
    'plugins/demo/src/harvester.js': 'module.exports = 1;\n',
  });
  const result = run(memda);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /allowlist entry names a file that does not exist: plugins\/demo\/src\/gone\.js/);
});

test('a repo with no plugins directory scans core only, with no error', () => {
  const { memda } = repoFixture({ [`${PROJECT_DIR}/memory/clean.js`]: 'module.exports = 1;\n' });
  const result = run(memda);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /malformed plugin lint allowlist/);
});

test('a malformed plugin allowlist file is reported with its path', () => {
  const { memda } = repoFixture({ 'plugins/demo/lint-allowlists.json': '{ "single-transcript-ingestor": ' });
  const result = run(memda);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /malformed plugin lint allowlist plugins\/demo\/lint-allowlists\.json: not valid JSON/);
});

test('the real repo discovers valid plugin declarations', () => {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const plugins = discoverPlugins(repoRoot);
  assert.deepEqual(plugins.problems, []);
  for (const entry of plugins.allow) assert.ok(fs.existsSync(path.join(repoRoot, entry)), `${entry} must exist`);
  for (const { dir, prefix } of plugins.scanRoots) {
    assert.ok(prefix.startsWith('plugins/'), prefix);
    assert.ok(fs.statSync(dir).isDirectory(), dir);
  }
});

test('the deleted parsers are forbidden, and the allowlist no longer names them', () => {
  assert.deepEqual([...FORBIDDEN_EXISTING_FILES].sort(), [
    'adapters/ctm.js', 'adapters/ctm.plugin.json', 'memory/idle-session-ingest.js',
  ]);
  for (const entry of FORBIDDEN_EXISTING_FILES) assert.ok(!PERMANENT_ALLOWLIST.includes(entry), entry);
  assert.ok(!PERMANENT_ALLOWLIST.includes('hooks/session-memory.js'));
  const root = fixture({
    'adapters/ctm.js': 'module.exports = 1;\n',
    'memory/idle-session-ingest.js': 'module.exports = 1;\n',
  });
  const result = run(root, ['--allowlist-file', allowlistFile(root, [])]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /adapters\/ctm\.js must not exist/);
  assert.match(result.stderr, /memory\/idle-session-ingest\.js must not exist/);
});

test('the real hook names no transcript root', () => {
  const hook = fs.readFileSync(path.resolve(__dirname, '..', 'hooks', 'session-memory.js'), 'utf8');
  assert.deepEqual(findTranscriptRootLiterals(hook), []);
});


test('moved configuration readers are exact paths, never a split-directory permission', () => {
  const allowed = 'lib/mcp-integration/init/01.js';
  const sibling = 'lib/mcp-integration/init/02-unrelated.js';
  const tree = repoFixture({
    [PROJECT_DIR + '/' + allowed]: ROOT_JOIN,
    [PROJECT_DIR + '/' + sibling]: ROOT_JOIN,
  });
  const result = run(tree.memda);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /02-unrelated.js/);
  assert.doesNotMatch(result.stderr, /init\/01.js/);
  assert.ok(PERMANENT_ALLOWLIST.includes(allowed));
  assert.ok(!PERMANENT_ALLOWLIST.includes('lib/mcp-integration/'));
});
