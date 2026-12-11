'use strict';

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

// The migrator's file step: lib/migrate/files.js.
// A fake HOME carries a representative tree of every action kind; the export brand pair is injected
// through maps.js createMaps (in tools the real pair is the identity, so this is the only way to
// exercise the memda -> memda map without an export run).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFiles, appendAll, applyFiles, accountFiles, actionKind, transformers, runTransformer } = require('../lib/migrate/files');
const { createMaps } = require('../lib/migrate/maps');
const { createManifestWriter, readManifest, verifyFiles } = require('../lib/migrate/files-manifest');
const { CURRENT: REAL_CURRENT, LEGACY: REAL_LEGACY } = require('../lib/brand');

const MANIFEST_PATH = path.join(__dirname, '..', 'lib', 'migrate', 'file-classes.json');

// packages/installer/lib/brand.js CURRENT as the oss export leaves it (Memda x5, MEMDA x3, memda x4,
// position-aligned with LEGACY.spellings).
const EXPORT_CURRENT = Object.freeze({
  homeDirName: '.memda',
  spellings: Object.freeze(['Memda', 'Memda', 'Memda', 'Memda', 'Memda', 'MEMDA', 'MEMDA', 'MEMDA', 'memda', 'memda', 'memda', 'memda']),
  brainDbFile: 'memda-brain.db',
  brainIdentityFile: 'memda-brain-identity.json',
  identityPrefix: 'memda-',
});

const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);

// The legacy brand data every kept fixture below is BUILT from (brand.js LEGACY), so no kept fixture
// re-spells the old brand: `L_SPELL[7]` the all-caps bare spelling, `[11]` the lower bare spelling;
// `L_HOME` the legacy home dir; `L_SRV` the legacy mcp server name; the brain db / identity file names
// and the retired env-name table come from LEGACY too.
const L_SPELL = REAL_LEGACY.spellings;
const L_HOME = REAL_LEGACY.homeDirName;
const L_SRV = REAL_LEGACY.mcpServerName;
const RETIRED_ENV = REAL_LEGACY.retiredEnvNames;
const retiredKey = (suffix) => Object.keys(RETIRED_ENV).find((name) => name.endsWith(suffix));
// The retired alias of each env pair, and the canonical name it was retired in favour of.
const L_PORT_KEY = retiredKey('_PORT');
const L_API_TOKEN_KEY = retiredKey('_API_TOKEN');
const L_SKILL_CONFIG_KEY = retiredKey('_SKILL_CONFIG');
const L_SESSIONS_KEY = REAL_LEGACY.ownsProcessEnvKeys.find((name) => name.endsWith('_SESSIONS_DIR'));

// export: keep-begin
// The legacy fixtures the file step must read and rename, built from the brand data above. Held
// through the export's rename, so the injected legacy -> current pair is exercised in both trees; a
// bare literal here would be renamed to the current brand and the fixtures would stop being legacy.
const L = Object.freeze({
  home: L_HOME,
  mcpName: L_SRV,
  brainDb: REAL_LEGACY.brainDbFile,
  brainWal: `${REAL_LEGACY.brainDbFile}-wal`,
  brainShm: `${REAL_LEGACY.brainDbFile}-shm`,
  brainIdentity: REAL_LEGACY.brainIdentityFile,
  box: `${L_SPELL[11]}-example-box-ad9210`,
  ctmBox: `${L_SPELL[11]}-example-box-77cd21`,
  lifecycle: `${L_SPELL[11]}-lifecycle-dev-50149.jsonl`,
  // env one name: the canonical spellings come first, the retired spelling of each is the alias
  portVar: RETIRED_ENV[L_PORT_KEY],
  dataDirVar: REAL_LEGACY.brainDataDirEnv,
  sessionsVar: RETIRED_ENV[L_SESSIONS_KEY],
  // A brand-spelled SETTING whose value is a path: the canonical spelling of brand.js's own retired
  // skill-config entry (the legacy side is its alias in the table). Not process-owned, so the
  // transform RENAMES it and path-maps its value -- which is what keeps the export-prefix / quoting /
  // `~`-path coverage on a line it still rewrites (the port, data-dir and sessions lines are dropped).
  skillConfigVar: RETIRED_ENV[L_SKILL_CONFIG_KEY],
  optoutVar: `${L_SPELL[7]}_TELEMETRY_OPTOUT`,
  tokenVar: RETIRED_ENV[L_API_TOKEN_KEY],
  aliasPortVar: L_PORT_KEY,
  aliasTokenVar: L_API_TOKEN_KEY,
  secret: `${L_SPELL[11]}-secret-${L_SPELL[11]}`,
  droppedSecret: `${L_SPELL[11]}-second-secret`,
  title: `${L_SPELL[11]} title stays`,
  branch: `${L_SPELL[11]}-main`,
  tildeData: `~/${L_HOME}/data`,
  repairFingerprints: `${L_SPELL[11]}-repair-fingerprints.json`,
  repairIncident: `${L_SPELL[11]}-repair-incident.json`,
  pid: `${L_SPELL[11]}.pid`,
  tokenKey: `${L_SPELL[11]}Token`,
});
// export: keep-end
const VAPID = '{\n  "publicKey": "PUBLIC-KEY",\n  "privateKey": "PRIVATE-KEY"\n}\n';

// The manifest as the export renames it: every key and pattern glob goes through mapName, exactly as
// the export rewrites the file's text. In tools that rename is the identity, so the same helper is
// used for both cases.
function manifestFor(maps) {
  const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const rename = (table) => Object.fromEntries(Object.entries(table).map(([key, value]) => [maps.mapName(key), value]));
  return {
    schema: raw.schema,
    home: rename(raw.home),
    data: rename(raw.data),
    patterns: raw.patterns.map((p) => ({ ...p, match: maps.mapName(p.match) })),
  };
}

function homes(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-files-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, fromHome: path.join(base, 'alice'), toHome: path.join(base, 'bob') };
}

// One file under a source home: the parent directories made, the content and mode written.
function writeUnder(root, rel, content, mode = 0o644) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
  return file;
}

