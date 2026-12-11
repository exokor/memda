'use strict';

// ONE synthetic home shaped like a real install, so the census and the file plan can be proven to
// report 0 unclassified, and a synthetic brain can be proven to carry the runtime and residue tables
// through untouched. The rehearsal receipts reuse this builder, so it lives here as a fixture
// (exported) rather than inside one test.
//
// Safety: everything is created under `fs.mkdtempSync(os.tmpdir())` and the builder asserts the root
// is under `os.tmpdir()` BEFORE the first write. Nothing here opens, lists or writes a real data home.
//
// Privacy: the builder is exported to a public repo, so no real host name, machine name, person name,
// session id or company term appears in it. Machine-named entries are spelled by their GENERIC shape
// (`ctm-devtunnel-example`, `example-launch.sh`, `example.keychain-db`), and the plugin-declared home
// file is named `plugin-dev-key` — the real owner plugin's own key-file name is that plugin's business
// and is never spelled in core (the `memda.migrate.home` path is what this fixture exercises, not the
// name the real plugin happens to use).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { LEGACY, CURRENT } = require('../../lib/brand');

// Every HOME-level name the manifest classifies by a literal key or a generic pattern.
const HOME_DIRS = [
  'context-budget', 'overlays', 'browser-profiles', 'bench-sandbox', 'bench-fixtures', 'eval-runs',
  'eval-results', 'models', 'experiments', 'opt-work', 'exports', 'install-path', 'xdr-trace',
  'sandbox-home', 'cache', 'devid', 'tmp', 'ctm-devtunnel-example',
  // The legacy-home names the migrator did not know yet.
  'runtimes', 'lane-reports', 'example-restart-0474',
];
const HOME_FILES = [
  'open-url.sh', 'qwen-served-chat-template.jinja',
  'example-launch.sh', 'example-launch.sh.bak-20260101', 'example-launch.sh.bak-old',
  'ctm-owner-config-proof.abc123', '.fl12345', 'example.keychain-db',
  // The watchdog tick script and its pause marker (ctm-watchdog.*).
  'ctm-watchdog.sh', 'ctm-watchdog.hold',
];

// Every DATA-level name (the brain file itself is created separately, below).
const DATA_DIRS = [
  'hub-inbox', 'journal-retry', 'model-profiles', 'model-tokenizers', 'reach', 'sessions',
  'snapshots', 'surviving-owner-recovery', 'transcript-archive-cache', 'adapter-cursors',
  'transcript-pins', 'usage-cursor', 'formatted-history', 'truncated', 'diag-tmp', 'diag-dump', 'diag-dump2',
  'diag-dump3', 'box-forward',
  // data-dir entries the migrator did not know yet (literal dirs and their generic patterns).
  'program-lanes', 'lan-tls', 'peer-identity', '.sqlite-tmp', 'chrome-door', 'landing-inbox',
  'session-inbox', 'machine-links', 'eval', 'scratch-example', 'example-scratch',
  'restart-hitless-20260101',
  // The migrator census refusal on a former hub home: two literal dirs it did not know.
  'coding-turn-results', 'hub-jobs',
];
const DATA_FILES = [
  'agent-auto-update.json', 'agent-bundle-exclude-plugins.json', 'auth-flows.json', 'fleet-hub.json',
  'gws-token-cache.json', 'hub-bridge-trust.json', 'machine-pool.json', 'sqlite-driver-repair.jsonl',
  // A legacy store's name comes from brand.js LEGACY (lowercase spelling), never a literal the export
  // would re-spell: the fixture is a LEGACY home in both trees.
  'recovery.log.1', 'example-phantom.phantom-20260911.db', 'brain.db', `${LEGACY.spellings[11]}.db`,
  // data-dir files the migrator did not know yet, plus the rotation/tmp/patterns' generic shapes.
  'hub-bridge-ttl-grants.json', 'hub-bridge-pending.json', 'hub-bridge-last-allowed.json',
  'connection-alerts-state.json', 'host-suspend-events.jsonl', 'owner-ask-ledger.jsonl',
  'owner-asks-dismissed.json', 'peer-origin-proofs.json', 'plugin-origins.json',
  'remote-catalog-last-good.json', 'session-close-journal.jsonl', 'tool-unavailable-notify.json',
  'example-session-census.md', 'hub-bridge-audit.jsonl.1', 'owner-ask-ledger.jsonl.1',
  'example.db.compact-1-abcdef', '.remote-catalog-last-good.json.tmp-1-abcdef',
  // The census refusal on a former hub home: two literal files it did not know, plus the
  // rotated siblings of two already-classified journals (one-generation .1, and the write-audit's stamp).
  'owner-ask-decision-outbox.json', 'hub-link-events.jsonl.1',
  'machine-health-transitions.jsonl.1', 'brain-wal.1700000000000.jsonl',
];

