'use strict';

// Guards the read-only-code-dir boot path: when the config directory cannot be
// written -- a fresh npm global install with no write permission, or a filesystem
// write guard that refuses with its own error code -- loadOrCreateConfig() must
// not propagate the failure. Both writes are best-effort: a failed persist logs
// ONE warning and boot continues on the in-memory config. Reading an existing but
// unparsable config still throws.
//
// Unit tier: node builtins + ../lib/agent-config.js only -- no brain DB, no
// child process, no port, no network. Every fixture lives under os.tmpdir(); the
// real <memda>/memda-config.json is never read or written.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadOrCreateConfig } = require('../lib/agent-config');

const scratchDirs = [];

/** A fresh temp dir per fixture; the read-only modes are undone before removal. */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agent-config-'));
  scratchDirs.push(dir);
  t.after(() => { try { fs.chmodSync(dir, 0o755); } catch { /* HANDLE: already gone or never made read-only */ } });
  return dir;
}

/** A console-like sink so the warning count is observable without touching stdout. */
function captureLog() {
  const lines = [];
  const warns = [];
  const collect = (bucket) => (...args) => bucket.push(args.map(String).join(' '));
  return { lines, warns, log: collect(lines), warn: collect(warns), error: collect(warns) };
}

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function readConfig(configPath) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

/** The default shape, byte-for-byte the object loadOrCreateConfig has always built. */
function expectedDefaults(envName) {
  const parts = envName.split(/\s+/);
  return {
    owner: {
      name: envName,
      first_name: parts[0],
      last_name: parts.slice(1).join(' '),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
    adapters: {
      slack: { enabled: false },
      imessage: { enabled: true, services: ['iMessage', 'SMS', 'RCS'] },
    },
    intervals: { ingest_ms: 60000, think_ms: 120000 },
    channels: {
      imessage: { enabled: false, buddy_id: '' },
      telegram: { enabled: false, bot_token: '', owner_chat_id: null },
    },
  };
}

test.after(() => {
  for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('(i) missing config in a read-only dir boots on built-in defaults, warns once, writes nothing', (t) => {
  if (isRoot()) { t.skip('uid 0: mode 0o555 does not deny writes'); return; }
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const log = captureLog();
  fs.chmodSync(dir, 0o555);

  const config = loadOrCreateConfig({ configPath, env: { MEMDA_OWNER_NAME: 'Ada Example' }, log });

  assert.deepEqual(config, expectedDefaults('Ada Example'));
  assert.equal(fs.existsSync(configPath), false);
  assert.equal(log.warns.length, 1);
  assert.ok(log.warns[0].startsWith(`[memda] could not write ${configPath}: `), log.warns[0]);
  assert.match(log.warns[0], /not persisted/);
});

test('(i-b) the default env argument is process.env: an unset MEMDA_OWNER_NAME yields Unknown', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const log = captureLog();
  const had = Object.prototype.hasOwnProperty.call(process.env, 'MEMDA_OWNER_NAME');
  const saved = process.env.MEMDA_OWNER_NAME;
  delete process.env.MEMDA_OWNER_NAME;
  t.after(() => {
    if (had) process.env.MEMDA_OWNER_NAME = saved;
    else delete process.env.MEMDA_OWNER_NAME;
  });

  const config = loadOrCreateConfig({ configPath, log });

  assert.equal(config.owner.name, 'Unknown');
  assert.equal(config.owner.first_name, 'Unknown');
  assert.equal(config.owner.last_name, '');
  assert.equal(log.warns.length, 0);
});

test('(ii) missing config in a writable dir is created mode 0600, equal to the returned config', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const log = captureLog();

  const config = loadOrCreateConfig({ configPath, env: { MEMDA_OWNER_NAME: 'Gina Example', SLACK_TOKEN: 'xoxb-test' }, log });

  const stat = fs.statSync(configPath);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.deepEqual(readConfig(configPath), JSON.parse(JSON.stringify(config)));
  assert.equal(config.adapters.slack.enabled, true);
  assert.equal(log.warns.length, 0);
  assert.equal(log.lines.filter((line) => line.includes(`Created config at ${configPath}`)).length, 1);
});

test('(iii) placeholder owner + MEMDA_OWNER_NAME on a read-only config file: env owner returned, one warning', (t) => {
  if (isRoot()) { t.skip('uid 0: mode 0o444 does not deny writes'); return; }
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const log = captureLog();
  const bytes = `${JSON.stringify({ owner: { name: 'Unknown', first_name: '', last_name: '' }, intervals: { ingest_ms: 1 } }, null, 2)}\n`;
  fs.writeFileSync(configPath, bytes);
  fs.chmodSync(configPath, 0o444);

  const config = loadOrCreateConfig({ configPath, env: { MEMDA_OWNER_NAME: 'Gina Example' }, log });

  assert.equal(config.owner.name, 'Gina Example');
  assert.equal(config.owner.first_name, 'Gina');
  assert.equal(config.owner.last_name, 'Example');
  assert.equal(log.warns.length, 1);
  assert.ok(log.warns[0].startsWith(`[memda] could not write ${configPath}: `), log.warns[0]);
  assert.equal(fs.readFileSync(configPath, 'utf8'), bytes);
});

test('(iii-b) a write guard refusing with its own code is tolerated the same way', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const log = captureLog();
  const bytes = `${JSON.stringify({ owner: { name: 'Unknown' } }, null, 2)}\n`;
  fs.writeFileSync(configPath, bytes);
  fs.chmodSync(configPath, 0o444);

  // The write guard is not a POSIX mode: it refuses the write with its own code.
  // A read-only DIRECTORY alone would not deny a truncating write to an existing,
  // still-writable config file, so this stands in for it.
  const original = fs.writeFileSync;
  fs.writeFileSync = () => {
    throw Object.assign(new Error(`blocked by code-dir write guard: ${configPath}`), { code: 'MEMDA_EGRESS_DENIED' });
  };
  let config;
  try {
    config = loadOrCreateConfig({ configPath, env: { MEMDA_OWNER_NAME: 'Gina Example' }, log });
  } finally {
    fs.writeFileSync = original;
  }

  assert.equal(config.owner.name, 'Gina Example');
  assert.equal(log.warns.length, 1);
  assert.match(log.warns[0], /MEMDA_EGRESS_DENIED/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), bytes);
});

test('(iv) an existing valid config is returned unchanged and never rewritten', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const log = captureLog();
  const bytes = `${JSON.stringify({ owner: { name: 'Real Owner', first_name: 'Real', last_name: 'Owner' }, intervals: { ingest_ms: 5 } }, null, 2)}\n`;
  fs.writeFileSync(configPath, bytes);
  fs.chmodSync(configPath, 0o444);
  const before = fs.statSync(configPath).mtimeMs;

  const config = loadOrCreateConfig({ configPath, env: { MEMDA_OWNER_NAME: 'Someone Else' }, log });

  assert.equal(config.owner.name, 'Real Owner');
  assert.deepEqual(config, { owner: { name: 'Real Owner', first_name: 'Real', last_name: 'Owner' }, intervals: { ingest_ms: 5 } });
  assert.equal(log.warns.length + log.lines.length, 0);
  assert.equal(fs.readFileSync(configPath, 'utf8'), bytes);
  assert.equal(fs.statSync(configPath).mtimeMs, before);
});

test('(v) an existing but unparsable config still throws', (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'memda-config.json');
  const log = captureLog();
  fs.writeFileSync(configPath, '{ not json');

  assert.throws(() => loadOrCreateConfig({ configPath, env: {}, log }), SyntaxError);
  assert.equal(log.warns.length, 0);
});