function seed(fromHome, { unknown = true } = {}) {
  const root = path.join(fromHome, L.home);
  const data = path.join(root, 'data');
  const write = (rel, content, mode = 0o644) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    return file;
  };

  // home entries
  write('notarized-node/bin/node', '#!/bin/sh\n', 0o755);
  write('logs/ctm.log', 'log line\n');
  write('bundles/Hotkey.app/Contents/Info.plist', '<plist/>\n');
  write('bin/hook-shim', '#!/bin/sh\n', 0o755);
  write('live-data/mcp-gateway-inventory.json', '{}\n');
  write('sessions/session-1.jsonl', '{"a":1}\n');
  write('gws-helpers/run', '#!/bin/sh\n', 0o755);
  write('run/ctm.pid', '4242\n');
  write('locks/ctm.lock', '');
  write('config-cache.json', '{}\n');
  write('mcp-gateway.json', `${JSON.stringify({
    version: 1,
    mcpServers: {
      [L.mcpName]: { type: 'http', url: 'http://127.0.0.1:3457/mcp', cwd: data },
      context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'], cwd: path.join(root, 'bin') },
    },
  }, null, 2)}\n`);
  fs.symlinkSync(path.join(data, 'scrollback'), path.join(root, 'live-data', 'current'));
  if (unknown) write('unknown-home.bin', 'x');

  // data entries
  write(`data/${L.brainDb}`, 'SQLite format 3\0brain\n');
  write(`data/${L.brainWal}`, 'wal\n');
  write(`data/${L.brainShm}`, 'shm\n');
  write('data/task-manager.db', 'SQLite format 3\0tm\n');
  write('data/task-manager.db.v0-backup', 'old\n');
  write('data/core.db', 'SQLite format 3\0core\n');
  write('data/opencode.db', 'SQLite format 3\0opencode\n');
  write('data/opencode.db-wal', 'wal\n');
  write(`data/${L.brainIdentity}`, `${JSON.stringify({
    instanceId: L.box,
    createdAt: '2026-01-01T00:00:00.000Z',
    hostFingerprint: 'f'.repeat(64),
    source: 'generated',
  }, null, 2)}\n`);
  // CTM's own identity file has the brain identity's shape and transformer
  write('data/instance-id.json', `${JSON.stringify({
    instanceId: L.ctmBox,
    createdAt: '2026-01-01T00:00:00.000Z',
    hostFingerprint: 'e'.repeat(64),
    source: 'generated',
  }, null, 2)}\n`, 0o600);
  // the write-lock / marker families (patterns, not names)
  write('data/core.db.write-lock', 'lock\n');
  write('data/core.db.write-lock.mutex', 'SQLite format 3\0mutex\n');
  write('data/clean-shutdown.marker', '{"clean":true}\n');
  write(`data/${L.lifecycle}`, '{"event":"boot"}\n');
  // the transport env file — a comment, an `export ` prefix, quoted and bare path values, a
  // secret the brand map must never touch, a duplicate alias pair (colliding only in the export pair),
  // the PROCESS-OWNED names a real transport file holds (a port in both spellings, the data dir, the
  // sessions dir — dropped, never carried, in either layout) and CRLF line endings.
  const envLines = [
    '# transport settings',
    `${L.portVar}=3456`,
    `${L.dataDirVar}=${path.join(root, 'data')}`,
    `export ${L.skillConfigVar}='${L.tildeData}'`,
    `${L.sessionsVar}=${path.join(root, 'sessions')}`,
    `${L.optoutVar}=1`,
    `${L.tokenVar}="${L.secret}"`,
    '',
    `${L.aliasPortVar}=9999`,
    `${L.aliasTokenVar}=${L.droppedSecret}`,
    '',
  ];
  write('data/.env', envLines.join('\r\n'), 0o600);
  // the persisted recent-sessions catalog snapshot — the compact form the writer
  // uses, with path leaves on both a session and a nested agent row, a `~` path, and non-path fields
  // that must not move.
  write('data/recent-sessions-cache.json', JSON.stringify({
    at: 1750000000000,
    sessions: [
      {
        sessionId: 's-1',
        title: L.title,
        project: path.join(root, 'sessions'),
        cwd: path.join(root, 'sessions', 'p1'),
        jsonlPath: path.join(root, 'sessions', 'p1', 'rollout.jsonl'),
        sourcePath: `${L.tildeData}/logs/rollout.jsonl`,
        hostname: 'example-box',
        model: 'claude-opus-4',
        gitBranch: L.branch,
        starred: true,
        userMsgCount: 3,
        agentSessions: [{ agentSessionId: 'a-1', cwd: path.join(root, 'sessions', 'p1'), model: 'gpt-5' }],
      },
      { sessionId: 's-2', title: 'tilde row', sourcePath: `${L.tildeData}/logs/two.jsonl` },
    ],
  }));
  write(`data/${L.repairFingerprints}`, '{"abc123":{"count":2,"firstSeenAt":"x","lastSeenAt":"y"}}\n');
  write(`data/${L.repairIncident}`, '{"code":"boot-loop"}\n');
  write(`data/${L.pid}`, '4242\n');
  write('data/vapid.json', VAPID, 0o600);
  write('data/config.json', `${JSON.stringify({
    token: TOKEN_A,
    [L.tokenKey]: TOKEN_B,
    dataDir: L.tildeData,
    nested: { imagesDir: path.join(data, 'images') },
  }, null, 2)}\n`, 0o600);
  write('data/gws-account-map.json', `${JSON.stringify({
    version: 1,
    accounts: { work: { configDir: path.join(root, 'gws-clients', 'work') } },
  }, null, 2)}\n`);
  write('data/agent-bundles/store/blob', 'blob\n');
  // the version-matched CTM skills plugin (packages/ctm/lib/ctm-plugin.js): rebuilt at boot, never copied
  write('data/ctm-plugin/trees/0123456789ab/claude/plugin.json', '{}\n');
  write('data/scrollback/s1.txt', 'scroll\n');
  // The live host registry — pids and control sockets pointing into the SOURCE data dir. It is
  // runtime state of the old instance, never valid in the new home (history lives in scrollback).
  write('data/session-hosts/pool-1.json', `${JSON.stringify({
    pid: 4242,
    socketPath: path.join(data, 'session-hosts', 'pool-1.sock'),
    dataDir: data,
  })}\n`);
  write('data/images/i.png', 'PNG\n');
  write('data/worker-reports/r.md', '# report\n');
  write('data/fleet/f.json', '{}\n');
  write('data/backups/task-manager.db.old', 'old\n');
  if (unknown) write('data/unknown-data.bin', 'x');

  return { root, data, envLines };
}

// Listing + symlink targets + mode + content hashes: proves the source tree was only read.
function snapshotTree(dir) {
  const out = [];
  const walk = (current, rel) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const entry = path.join(rel, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        out.push(`${entry} L ${fs.readlinkSync(full)}`);
      } else if (stat.isDirectory()) {
        out.push(`${entry} D ${stat.mode & 0o7777}`);
        walk(full, entry);
      } else {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        out.push(`${entry} F ${stat.mode & 0o7777} ${hash}`);
      }
    }
  };
  walk(dir, '');
  return out;
}

test('planFiles names the unclassified entries and applyFiles refuses the plan', (t) => {
  const { fromHome, toHome } = homes(t);
  seed(fromHome);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });

  assert.equal(plan.ok, false);
  assert.deepEqual(plan.unclassified, [
    { area: 'home', name: 'unknown-home.bin' },
    { area: 'data', name: 'unknown-data.bin' },
  ]);
  assert.throws(() => applyFiles(plan, { maps }), /refusing/);
  assert.equal(fs.existsSync(path.join(toHome, '.memda')), false, 'a refused plan writes nothing');
});

// A parity rehearsal: a data dir seeded from a dev instance holds tools/dev.sh's empty
// `<data>/plugin-home` directory (tools/dev.sh DEV_PLUGIN_HOME), and the census refused it as
// "unclassified data entry plugin-home". It is a dev-instance artifact, so it is classified and skipped.
test('planFiles classifies the dev instance plugin-home directory as skip', (t) => {
  const { fromHome, toHome } = homes(t);
  seed(fromHome, { unknown: false });
  fs.mkdirSync(path.join(fromHome, L.home, 'data', 'plugin-home'), { recursive: true });
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const classes = manifestFor(maps);
  const plan = planFiles({ fromHome, toHome, classes, maps });

  assert.deepEqual(plan.unclassified, []);
  assert.equal(classes.data['plugin-home'], 'skip');
});