// The plugin-declared home file: a name core may not spell, declared by the plugin package the
// SOURCE home installs (or by the legacy checkout, when the source home has not installed it yet).
const DECLARED_HOME_FILE = 'plugin-dev-key';
const PLUGIN_NAME = 'example-plugin';
const PLUGIN_ID = 'example';

// One data-level name the manifest classes nowhere, so a run over this fixture refuses
// (exit 1) naming it. `buildRealShapedHome({ extraUnclassified: true })` is how the rehearsal test
// proves a non-zero `filesUnclassified` count makes the receipt's `go` false.
const UNCLASSIFIED_NAME = 'unclassified-example.bin';

// The real brain file name is the manifest key the census resolves. It is read from brand.js LEGACY
// (the one place a legacy spelling lives, held out of the export's rename there), so this file spells
// no legacy name and needs no keep block.
const BRAIN_DB_FILE = LEGACY.brainDbFile;

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function writeDir(dir, name = 'README') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `synthetic ${path.basename(dir)}\n`);
  return dir;
}

// One plugin package.json declaring one home entry through `memda.migrate.home`, the same shape
// packages/shared/plugin-host/manifest-check.js validates.
function pluginPackage() {
  return `${JSON.stringify({
    name: PLUGIN_NAME,
    version: '1.0.0',
    // The legacy key, from brand.js LEGACY: a real legacy home's plugins spell it this way, so the
    // exported (renamed) migrator must still find the declaration (a literal key would be renamed with it).
    [LEGACY.pluginManifestKey]: {
      apiVersion: 1,
      id: PLUGIN_ID,
      migrate: { home: { [DECLARED_HOME_FILE]: { action: 'copy', reason: 'declared by the example plugin' } } },
    },
  }, null, 2)}\n`;
}