// The first real-home rehearsal: the legacy-home names the migrator did not know yet — a home
// runtime cache and owner reports, the machine-shaped watchdog / restart / scratch / census families,
// the bridge / peer / plugin state files, and the atomic-writer tmp and rotation shapes. The plan must
// come back with no unclassified entry, and each name resolves to the class the manifest states.
test('the newly classified legacy-home names plan with 0 unclassified', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, REAL_LEGACY.homeDirName);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  // home: literals (runtimes, lane-reports) and the two generic machine-shaped families
  for (const dir of ['runtimes', 'lane-reports', 'example-restart-0474']) write(`${dir}/entry.bin`, 'x\n');
  for (const file of ['ctm-watchdog.sh', 'ctm-watchdog.hold']) write(file, 'x\n');
  // data: literals — lane/tls/identity dirs, the bridge/peer/plugin state files, and the skips
  for (const dir of ['program-lanes', 'lan-tls', 'peer-identity', '.sqlite-tmp', 'chrome-door',
    'landing-inbox', 'session-inbox', 'machine-links', 'eval']) {
    write(`data/${dir}/entry.bin`, 'x\n');
  }
  for (const file of ['hub-bridge-ttl-grants.json', 'hub-bridge-pending.json', 'hub-bridge-last-allowed.json',
    'connection-alerts-state.json', 'host-suspend-events.jsonl', 'owner-ask-ledger.jsonl',
    'owner-asks-dismissed.json', 'peer-origin-proofs.json', 'plugin-origins.json',
    'remote-catalog-last-good.json', 'session-close-journal.jsonl', 'tool-unavailable-notify.json']) {
    write(`data/${file}`, 'x\n');
  }
  // data: the generic rotation / compaction / scratch / census / atomic-write tmp shapes
  for (const file of ['hub-bridge-audit.jsonl.1', 'owner-ask-ledger.jsonl.1', 'example.db.compact-1-abcdef',
    'scratch-example', 'example-scratch', 'example-session-census.md', 'restart-hitless-20260101',
    '.remote-catalog-last-good.json.tmp-1-abcdef', 'foo.tmp']) {
    write(`data/${file}`, 'x\n');
  }

  const maps = createMaps({ fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);
  const kind = (area, name) => {
    const entry = plan.entries.find((e) => e.area === area && e.name === name);
    assert.ok(entry, `${name} is in the plan`);
    return actionKind(entry.action);
  };
  assert.equal(kind('home', 'runtimes'), 'rebuild');
  assert.equal(kind('home', 'lane-reports'), 'copy');
  assert.equal(kind('home', 'ctm-watchdog.sh'), 'archive');
  assert.equal(kind('home', 'example-restart-0474'), 'archive');
  assert.equal(kind('data', 'program-lanes'), 'copy');
  assert.equal(kind('data', 'lan-tls'), 'copy');
  assert.equal(kind('data', 'hub-bridge-ttl-grants.json'), 'skip');
  assert.equal(kind('data', 'hub-bridge-last-allowed.json'), 'copy');
  assert.equal(kind('data', 'owner-ask-ledger.jsonl'), 'copy');
  assert.equal(kind('data', 'remote-catalog-last-good.json'), 'skip');
  assert.equal(kind('data', 'hub-bridge-audit.jsonl.1'), 'archive');
  assert.equal(kind('data', 'owner-ask-ledger.jsonl.1'), 'copy');
  assert.equal(kind('data', 'example.db.compact-1-abcdef'), 'archive');
  assert.equal(kind('data', 'scratch-example'), 'copy');
  assert.equal(kind('data', 'example-scratch'), 'copy');
  assert.equal(kind('data', 'example-session-census.md'), 'archive');
  assert.equal(kind('data', 'restart-hitless-20260101'), 'archive');
  // The atomic-writer tmp shape is a leftover; the older `*.tmp` form keeps its own rule.
  assert.equal(kind('data', '.remote-catalog-last-good.json.tmp-1-abcdef'), 'skip');
  assert.equal(kind('data', 'foo.tmp'), 'skip');
});

// The real-data rehearsal: every entry KIND the rehearsal found unclassified is classified by the
// manifest — a pattern-matched name, a directory, a lock, two caches, the login broker's two files, a
// journal nothing writes, and the two home markers. The seeded tree holds ONE entry of each kind (and a
// file inside every directory), and the plan must come back with no unclassified entry at all.
test('planFiles classifies the pattern-matched names, dirs and locks the real data holds', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, REAL_LEGACY.homeDirName);
  const write = (rel, content, mode = 0o644) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
    return file;
  };
  // home: the telemetry machine id (identity, copied) and the stable-daemon-node marker (a host path)
  write('.machine-id', '3f2a1c9d-0000-4000-8000-000000000000\n', 0o600);
  write('.stable-daemon-node', '/opt/stable/node/bin/node\n');
  // data files: two caches, the login broker's state and URL sink, a journal with no writer in this
  // tree, and the three pattern-matched names (an atomic-write leftover, a stall sample, a lock)
  write('data/model-overview-cache.json', '{}\n');
  write('data/prompt-index-cache.json', '{}\n');
  write('data/provider-login-state.json', '{}\n', 0o600);
  write('data/provider-login-urls.jsonl', `${JSON.stringify({ provider: 'example', url: 'https://example.test/signin?code=one-time' })}\n`);
  write('data/hub-link-events.jsonl', `${JSON.stringify({ event: 'join' })}\n`);
  write('data/claude-desktop-index.json.9999.1000000000000.tmp', '{}\n');
  write('data/main-stall-synthetic.txt', 'native sample\n');
  write('data/task-manager.db.lock', '');
  // data directories — the plan classifies the entry itself, never its contents
  for (const dir of ['run-artifacts', 'sync-inbox', 'transcript-archive', 'native-lead-tls',
    'native-lead-settings', 'native-subagent-clears', 'status-background', 'session-analysis-inventory',
    'session-hosts']) {
    write(`data/${dir}/entry.bin`, 'x\n');
  }
  const maps = createMaps({ fromHome, toHome }); // tools: the brand pair is the identity
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });

  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  const kind = (area, name) => {
    const entry = plan.entries.find((e) => e.area === area && e.name === name);
    assert.ok(entry, `${name} is in the plan`);
    return actionKind(entry.action);
  };
  assert.equal(kind('home', '.machine-id'), 'copy', 'the machine identity is carried over');
  assert.equal(kind('home', '.stable-daemon-node'), 'skip', 'the stable-node marker is host-local');
  assert.equal(kind('data', 'provider-login-state.json'), 'copy', 'resumable sign-in state, no credential');
  assert.equal(kind('data', 'run-artifacts'), 'copy');
  assert.equal(kind('data', 'sync-inbox'), 'copy');
  assert.equal(kind('data', 'transcript-archive'), 'copy');
  for (const name of [
    'provider-login-urls.jsonl', 'hub-link-events.jsonl',
    'model-overview-cache.json', 'prompt-index-cache.json',
    'native-lead-tls', 'native-lead-settings', 'native-subagent-clears',
    'status-background', 'session-analysis-inventory',
    // The host registry is live runtime state (pids + control sockets), not session history
    'session-hosts',
    'claude-desktop-index.json.9999.1000000000000.tmp',
    'main-stall-synthetic.txt',
    'task-manager.db.lock',
  ]) {
    assert.equal(kind('data', name), 'skip', `${name} is skipped`);
  }
});

// The per-install telemetry token (packages/agent/telemetry.js:175 INSTALL_TOKEN_PATH, written mode 0600): a
// real home grew `<dataDir>/.telemetry-token` and the census refused it as "unclassified data entry
// .telemetry-token". It is the pair of the already-carried `.install-id`, the new build reads the same
// name, and the copy keeps the mode bits -- so it is a plain `copy`, never a refusal or a re-mint.
test('planFiles classifies the telemetry install token as copy and applyFiles carries it with its mode', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  const token = `${'a1b2c3d4e5f6'.repeat(3)}a1b2c3d`;
  assert.equal(Buffer.byteLength(token), 43, 'the fixture is the 43-byte token a real home holds');
  writeUnder(root, 'data/.install-id', '9f8e7d6c-0000-4000-8000-000000000000\n');
  writeUnder(root, 'data/.telemetry-token', token, 0o600);

  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);

  const entry = plan.entries.find((e) => e.area === 'data' && e.name === '.telemetry-token');
  assert.ok(entry, '.telemetry-token is in the plan');
  assert.equal(actionKind(entry.action), 'copy');
  // The token's partner is a carried entry too (the pair the manifest's reason cites).
  const installId = plan.entries.find((e) => e.area === 'data' && e.name === '.install-id');
  assert.ok(installId, '.install-id is in the plan');
  assert.equal(actionKind(installId.action), 'copy');

  applyFiles(plan, { maps });
  const copied = path.join(toHome, EXPORT_CURRENT.homeDirName, 'data', '.telemetry-token');
  assert.deepEqual(fs.readFileSync(copied), Buffer.from(token), 'the token is copied byte-for-byte');
  assert.equal(fs.statSync(copied).mode & 0o777, 0o600, 'the token keeps its mode 0600');
  // The source is only read.
  assert.equal(fs.readFileSync(path.join(root, 'data', '.telemetry-token'), 'utf8'), token);
});

// The daily online backup's per-UTC-day ledger (packages/ctm/lib/daily-backup-ledger.js:109, beside
// the live db): a real home grew `<dataDir>/daily-backup-ledger.json` and the census refused it as
// "unclassified data entry daily-backup-ledger.json". The new build reads the same name beside its own
// live db, and carrying it keeps the day's start cap and the measured rate -- a plain `copy`.
test('planFiles classifies the daily backup ledger as copy and applyFiles carries it byte-for-byte', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  const ledger = `${JSON.stringify({ schema: 1, day: '2000-01-01', attempts: [], measured: { bytesPerSec: 13200000, at: 1, sourceSetBytes: 2, durationMs: 3 } })}\n`;
  writeUnder(root, 'data/daily-backup-ledger.json', ledger);

  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);
  const entry = plan.entries.find((e) => e.area === 'data' && e.name === 'daily-backup-ledger.json');
  assert.ok(entry, 'daily-backup-ledger.json is in the plan');
  assert.equal(actionKind(entry.action), 'copy');

  applyFiles(plan, { maps });
  const copied = path.join(toHome, EXPORT_CURRENT.homeDirName, 'data', 'daily-backup-ledger.json');
  assert.equal(fs.readFileSync(copied, 'utf8'), ledger, 'the ledger is copied byte-for-byte');
  assert.equal(fs.readFileSync(path.join(root, 'data', 'daily-backup-ledger.json'), 'utf8'), ledger);
});

// Two screenshot entries a real home grows: the agent screenshot tool writes captured pages to
// `<dataDir>/screenshots/<session|cli>/<ts>-<slug>.png` (packages/ctm/lib/local-browser/capture.js
// defaultOutPath), which transcripts point at; the hotkey screenshot outbox keeps one JSON record per
// capture in `<dataDir>/screenshot-outbox` (lib/screenshot-outbox.js), keyed by capture id and naming its
// image by basename only, retired by the new build itself after 24 h. Both are user data the new build
// reads under the same name -- a plain `copy`, never dropped. `<dataDir>/run` holds the Memda watchdog's
// 1 s liveness heartbeat (packages/agent/lib/mcp-daemon-liveness.js livenessDir): per-machine run-time state the
// new build rewrites at boot, so `skip` -- the same class the home section already gives `run`.
test('planFiles classifies screenshots and screenshot-outbox as copy, data/run, machine-incarnations.json and read-pool-breadcrumbs as skip, and carries the copies', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const record = `${JSON.stringify({ captureId: 'c1', state: 'pending', filename: 'shot.png', capturedAt: 1 })}\n`;
  writeUnder(root, 'data/screenshots/cli/2000-01-01T00-00-00-000Z-page.png', png);
  writeUnder(root, 'data/screenshot-outbox/c1.json', record, 0o600);
  writeUnder(root, 'data/run/memda-liveness-primary.json', '{}\n');
  writeUnder(root, 'data/machine-incarnations.json', '{"peer":{"incarnation":"0a1b2c3d","hostBootAt":1000}}\n');
  writeUnder(root, 'data/read-pool-breadcrumbs/4242-w0.bc', '{"op":"history"}\n');

  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);
  assert.deepEqual(plan.unclassified, []);
  for (const name of ['screenshots', 'screenshot-outbox']) {
    const entry = plan.entries.find((e) => e.area === 'data' && e.name === name);
    assert.ok(entry, `${name} is in the plan`);
    assert.equal(actionKind(entry.action), 'copy', `${name} is copied`);
  }
  const run = plan.entries.find((e) => e.area === 'data' && e.name === 'run');
  assert.ok(run, 'data/run is in the plan');
  assert.equal(actionKind(run.action), 'skip', 'data/run is skipped');
  const inc = plan.entries.find((e) => e.area === 'data' && e.name === 'machine-incarnations.json');
  assert.ok(inc, 'machine-incarnations.json is in the plan');
  assert.equal(actionKind(inc.action), 'skip', 'the per-observer incarnation map is skipped');
  const bc = plan.entries.find((e) => e.area === 'data' && e.name === 'read-pool-breadcrumbs');
  assert.ok(bc, 'read-pool-breadcrumbs is in the plan');
  assert.equal(actionKind(bc.action), 'skip', 'the per-process read-pool breadcrumbs are skipped');

  applyFiles(plan, { maps });
  const dest = path.join(toHome, EXPORT_CURRENT.homeDirName, 'data');
  assert.deepEqual(fs.readFileSync(path.join(dest, 'screenshots/cli/2000-01-01T00-00-00-000Z-page.png')), png);
  assert.equal(fs.readFileSync(path.join(dest, 'screenshot-outbox/c1.json'), 'utf8'), record);
  assert.equal(fs.existsSync(path.join(dest, 'run')), false, 'the liveness dir is not carried');
  assert.equal(fs.existsSync(path.join(dest, 'machine-incarnations.json')), false, 'the incarnation map is not carried');
  assert.equal(fs.existsSync(path.join(dest, 'read-pool-breadcrumbs')), false, 'the breadcrumbs are not carried');
  assert.equal(fs.readFileSync(path.join(root, 'data/screenshot-outbox/c1.json'), 'utf8'), record, 'the source is only read');
});

// Top-level data entries that today's code writes but the census used to refuse as unclassified
// (a census of every writer, 12-02): each carries user or install state the new build reads under the
// same name (copy), or is run-time state the new build regenerates (skip). voice.db travels WITH its
// -wal/-shm because it is carried as bytes, not migrated by the engine that checkpoints the others.
test('planFiles classifies the remaining written data entries and carries the copy ones', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  const expected = {
    'voice.db': 'copy', 'voice.db-wal': 'copy', 'voice.db-shm': 'copy', 'public-overlay': 'copy',
    ssh: 'copy', 'browser-profiles': 'copy', 'agent-canary.json': 'skip', dsh: 'skip', uploads: 'skip',
    'browser-upload-stage': 'skip', 'browser-external': 'skip',
  };
  const dirs = new Set(['public-overlay', 'ssh', 'browser-profiles', 'dsh', 'uploads', 'browser-upload-stage', 'browser-external']);
  for (const name of Object.keys(expected)) {
    writeUnder(root, dirs.has(name) ? `data/${name}/entry` : `data/${name}`, `${name}\n`);
  }

  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.deepEqual(plan.unclassified, []);
  assert.equal(plan.ok, true);
  for (const [name, kind] of Object.entries(expected)) {
    const entry = plan.entries.find((e) => e.area === 'data' && e.name === name);
    assert.ok(entry, `${name} is in the plan`);
    assert.equal(actionKind(entry.action), kind, `${name} is ${kind}`);
  }

  applyFiles(plan, { maps });
  const dataOut = path.join(toHome, EXPORT_CURRENT.homeDirName, 'data');
  for (const [name, kind] of Object.entries(expected)) {
    const out = path.join(dataOut, dirs.has(name) ? `${name}/entry` : name);
    assert.equal(fs.existsSync(out), kind === 'copy', `${name} ${kind === 'copy' ? 'is carried' : 'is not carried'}`);
  }
  assert.equal(fs.readFileSync(path.join(dataOut, 'voice.db-wal'), 'utf8'), 'voice.db-wal\n', 'the voice log travels with its db');
});