// The synthetic brain: a couple of classified tables, the runtime family (by name — the glob is what
// the manifest matches, so an fts5 stand-in needs no sqlite-vec extension), the residue tables and
// the residue column. Rows are fake but realistically shaped.
function buildBrain(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE brain_metadata (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
      CREATE TABLE coding_checkpoints (id INTEGER PRIMARY KEY, session_id TEXT, payload TEXT);
      CREATE TABLE slack_pull_progress (channel TEXT PRIMARY KEY, cursor TEXT, updated_at TEXT);
      CREATE TABLE memories (id INTEGER PRIMARY KEY, source TEXT, subject TEXT, content TEXT, importance INTEGER);
      CREATE VIRTUAL TABLE memories_fts USING fts5(content);
      CREATE VIRTUAL TABLE embedding_vec_example USING fts5(body);
      CREATE VIRTUAL TABLE embedding_cas_vec_example USING fts5(body);
    `);
    db.exec(`
      INSERT INTO brain_metadata (key, value, updated_at) VALUES ('schema_version', '110', '2026-01-01T00:00:00Z');
      INSERT INTO coding_checkpoints (session_id, payload) VALUES ('checkpoint-a', 'first'), ('checkpoint-b', 'second');
      INSERT INTO slack_pull_progress (channel, cursor, updated_at) VALUES ('example-channel', 'c1', '2026-01-01T00:00:00Z');
      INSERT INTO memories (source, subject, content, importance) VALUES
        ('example-source', 'a note', 'a plain note', 1),
        ('example-source', 'another note', 'another plain note', 2);
      INSERT INTO memories_fts (content) VALUES ('a plain note'), ('another plain note');
      INSERT INTO embedding_vec_example (body) VALUES ('vec row');
      INSERT INTO embedding_cas_vec_example (body) VALUES ('cas vec row');
    `);
  } finally {
    db.close();
  }
}

/**
 * Build the fixture. Returns absolute paths; everything is under `os.tmpdir()`.
 *
 * @param {{ base?: string, declareInSourceHome?: boolean, legacySource?: string, extraUnclassified?: boolean }} [opts]
 *   `base` is an existing temp dir (a fresh one is made when absent); `declareInSourceHome` (default
 *   true) writes the plugin manifest + package into the SOURCE home, which is the installed-plugin
 *   case; pass false to exercise the `--legacy-source` fallback (then pass `legacySource`, or the
 *   default `<base>/tools` legacy checkout is used). `extraUnclassified` (default false) adds one
 *   data-level name no manifest classifies, for the refusal case.
 */
function buildRealShapedHome({ base, declareInSourceHome = true, legacySource, extraUnclassified = false } = {}) {
  const root = base || fs.mkdtempSync(path.join(os.tmpdir(), 'real-shaped-home-'));
  if (path.dirname(path.resolve(root)) !== os.tmpdir()) {
    throw new Error(`real-shaped-home: refusing to build outside ${os.tmpdir()} (${root})`);
  }

  const fromHome = path.join(root, 'owner');
  const toHome = path.join(root, 'machine');
  const srcRoot = path.join(fromHome, LEGACY.homeDirName);
  const dataDir = path.join(srcRoot, 'data');
  const targetRoot = path.join(toHome, CURRENT.homeDirName);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(toHome, { recursive: true });

  for (const name of HOME_DIRS) writeDir(path.join(srcRoot, name));
  for (const name of HOME_FILES) write(path.join(srcRoot, name), `synthetic ${name}\n`);
  for (const name of DATA_DIRS) writeDir(path.join(dataDir, name));
  for (const name of DATA_FILES) write(path.join(dataDir, name), `synthetic ${name}\n`);
  write(path.join(srcRoot, DECLARED_HOME_FILE), 'synthetic declared key\n');
  if (extraUnclassified) write(path.join(dataDir, UNCLASSIFIED_NAME), 'nobody classified me\n');

  const brainPath = path.join(dataDir, BRAIN_DB_FILE);
  buildBrain(brainPath);

  // The plugin declarations: either the source home has the plugin installed (default) or the legacy
  // checkout does. Both are read as DATA out of package.json files; neither is executed.
  const toolsRoot = legacySource || path.join(root, 'tools');
  if (declareInSourceHome) {
    write(path.join(srcRoot, 'plugins', LEGACY.pluginsManifestName),
      `${JSON.stringify({ plugins: [{ name: PLUGIN_NAME, spec: PLUGIN_NAME }] }, null, 2)}\n`);
    write(path.join(srcRoot, 'plugins', 'node_modules', PLUGIN_NAME, 'package.json'), pluginPackage());
  }
  write(path.join(toolsRoot, 'plugins', PLUGIN_NAME, 'package.json'), pluginPackage());

  return {
    base: root,
    fromHome,
    toHome,
    srcRoot,
    dataDir,
    targetRoot,
    brainPath,
    legacySource: toolsRoot,
    declaredHomeFile: DECLARED_HOME_FILE,
    brainTables: {
      residue: ['coding_checkpoints', 'slack_pull_progress', 'memories_fts', 'memories_fts_data',
        'memories_fts_idx', 'memories_fts_content', 'memories_fts_docsize', 'memories_fts_config'],
      runtime: ['embedding_vec_example', 'embedding_cas_vec_example'],
      classified: { memories: 2, coding_checkpoints: 2, slack_pull_progress: 1 },
    },
  };
}

module.exports = {
  buildRealShapedHome,
  HOME_DIRS,
  HOME_FILES,
  DATA_DIRS,
  DATA_FILES,
  DECLARED_HOME_FILE,
  UNCLASSIFIED_NAME,
  BRAIN_DB_FILE,
};