test('applyFiles migrates the tree with the export brand pair', (t) => {
  const { fromHome, toHome } = homes(t);
  const { root, data, envLines } = seed(fromHome, { unknown: false });
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);

  const before = snapshotTree(root);
  const stats = applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, '.memda');

  // every entry lands at its mapped name, except skip/rebuild/db
  for (const entry of plan.entries) {
    const kind = actionKind(entry.action);
    assert.equal(path.basename(entry.dst), maps.mapName(entry.name), `${entry.name} keeps its mapped base name`);
    if (kind === 'skip' || kind === 'rebuild' || kind === 'db') {
      assert.equal(fs.existsSync(entry.dst), false, `${entry.name} (${kind}) must not be written`);
    } else {
      assert.ok(fs.existsSync(entry.dst), `${entry.name} (${kind}) -> ${entry.dst}`);
    }
  }

  // vapid.json is a byte-for-byte copy
  const vapid = path.join(dstRoot, 'data', 'vapid.json');
  assert.deepEqual(fs.readFileSync(vapid), Buffer.from(VAPID), 'vapid.json is byte-identical');
  assert.equal(fs.statSync(vapid).mode & 0o777, 0o600, 'vapid.json keeps its mode');

  // the brain identity file is renamed and its id mapped
  const identityPath = path.join(dstRoot, 'data', 'memda-brain-identity.json');
  assert.ok(fs.existsSync(identityPath), 'the identity file is renamed to memda-brain-identity.json');
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', L.brainIdentity)), false);
  assert.equal(JSON.parse(fs.readFileSync(identityPath, 'utf8')).instanceId, 'memda-example-box-ad9210');

  // CTM's own identity file keeps its (brand-free) name and gets the same transform
  const ctmIdentityPath = path.join(dstRoot, 'data', 'instance-id.json');
  assert.equal(JSON.parse(fs.readFileSync(ctmIdentityPath, 'utf8')).instanceId, 'memda-example-box-77cd21');
  assert.equal(fs.statSync(ctmIdentityPath).mode & 0o777, 0o600, 'instance-id.json keeps its mode');

  // config.json: keys renamed with mapName, string values path-mapped, secrets byte-for-byte
  const config = JSON.parse(fs.readFileSync(path.join(dstRoot, 'data', 'config.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(config, L.tokenKey), false);
  assert.equal(config.memdaToken, TOKEN_B, 'the renamed key keeps the secret bytes');
  assert.equal(config.token, TOKEN_A, 'an unmapped secret is untouched');
  assert.equal(config.dataDir, '~/.memda/data');
  assert.equal(config.nested.imagesDir, path.join(toHome, '.memda', 'data', 'images'));

  // mcp-gateway.json: the brand MCP server name is a key, path values are mapped
  const gatewayText = fs.readFileSync(path.join(dstRoot, 'mcp-gateway.json'), 'utf8');
  const gateway = JSON.parse(gatewayText);
  assert.deepEqual(Object.keys(gateway.mcpServers), ['memda', 'context7']);
  assert.equal(gateway.mcpServers.memda.cwd, path.join(toHome, '.memda', 'data'));
  assert.equal(gateway.mcpServers.context7.cwd, path.join(toHome, '.memda', 'bin'));
  assert.ok(gatewayText.endsWith('\n'), 'the source trailing newline is kept');

  // gws-account-map.json: string values path-mapped
  const gws = JSON.parse(fs.readFileSync(path.join(dstRoot, 'data', 'gws-account-map.json'), 'utf8'));
  assert.equal(gws.accounts.work.configDir, path.join(toHome, '.memda', 'gws-clients', 'work'));

  //.env — keys renamed, the PROCESS-OWNED ones dropped, every line kept in place, values
  // brand-untouched, the duplicate alias commented out, CRLF and mode preserved
  const envPath = path.join(dstRoot, 'data', '.env');
  const envText = fs.readFileSync(envPath, 'utf8');
  const env = envText.split('\r\n');
  assert.equal(env.length, envLines.length, 'no line was added or lost');
  assert.ok(envText.includes('\r\n'), 'CRLF endings are preserved');
  assert.equal(env[0], '# transport settings', 'a comment keeps its line');
  // The process-owned names are dropped, in both spellings of the port and for the data
  // and sessions dirs: their line stays, as a comment with no value.
  assert.equal(env[1], `# migrated: process-owned dropped: ${L.portVar}=`, 'the port is dropped');
  assert.equal(env[2], `# migrated: process-owned dropped: ${L.dataDirVar}=`, 'the data dir is dropped');
  assert.equal(env[4], `# migrated: process-owned dropped: ${L.sessionsVar}=`, 'the sessions dir is dropped');
  assert.equal(env[8], `# migrated: process-owned dropped: ${L.aliasPortVar}=`, 'the retired port spelling is dropped too');
  assert.equal(env[3], "export MEMDA_SKILL_CONFIG='~/.memda/data'", 'the export prefix, the quoting and the ~ path survive on a renamed setting');
  assert.equal(env[5], 'MEMDA_TELEMETRY_OPTOUT=1', 'a non-path value is not rewritten');
  assert.equal(env[6], `MEMDA_API_TOKEN="${L.secret}"`, 'a secret is never brand-renamed');
  assert.equal(env[7], '', 'the blank line keeps its position');
  assert.equal(env[9], `# migrated: duplicate of MEMDA_API_TOKEN: ${L.aliasTokenVar}=`);
  assert.equal(envText.includes('9999'), false, 'the dropped alias port value is not carried');
  assert.equal(envText.includes('3456'), false, 'the dropped port value is not carried');
  assert.equal(envText.includes(L.droppedSecret), false, 'and the dropped secret is never printed');
  assert.equal(fs.statSync(envPath).mode & 0o777, 0o600, '.env keeps its mode');
  assert.equal(stats.duplicateKeys, 1, 'the one alias collision is counted');
  assert.equal(stats.dotenvProcessOwnedDropped, 4, 'the four process-owned lines are counted (port x2, data dir, sessions dir)');

  // the persisted recent-sessions snapshot migrates — its path leaves move, nothing else
  const cachePath = path.join(dstRoot, 'data', 'recent-sessions-cache.json');
  const cacheText = fs.readFileSync(cachePath, 'utf8');
  const cache = JSON.parse(cacheText);
  assert.equal(cache.at, 1750000000000, 'a number is untouched');
  assert.equal(cache.sessions[0].project, path.join(toHome, '.memda', 'sessions'));
  assert.equal(cache.sessions[0].cwd, path.join(toHome, '.memda', 'sessions', 'p1'));
  assert.equal(cache.sessions[0].jsonlPath, path.join(toHome, '.memda', 'sessions', 'p1', 'rollout.jsonl'));
  assert.equal(cache.sessions[0].sourcePath, '~/.memda/data/logs/rollout.jsonl', 'the ~ form is path-mapped');
  assert.equal(cache.sessions[0].agentSessions[0].cwd, path.join(toHome, '.memda', 'sessions', 'p1'), 'nested agent rows too');
  assert.equal(cache.sessions[1].sourcePath, '~/.memda/data/logs/two.jsonl');
  assert.equal(cache.sessions[0].gitBranch, L.branch, 'a non-path string is not brand-renamed');
  assert.equal(cache.sessions[0].title, L.title);
  assert.equal(cache.sessions[0].hostname, 'example-box');
  assert.equal(cache.sessions[0].model, 'claude-opus-4');
  assert.equal(cache.sessions[0].starred, true);
  assert.equal(cache.sessions[0].userMsgCount, 3);
  assert.deepEqual(Object.keys(cache), ['at', 'sessions'], 'key order is kept');
  assert.deepEqual(Object.keys(cache.sessions[0]).slice(0, 3), ['sessionId', 'title', 'project'], 'session key order is kept');
  assert.equal(cacheText.includes('\n'), false, 'the compact form the writer uses is kept');
  // nothing to change -> the very same bytes come back. The pair is pinned to LEGACY on both sides so
  // the case stays "no name and no brand segment moves" in the oss export too, where brand.js CURRENT
  // is renamed and a bare createMaps() would rewrite the `.memda` segments.
  const identityCacheMaps = createMaps({ current: REAL_LEGACY, fromHome, toHome: fromHome });
  const cacheSourceText = fs.readFileSync(path.join(root, 'data', 'recent-sessions-cache.json'), 'utf8');
  assert.equal(
    transformers['recent-sessions-cache-json'](cacheSourceText, identityCacheMaps),
    cacheSourceText,
    'an unchanged cache is returned byte-identically',
  );

  // the symlink is recreated as a symlink pointing into the TARGET root
  const link = path.join(dstRoot, 'live-data', 'current');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'live-data/current is still a symlink');
  assert.equal(fs.readlinkSync(link), path.join(toHome, '.memda', 'data', 'scrollback'));

  // rename entries land under the mapped name with the same bytes
  assert.equal(
    fs.readFileSync(path.join(dstRoot, 'data', 'memda-repair-fingerprints.json'), 'utf8'),
    '{"abc123":{"count":2,"firstSeenAt":"x","lastSeenAt":"y"}}\n',
  );

  // skip/rebuild entries are absent from the target
  for (const rel of ['logs', 'bin', 'run', 'locks', 'notarized-node', 'bundles', 'config-cache.json',
    'data/backups', `data/${L.pid}`, 'data/memda.pid', 'data/task-manager.db.v0-backup',
    `data/${L.brainWal}`, 'data/memda-brain.db-shm', 'data/agent-bundles', 'data/ctm-plugin',
    // the write-lock, marker and dev-lifecycle families fall to patterns
    'data/core.db.write-lock', 'data/core.db.write-lock.mutex', 'data/clean-shutdown.marker',
    'data/memda-lifecycle-dev-50149.jsonl']) {
    assert.equal(fs.existsSync(path.join(dstRoot, rel)), false, `${rel} must not be in the target`);
  }
  // The source's live host registry is skipped whole — the directory itself is not
  // created, so none of its pid/socket records (pool-1.json seeded above) reach the new home.
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'session-hosts')), false, 'the host registry dir is not in the target');
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'session-hosts', 'pool-1.json')), false, 'pool-1.json is not carried over');
  // db entries are the engine's; the file step does not write them either (opencode.db included,
  // CTM's own store joins the engine's DB list; its -wal falls under the skip patterns)
  for (const rel of [`data/${L.brainDb}`, 'data/task-manager.db', 'data/core.db', 'data/opencode.db', 'data/opencode.db-wal']) {
    assert.equal(fs.existsSync(path.join(dstRoot, rel)), false, `${rel} is the engine's`);
  }

  // counts
  assert.deepEqual([...stats.rebuild].sort(), ['bin', 'bundles', 'ctm-plugin', 'notarized-node']);
  // The bundle store is archived, never rebuilt-over or dropped.
  assert.equal(fs.existsSync(path.join(dstRoot, 'legacy-archive', 'data', 'agent-bundles', 'store', 'blob')), true, 'agent-bundles is archived');
  assert.equal(stats.transformed, 7, 'config, gateway, gws map, brain identity, CTM instance identity, dotenv, recent-sessions cache');
  assert.equal(stats.renamed, 2, 'the two memda-repair files');
  assert.ok(stats.copied > 0 && stats.skipped > 0 && stats.bytes > 0);

  // the source tree is unchanged
  assert.deepEqual(snapshotTree(root), before, 'the source tree is only read');
  assert.notEqual(before.length, 0);
});

test('in tools the identity maps copy every name unchanged and rewrite only home paths', (t) => {
  const { fromHome, toHome } = homes(t);
  const { root, envLines } = seed(fromHome, { unknown: false });
  // brand.js's own pair. In tools CURRENT equals LEGACY, so it is the identity: no name moves and only
  // the home prefix is rewritten. The oss export renames CURRENT, so the same pair is memda -> memda
  // there. Every expectation below is derived from the maps, so it holds in both trees.
  const maps = createMaps({ fromHome, toHome });
  const sameBrand = REAL_CURRENT.homeDirName === REAL_LEGACY.homeDirName;
  const cur = (name) => maps.mapName(name);
  const home = REAL_CURRENT.homeDirName;
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `unclassified: ${JSON.stringify(plan.unclassified)}`);

  const before = snapshotTree(root);
  const stats = applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, home);

  for (const entry of plan.entries) {
    const kind = actionKind(entry.action);
    assert.equal(path.basename(entry.dst), cur(entry.name), `${entry.name} keeps its mapped base name`);
    if (kind === 'skip' || kind === 'rebuild' || kind === 'db') assert.equal(fs.existsSync(entry.dst), false, `${entry.name} (${kind}) must not be written`);
  }
  assert.ok(fs.existsSync(path.join(dstRoot, 'data', cur(L.brainIdentity))));
  assert.ok(fs.existsSync(path.join(dstRoot, 'data', cur(L.repairFingerprints))));

  const identity = JSON.parse(fs.readFileSync(path.join(dstRoot, 'data', cur(L.brainIdentity)), 'utf8'));
  assert.equal(identity.instanceId, maps.mapIdentity(L.box), 'the identity map is the tree pair');
  const ctmIdentity = JSON.parse(fs.readFileSync(path.join(dstRoot, 'data', 'instance-id.json'), 'utf8'));
  assert.equal(ctmIdentity.instanceId, maps.mapIdentity(L.ctmBox), 'the CTM identity gets the same transform');

  const config = JSON.parse(fs.readFileSync(path.join(dstRoot, 'data', 'config.json'), 'utf8'));
  assert.equal(config[cur(L.tokenKey)], TOKEN_B);
  assert.equal(config.dataDir, maps.mapPath(L.tildeData), 'the ~ form is path-mapped');
  assert.equal(config.nested.imagesDir, path.join(toHome, home, 'data', 'images'), 'the home prefix is rewritten');

  const gateway = JSON.parse(fs.readFileSync(path.join(dstRoot, 'mcp-gateway.json'), 'utf8'));
  assert.deepEqual(Object.keys(gateway.mcpServers), [cur(L.mcpName), 'context7']);
  assert.equal(gateway.mcpServers[cur(L.mcpName)].cwd, path.join(toHome, home, 'data'));

  // the process-owned lines are dropped whatever this tree's pair is, and the alias pair that
  // is NOT process-owned still collides: in tools the alias is the RETIRED spelling of the canonical
  // key (LEGACY.retiredEnvNames), and the export maps both spellings onto the current one.
  const envText = fs.readFileSync(path.join(dstRoot, 'data', '.env'), 'utf8');
  for (const name of [L.portVar, L.dataDirVar, L.sessionsVar, L.aliasPortVar]) {
    assert.ok(envText.includes(`# migrated: process-owned dropped: ${name}=`), `${name} is dropped`);
  }
  assert.equal(envText.includes(`${cur(L.portVar)}=3456`), false, 'the port is not carried under any spelling');
  assert.equal(envText.includes('3456'), false, 'the port value is not carried');
  assert.ok(envText.includes(`export ${cur(L.skillConfigVar)}='${maps.mapPath(L.tildeData)}'`), 'the export prefix and the ~ form survive on a renamed setting');
  assert.ok(envText.includes(`${cur(L.tokenVar)}="${L.secret}"`), 'the secret is untouched');
  assert.equal(stats.duplicateKeys, 1);
  assert.equal(stats.dotenvProcessOwnedDropped, 4, 'the four process-owned lines are counted');
  assert.ok(envText.includes(`# migrated: duplicate of ${cur(L.tokenVar)}: ${L.aliasTokenVar}=`), 'the retired token spelling is the one commented out');
  assert.equal(envText.includes('9999'), false, 'the dropped alias value is not carried');

  // only the home prefix moves; the brand map is whatever this tree's pair is
  const toolsCache = JSON.parse(fs.readFileSync(path.join(dstRoot, 'data', 'recent-sessions-cache.json'), 'utf8'));
  assert.equal(toolsCache.at, 1750000000000);
  assert.equal(toolsCache.sessions[0].cwd, path.join(toHome, home, 'sessions', 'p1'));
  assert.equal(toolsCache.sessions[0].sourcePath, maps.mapPath(`${L.tildeData}/logs/rollout.jsonl`), 'the ~ form is path-mapped');
  assert.equal(toolsCache.sessions[0].title, L.title, 'a non-path string is not brand-renamed');
  assert.equal(toolsCache.sessions[0].gitBranch, L.branch);
  assert.equal(toolsCache.sessions[0].agentSessions[0].cwd, path.join(toHome, home, 'sessions', 'p1'));

  const dstEnv = envText.split('\r\n');
  assert.equal(dstEnv.length, envLines.length, 'no line was added or lost');
  if (sameBrand) {
    // a line that needs no rewrite is byte-identical; only the rewritten and dropped lines move (the
    // process-owned drops, the renamed skill-config path and the retired token alias, asserted above)
    envLines.forEach((line, i) => {
      if ([1, 2, 3, 4, 8, 9].includes(i)) return;
      assert.equal(dstEnv[i], line, `line ${i} is byte-identical`);
    });
  }

  assert.equal(fs.readlinkSync(path.join(dstRoot, 'live-data', 'current')), path.join(toHome, home, 'data', 'scrollback'));
  assert.deepEqual(snapshotTree(root), before, 'the source tree is only read');
});

// ── the stale oauth-proxy instance record ────────────────────────────────────────────────────────
//
// `data/oauth-proxy/` is class `copy` (the per-spawn admin secret and the proxy log are owner state),
// but the RUNTIME RECORD that lives in it is not: `<dataDir>/oauth-proxy/instance.json` is the
// pid/port/startedAt publication of the OLD proxy process
// (packages/ctm/lib/model-proxy/proxy-instance-record.js:39-43). The child removes it on an
// explicit stop and CTM adopts a survivor through it, so a copy that survives an unclean stop points
// the migrated install at a stale pid and the legacy port — the exact collision the cutover exists to
// avoid. It is therefore a nested `skip` (the mechanism the provider key already uses), for BOTH the
// resolved data dir and the `live-data/` twin a split install (`MEMDA_DATA_DIR=<home>/live-data`)
// really has.
test('the oauth-proxy runtime record is skipped, both layouts, and still counts as reached', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  const write = (rel, content) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const record = `${JSON.stringify({ version: 1, protocol: 'proxy-v1', pid: 4242, port: 3458, startedAt: '2026-01-01T00:00:00.000Z' })}\n`;
  write('data/oauth-proxy/instance.json', record);
  write('data/oauth-proxy/admin-secret', 'example-secret\n');
  write('data/oauth-proxy/oauth-proxy.log', 'a request line\n');
  write('data/oauth-proxy/oauth-proxy.log.1', 'a rotated line\n');
  write('live-data/oauth-proxy/instance.json', record);

  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  // `manifestFor` mirrors only the tables the other tests need; this one needs `nested` too (the
  // mechanism the skip rides), which it takes as read -- its keys are brand-free except `sessions/*`.
  const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const classes = { ...manifestFor(maps), nested: Object.fromEntries(Object.entries(raw.nested).map(([key, value]) => [maps.mapName(key), value])) };
  const plan = planFiles({ fromHome, toHome, classes, maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  const skipped = plan.entries.filter((entry) => actionKind(entry.action) === 'skip').map((entry) => entry.nested).sort();
  assert.deepEqual(skipped, ['data/oauth-proxy/instance.json', 'live-data/oauth-proxy/instance.json']);
  // Excluded from the parent's byte copy, so exactly one decision covers each file.
  for (const entry of plan.entries.filter((e) => actionKind(e.action) === 'skip')) {
    assert.equal(plan.excludes.has(path.resolve(entry.src)), true, `${entry.nested} is excluded from the copy`);
  }

  const stats = applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'oauth-proxy', 'instance.json')), false, 'the stale record is not carried');
  assert.equal(fs.existsSync(path.join(dstRoot, 'live-data', 'oauth-proxy', 'instance.json')), false, 'nor its live-data twin');
  assert.equal(fs.readFileSync(path.join(dstRoot, 'data', 'oauth-proxy', 'admin-secret'), 'utf8'), 'example-secret\n', 'the secret is still carried');
  assert.equal(fs.readFileSync(path.join(dstRoot, 'data', 'oauth-proxy', 'oauth-proxy.log'), 'utf8'), 'a request line\n', 'so is the log');
  assert.equal(fs.readFileSync(path.join(dstRoot, 'data', 'oauth-proxy', 'oauth-proxy.log.1'), 'utf8'), 'a rotated line\n');
  // Reached, not dropped: the accounting sees every source file decided about (0 unaccounted).
  const accounting = accountFiles(plan, stats);
  assert.equal(accounting.unaccounted, 0, `unaccounted: ${accounting.unaccountedNames.join(', ')}`);
  assert.equal(stats.skipped, 2, 'both records are counted as skips');
});

// A large home plans one entry per session file of a moved sessions directory (sessions-consolidate.js),
// and `entries.push(...sessionsInfo.entries)` passed each as a call argument: past about 100k V8 throws
// RangeError "Maximum call stack size exceeded" and the whole run exits 3 (a large real home's seed pass).
test('the files plan appends a list of 300k entries without a call-stack overflow', () => {
  const items = Array.from({ length: 300000 }, (_, i) => ({ name: `s${i}.jsonl` }));
  assert.throws(() => [].push(...items), RangeError, 'the spread form overflows at this size on this Node');
  const target = [{ name: 'first' }];
  assert.equal(appendAll(target, items), target, 'appends in place');
  assert.equal(target.length, 300001);
  assert.equal(target[300000].name, 's299999.jsonl');
  // No plan module may reintroduce the spread form on a list a home's size controls.
  for (const file of ['files.js', 'pinned-dir-adopt.js']) {
    const code = fs.readFileSync(path.join(__dirname, '..', 'lib', 'migrate', file), 'utf8')
      .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(code, /\.push\(\.\.\./, `${file} spreads a list into push()`);
  }
});

// ── a planned SOURCE path that VANISHES between the plan and the copy (the live-source race) ───────
//
// `migrate --sync` seeds from a LIVE source home, so files rotate, seal and prune while the run is in
// flight. CTM's scrollback archive is the one that bit: it writes `<hour>.rows.jsonl` and later SEALS the
// shard -- gzip to `<hour>.rows.jsonl.gz` through a tmp+rename, then UNLINK the plain part
// (packages/ctm/lib/scrollback-archive-store.js:328-378). The census/plan listed the plain file;
// 65 minutes later the file step's bare lstat found it gone and the run died
// (`internal error: Error: ENOENT ... lstat '<home>/data/scrollback-archive/<uuid>/<hour>.rows.jsonl'`,
// exit 3). A planned SOURCE path that is ENOENT (or whose parent went with it, ENOTDIR) at copy time is
// NOT an internal error: it is skipped, counted, and its RELATIVE name recorded (counts + names only,
// never contents); the successor the next catch-up pass carries is what restores it. Every test below
// threw ENOENT before the guard was added.

test('a planned copy file that vanishes after the plan is skipped and counted, never an internal error', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  writeUnder(root, 'data/keys/keep.txt', 'keep\n');
  const doomed = writeUnder(root, 'data/vapid.json', VAPID, 0o600);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  assert.ok(plan.entries.some((entry) => path.resolve(entry.src) === path.resolve(doomed)), 'vapid.json is its own planned copy entry');

  fs.rmSync(doomed); // the live source rotates it away between the plan and the copy
  const stats = applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'vapid.json')), false, 'the vanished file is not carried');
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'keys', 'keep.txt')), true, 'its surviving sibling is');
  assert.equal(stats.vanished.count, 1, 'exactly one planned source path vanished');
  assert.deepEqual(stats.vanished.sample, ['data/vapid.json'], 'recorded by its RELATIVE source name');
});

test('a whole planned source directory that vanishes is skipped and leaves no ghost directory', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  writeUnder(root, 'data/scrollback-archive/u-1/20261201T18.rows.jsonl', '{"r":1}\n');
  writeUnder(root, 'data/vapid.json', VAPID, 0o600);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  assert.ok(plan.entries.some((entry) => actionKind(entry.action) === 'copy' && path.resolve(entry.src) === path.resolve(path.join(root, 'data', 'scrollback-archive'))), 'the directory is a planned copy entry');

  fs.rmSync(path.join(root, 'data', 'scrollback-archive'), { recursive: true, force: true });
  const stats = applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'scrollback-archive')), false, 'a vanished directory is not recreated empty');
  assert.equal(stats.vanished.count, 1);
  assert.deepEqual(stats.vanished.sample, ['data/scrollback-archive']);
});

test('the scrollback seal shape: the plain shard vanishes and its sealed .gz is carried', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  const shard = writeUnder(root, 'data/scrollback-archive/u-1/20261201T18.rows.jsonl', '{"r":1}\n');
  writeUnder(root, 'data/vapid.json', VAPID, 0o600);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  // The shard is claimed as ITS OWN entry by a nested glob, so the plan names the plain file the seal
  // later unlinks (exactly the real plan's per-file view of the archive tree).
  const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const classes = {
    ...manifestFor(maps),
    nested: { ...Object.fromEntries(Object.entries(raw.nested).map(([key, value]) => [maps.mapName(key), value])), 'data/scrollback-archive/*/*.rows.jsonl': 'copy' },
  };
  const plan = planFiles({ fromHome, toHome, classes, maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  assert.ok(plan.entries.some((entry) => path.resolve(entry.src) === path.resolve(shard)), 'the plain shard is its own planned entry');

  // Between the plan and the copy: gzip to `<h>.rows.jsonl.gz` (tmp + rename), then unlink the plain part.
  fs.rmSync(shard);
  writeUnder(root, 'data/scrollback-archive/u-1/20261201T18.rows.jsonl.gz', 'GZ-DATA');
  const stats = applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  assert.equal(stats.vanished.count, 1);
  assert.deepEqual(stats.vanished.sample, ['data/scrollback-archive/u-1/20261201T18.rows.jsonl']);
  assert.equal(
    fs.readFileSync(path.join(dstRoot, 'data', 'scrollback-archive', 'u-1', '20261201T18.rows.jsonl.gz'), 'utf8'),
    'GZ-DATA',
    'the sealed successor is carried by the same pass',
  );
});

test('a planned transform file that vanishes is skipped and counted', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  writeUnder(root, 'data/vapid.json', VAPID, 0o600);
  const doomed = writeUnder(root, 'data/config.json', '{"memdaToken":"x"}\n', 0o600);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  assert.ok(plan.entries.some((entry) => actionKind(entry.action) === 'transform' && path.resolve(entry.src) === path.resolve(doomed)));

  fs.rmSync(doomed); // the source rotated between the plan and the transform
  const stats = applyFiles(plan, { maps });
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  assert.equal(fs.existsSync(path.join(dstRoot, 'data', 'config.json')), false, 'the vanished transform writes nothing');
  assert.equal(stats.vanished.count, 1);
  assert.deepEqual(stats.vanished.sample, ['data/config.json']);
});

test('verify-files tolerates a transform whose SOURCE vanished since it was written', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  writeUnder(root, 'data/vapid.json', VAPID, 0o600);
  writeUnder(root, 'data/config.json', '{"memdaToken":"x"}\n', 0o600);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  const manifest = createManifestWriter({ targetRoot: dstRoot });
  applyFiles(plan, { maps, manifest });
  manifest.flush({ force: true });

  fs.rmSync(path.join(root, 'data', 'config.json')); // the live source rotates it away before verify
  const outcome = verifyFiles({ targetRoot: dstRoot, srcRoot: plan.srcRoot, manifest: readManifest(dstRoot), maps, transform: runTransformer });
  assert.equal(outcome.ok, true, `a vanished transform source is not a mismatch: ${JSON.stringify(outcome.mismatches)}`);
});

test('verify-files does not call a vanished SOURCE "missing" from the target, but still fails a live one', (t) => {
  const { fromHome, toHome } = homes(t);
  const root = path.join(fromHome, L.home);
  writeUnder(root, 'data/vapid.json', VAPID, 0o600);
  writeUnder(root, 'data/config.json', '{"memdaToken":"x"}\n', 0o600);
  const maps = createMaps({ current: EXPORT_CURRENT, fromHome, toHome });
  const plan = planFiles({ fromHome, toHome, classes: manifestFor(maps), maps });
  assert.equal(plan.ok, true, `plan refused: ${JSON.stringify(plan.unclassified)}`);
  const dstRoot = path.join(toHome, EXPORT_CURRENT.homeDirName);
  const manifest = createManifestWriter({ targetRoot: dstRoot });
  applyFiles(plan, { maps, manifest });
  manifest.flush({ force: true });

  // Absent from BOTH sides now: the entry's source is gone, so nothing was ever carried -- not "missing".
  fs.rmSync(path.join(dstRoot, 'data', 'config.json'));
  fs.rmSync(path.join(root, 'data', 'config.json'));
  const bothGone = verifyFiles({ targetRoot: dstRoot, srcRoot: plan.srcRoot, manifest: readManifest(dstRoot), maps, transform: runTransformer });
  assert.equal(bothGone.ok, true, `a path gone from both sides is not missing: ${JSON.stringify(bothGone.mismatches)}`);

  // A source that is STILL there but whose target is gone is a genuine failure (do not weaken that).
  const other = homes(t);
  const otherRoot = path.join(other.fromHome, L.home);
  writeUnder(otherRoot, 'data/vapid.json', VAPID, 0o600);
  writeUnder(otherRoot, 'data/config.json', '{"memdaToken":"x"}\n', 0o600);
  const otherMaps = createMaps({ current: EXPORT_CURRENT, fromHome: other.fromHome, toHome: other.toHome });
  const otherPlan = planFiles({ fromHome: other.fromHome, toHome: other.toHome, classes: manifestFor(otherMaps), maps: otherMaps });
  const otherDst = path.join(other.toHome, EXPORT_CURRENT.homeDirName);
  const otherManifest = createManifestWriter({ targetRoot: otherDst });
  applyFiles(otherPlan, { maps: otherMaps, manifest: otherManifest });
  otherManifest.flush({ force: true });
  fs.rmSync(path.join(otherDst, 'data', 'config.json')); // the target is gone, the source stays
  const liveSource = verifyFiles({ targetRoot: otherDst, srcRoot: otherPlan.srcRoot, manifest: readManifest(otherDst), maps: otherMaps, transform: runTransformer });
  assert.equal(liveSource.ok, false, 'a present source with a missing target must still fail');
  assert.ok(liveSource.mismatches.some((line) => /config\.json: missing from the target/.test(line)), `expected a missing-from-the-target mismatch: ${JSON.stringify(liveSource.mismatches)}`);
});
