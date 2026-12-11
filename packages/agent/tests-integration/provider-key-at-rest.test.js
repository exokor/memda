'use strict';

// Provider API keys encrypted at rest.
//
// Every case runs against a temp brain DB and temp data dir created by this file, so
// no live Memda data is ever read or written (tests/helpers/temp-brain-db.js refuses
// a dir inside the real ~/.memda regardless of $HOME). The key file is resolved
// beside that temp brain DB, exactly as production resolves it.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const Database = require('better-sqlite3');
const brain = require('../brain');
const providerKeys = require('../lib/provider-key-at-rest');
const { cloneDb } = require('../tests/helpers/temp-brain-db');

const KEY_FILE_REL = path.join('keys', 'provider.key');

let dataDir;
let dbPath;
let keyPath;

function rawRow(id) {
  return brain.getDb().prepare(
    'SELECT id, api_key_encrypted, updated_at FROM model_providers WHERE id = ?',
  ).get(id);
}

function seedRow({ id, type = 'openai', key, name = null }) {
  brain.getDb().prepare(
    `INSERT INTO model_providers (id, name, type, api_key_encrypted, enabled)
     VALUES (?, ?, ?, ?, 1)`,
  ).run(id, name || id, type, key ?? null);
}

function syntheticKey() {
  return `sk-test-${crypto.randomBytes(8).toString('hex')}`;
}

function modeOf(target) {
  return fs.statSync(target).mode & 0o777;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-key-test-'));
  dbPath = path.join(dataDir, 'brain.db');
  keyPath = path.join(dataDir, KEY_FILE_REL);
  brain.closeDb(true);
  cloneDb(dataDir, { name: 'brain.db' });
});

afterEach(() => {
  brain.closeDb(true);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('the leaf seals, opens, and passes legacy/empty values through unchanged', () => {
  const keySource = providerKeys.createFileKeySource({ dataDir });
  assert.equal(providerKeys.sealProviderKey(null, { keySource }), null);
  assert.equal(providerKeys.sealProviderKey('', { keySource }), '');
  assert.equal(fs.existsSync(keyPath), false, 'sealing nothing must not create a key');
  assert.equal(providerKeys.openProviderKey(null, { keySource }), null);
  assert.equal(providerKeys.openProviderKey('sk-legacy-plaintext', { keySource }), 'sk-legacy-plaintext');
  assert.equal(providerKeys.isSealed('sk-legacy-plaintext'), false);

  const sealed = providerKeys.sealProviderKey('sk-test-roundtrip', { keySource });
  assert.equal(providerKeys.isSealed(sealed), true);
  assert.equal(sealed.split(':').length, 4);
  assert.equal(providerKeys.openProviderKey(sealed, { keySource }), 'sk-test-roundtrip');
  // Re-sealing an already-sealed value must not double-wrap it.
  const resealed = providerKeys.sealProviderKey(sealed, { keySource });
  assert.equal(resealed.startsWith('v1:v1:'), false);
  assert.equal(providerKeys.openProviderKey(resealed, { keySource }), 'sk-test-roundtrip');

  assert.throws(() => providerKeys.openProviderKey('v1:not-base64', { keySource }), (error) => {
    assert.equal(error.code, 'PROVIDER_KEY_UNREADABLE');
    return true;
  });
});

test('saveSetupProvider stores ciphertext and every row reader returns the plaintext', () => {
  const key = syntheticKey();
  brain.saveSetupProvider({ type: 'anthropic', apiKeyEncrypted: key, registerModel: false });

  const stored = rawRow('anthropic-default').api_key_encrypted;
  assert.equal(typeof stored, 'string');
  assert.ok(stored.startsWith('v1:'), `stored value must start with v1: (got ${stored.slice(0, 8)}…)`);
  assert.equal(stored.includes(key), false, 'the raw column must not contain the plaintext key');
  assert.equal(stored.includes(key.slice(7)), false, 'the raw column must not contain the key body');

  assert.equal(brain.getModelProviderWithKey('anthropic-default').api_key_encrypted, key);
  assert.equal(brain.getModelProvider('anthropic-default').api_key_encrypted, key);
  assert.equal(brain.getProviderByType('anthropic').api_key_encrypted, key);
  assert.equal(brain.getPreferredModelProviderForType('anthropic').api_key_encrypted, key);

  // listExecutableModelProvidersByType only returns rows that own an enabled model
  // So give this provider one and check the opened value comes through there too.
  brain.upsertModelRegistryEntry({
    id: 'anthropic-default:probe-model',
    providerId: 'anthropic-default',
    modelId: 'probe-model',
    displayName: 'probe-model',
    capabilities: ['chat'],
    enabled: true,
  });
  assert.equal(brain.listExecutableModelProvidersByType('anthropic')[0].api_key_encrypted, key);

  // Key custody: 0700 dir, 0600 file.
  assert.equal(modeOf(path.dirname(keyPath)), 0o700, 'keys/ must be 0700');
  assert.equal(modeOf(keyPath), 0o600, 'provider.key must be 0600');

  // A second, blank-on-edit save (preserveExistingKey) must keep the same plaintext and
  // must not re-seal into a different value.
  brain.saveSetupProvider({ type: 'anthropic', registerModel: false });
  assert.equal(brain.getModelProviderWithKey('anthropic-default').api_key_encrypted, key);
  assert.equal(rawRow('anthropic-default').api_key_encrypted, stored);
});

test('a no-op upsert of the same plaintext neither re-stamps updated_at nor re-seals', async () => {
  const key = syntheticKey();
  brain.saveSetupProvider({ type: 'openai', apiKeyEncrypted: key, registerModel: false });
  const sentinel = '2000-01-01 00:00:00';
  brain.getDb().prepare('UPDATE model_providers SET updated_at = ? WHERE id = ?').run(sentinel, 'openai-default');
  const before = rawRow('openai-default');

  brain.upsertModelProvider({
    id: 'openai-default', name: 'openai', type: 'openai', apiKeyEncrypted: key, enabled: true,
  });

  const after = rawRow('openai-default');
  assert.equal(after.updated_at, sentinel, 'a no-op write must not re-stamp updated_at');
  assert.equal(after.api_key_encrypted, before.api_key_encrypted, 'a no-op write must not re-seal');
  assert.equal(brain.getModelProviderWithKey('openai-default').api_key_encrypted, key);
});

test('the boot migration seals plaintext rows, backs up only the provider rows, and the backup restores', async () => {
  const seeded = syntheticKey();
  const other = syntheticKey();
  seedRow({ id: 'legacy-anthropic', type: 'anthropic', key: seeded });
  seedRow({ id: 'legacy-openai', type: 'openai', key: other });
  seedRow({ id: 'legacy-empty', type: 'ollama', key: null });

  const result = await providerKeys.sealPlaintextProviderKeys({ db: brain.getDb() });
  assert.equal(result.status, 'sealed');
  assert.equal(result.sealed, 2);
  assert.ok(result.backupPath, 'a pre-seal provider backup path must be reported');
  assert.ok(fs.existsSync(result.backupPath));
  assert.match(path.basename(result.backupPath), /^provider-keys-pre-seal-.+\.db$/);
  assert.equal(modeOf(result.backupPath), 0o600, 'the backup file must be 0600');
  assert.equal(modeOf(path.dirname(result.backupPath)), 0o700, 'the backups/ dir must be 0700');
  // The backup is the provider ROWS, not a copy of the brain — the boot step's
  // cost no longer depends on brain size — and it strands neither a temp nor a sidecar.
  assert.deepEqual(
    fs.readdirSync(path.dirname(result.backupPath)),
    [path.basename(result.backupPath)],
    'the row backup leaves exactly one file: no dot-temp, no -journal/-wal/-shm',
  );

  assert.ok(rawRow('legacy-anthropic').api_key_encrypted.startsWith('v1:'));
  assert.equal(rawRow('legacy-empty').api_key_encrypted, null, 'an empty credential stays empty');
  assert.equal(brain.getModelProviderWithKey('legacy-anthropic').api_key_encrypted, seeded);

  // Idempotent: a second run finds nothing plaintext and touches nothing.
  const again = await providerKeys.sealPlaintextProviderKeys({ db: brain.getDb() });
  assert.equal(again.status, 'already-sealed');
  assert.equal(again.sealed, 0);
  assert.equal(again.backupPath, null, 'nothing to seal ⇒ no backup is written');

  // Recovery: the backup holds the PRE-seal provider rows — in plaintext,
  // which is the point of the safety net — and copying them back leaves rows that open to
  // the seeded values with the original key.
  const backup = new Database(result.backupPath, { readonly: true });
  try {
    assert.deepEqual(
      backup.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name),
      ['model_providers'],
      'the pre-seal backup holds the provider table and nothing else',
    );
    const restoredRows = backup.prepare('SELECT id, api_key_encrypted FROM model_providers').all();
    assert.equal(
      restoredRows.find((row) => row.id === 'legacy-anthropic').api_key_encrypted,
      seeded,
      'the backup holds the plaintext pre-seal row',
    );
    const restore = brain.getDb().prepare('UPDATE model_providers SET api_key_encrypted = ? WHERE id = ?');
    brain.getDb().transaction(() => {
      for (const row of restoredRows) restore.run(row.api_key_encrypted, row.id);
    })();
    assert.equal(
      providerKeys.openProviderKey(rawRow('legacy-anthropic').api_key_encrypted, { dataDir }),
      seeded,
      'the restored row must open to the seeded value with the original key',
    );
    assert.equal(rawRow('legacy-openai').api_key_encrypted, other, 'every restored row comes back');
    assert.equal(rawRow('legacy-empty').api_key_encrypted, null);
  } finally {
    backup.close();
  }
});

test('a missing key over existing v1: rows is a named refusal and changes nothing', async () => {
  const key = syntheticKey();
  brain.saveSetupProvider({ type: 'openai', apiKeyEncrypted: key, registerModel: false });
  const before = rawRow('openai-default').api_key_encrypted;
  fs.rmSync(keyPath);

  await assert.rejects(
    providerKeys.sealPlaintextProviderKeys({ db: brain.getDb() }),
    (error) => {
      assert.equal(error.code, 'PROVIDER_KEY_MISSING');
      return true;
    },
  );
  assert.throws(() => brain.getModelProviderWithKey('openai-default'), (error) => {
    assert.equal(error.code, 'PROVIDER_KEY_MISSING');
    return true;
  });
  assert.equal(rawRow('openai-default').api_key_encrypted, before, 'a refusal must leave the row byte-identical');
});

test('a wrong key over existing v1: rows is a named refusal and changes nothing', async () => {
  const key = syntheticKey();
  brain.saveSetupProvider({ type: 'openai', apiKeyEncrypted: key, registerModel: false });
  seedRow({ id: 'plaintext-openai', type: 'openai', key: syntheticKey() });
  const sealedBefore = rawRow('openai-default').api_key_encrypted;
  const plaintextBefore = rawRow('plaintext-openai').api_key_encrypted;

  // Replace the key file with a different 32-byte key.
  fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o600 });

  await assert.rejects(
    providerKeys.sealPlaintextProviderKeys({ db: brain.getDb() }),
    (error) => {
      assert.equal(error.code, 'PROVIDER_KEY_UNREADABLE');
      return true;
    },
  );
  assert.throws(() => providerKeys.openProviderKey(sealedBefore, { dataDir }), (error) => {
    assert.equal(error.code, 'PROVIDER_KEY_UNREADABLE');
    return true;
  });
  assert.equal(rawRow('openai-default').api_key_encrypted, sealedBefore);
  assert.equal(rawRow('plaintext-openai').api_key_encrypted, plaintextBefore, 'no plaintext row may be half-migrated');
});

test('a failure while sealing row 2 of 3 rolls every row back', async () => {
  seedRow({ id: 'roll-a', type: 'openai', key: syntheticKey() });
  seedRow({ id: 'roll-b', type: 'openai', key: syntheticKey() });
  seedRow({ id: 'roll-c', type: 'openai', key: syntheticKey() });
  const before = ['roll-a', 'roll-b', 'roll-c'].map((id) => rawRow(id).api_key_encrypted);

  await assert.rejects(
    providerKeys.sealPlaintextProviderKeys({
      db: brain.getDb(),
      seal: (value, row) => {
        if (row.id === 'roll-b') throw new Error('injected seal failure');
        return providerKeys.sealProviderKey(value, { db: brain.getDb() });
      },
    }),
    /injected seal failure/,
  );

  assert.deepEqual(
    ['roll-a', 'roll-b', 'roll-c'].map((id) => rawRow(id).api_key_encrypted),
    before,
    'a failed migration must leave all three rows unchanged',
  );
});

test('the key file is published atomically: one key, 32 bytes, never a partial read', async () => {
  const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-key-race-'));
  const racePath = path.join(raceDir, KEY_FILE_REL);
  const keysDir = path.dirname(racePath);
  try {
    const first = providerKeys.createFileKeySource({ dataDir: raceDir });
    const winner = first.create();
    assert.equal(winner.length, 32);
    assert.equal(modeOf(racePath), 0o600);
    assert.equal(fs.readFileSync(racePath).length, 32, 'the published file is always a complete key');
    assert.deepEqual(fs.readdirSync(keysDir), ['provider.key'], 'publication leaves no temp file behind');

    // The second creator must adopt the winner's key rather than mint a different one,
    // and must not leave its own temp file behind either.
    const second = providerKeys.createFileKeySource({ dataDir: raceDir });
    assert.deepEqual(second.create(), winner, 'an existing key file is never replaced');
    assert.deepEqual(fs.readFileSync(racePath), winner, "the winner's bytes are intact");
    assert.deepEqual(fs.readdirSync(keysDir), ['provider.key']);

    // A genuine multi-process race: writers stage+link a fresh path at the same instant
    // while readers poll it, and NO reader may ever observe a partial (non-32-byte) key.
    const implPath = JSON.stringify(require.resolve('../lib/provider-key-at-rest'));
    const script = `
      const m = require(${implPath});
      const src = m.createFileKeySource({ dataDir: process.argv[1] });
      if (process.argv[2] === 'write') {
        process.stdout.write('KEY:' + src.create().toString('hex'));
      } else {
        const deadline = Date.now() + 5000;
        let complete = 0;
        for (;;) {
          const key = src.read();
          if (key) {
            if (key.length !== 32) { process.stdout.write('PARTIAL:' + key.length); process.exit(3); }
            complete += 1;
            if (complete > 8) break;
          }
          if (Date.now() > deadline) break;
        }
        process.stdout.write('READ_OK:' + complete);
      }
    `;
    const run = (mode) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, raceDir, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`child ${mode} exit ${code}: ${err}`))));
    });
    // Fresh path so both writers race on a file that does not exist yet: exactly one
    // wins the publish, and the loser adopts the winner's key.
    fs.rmSync(racePath);
    const [a, b, readA, readB] = await Promise.all([run('write'), run('write'), run('read'), run('read')]);
    assert.match(a, /^KEY:[a-f0-9]{64}$/);
    assert.equal(a, b, 'two concurrent creators must agree on ONE key');
    assert.deepEqual(fs.readFileSync(racePath).toString('hex'), a.slice(4), 'the surviving file holds that one key');
    assert.notEqual(a, `KEY:${winner.toString('hex')}`, 'sanity: the fresh race minted a new key');
    assert.match(readA, /^READ_OK:/, `a reader must never see a partial key (got ${readA})`);
    assert.match(readB, /^READ_OK:/, `a reader must never see a partial key (got ${readB})`);
    assert.deepEqual(fs.readdirSync(keysDir), ['provider.key'], 'no temp file survives the race');
  } finally {
    fs.rmSync(raceDir, { recursive: true, force: true });
  }
});

test('decrypt-in-place writes every sealed row back as plaintext, including post-migration rows', async () => {
  const migrated = syntheticKey();
  seedRow({ id: 'pre-migration', type: 'openai', key: migrated });
  await providerKeys.sealPlaintextProviderKeys({ db: brain.getDb() });
  assert.ok(rawRow('pre-migration').api_key_encrypted.startsWith('v1:'));

  const late = syntheticKey();
  brain.upsertModelProvider({ id: 'post-migration', name: 'post', type: 'openai', apiKeyEncrypted: late });
  assert.ok(rawRow('post-migration').api_key_encrypted.startsWith('v1:'));

  const result = providerKeys.decryptProviderKeysInPlace({ db: brain.getDb() });
  assert.equal(result.status, 'decrypted');
  assert.equal(result.decrypted, 2);
  assert.equal(rawRow('pre-migration').api_key_encrypted, migrated, 'nothing sealed earlier may be lost');
  assert.equal(rawRow('post-migration').api_key_encrypted, late, 'a later row is decrypted too');
  assert.equal(brain.getModelProviderWithKey('pre-migration').api_key_encrypted, migrated);
  assert.equal(brain.getModelProviderWithKey('post-migration').api_key_encrypted, late);

  // Nothing left sealed → a second run is a no-op.
  assert.deepEqual(providerKeys.decryptProviderKeysInPlace({ db: brain.getDb() }), { status: 'noop', decrypted: 0 });
});

test('status reports counts and the key path, never a value', () => {
  const key = syntheticKey();
  brain.saveSetupProvider({ type: 'openai', apiKeyEncrypted: key, registerModel: false });
  seedRow({ id: 'status-plain', type: 'openai', key: syntheticKey() });
  seedRow({ id: 'status-empty', type: 'ollama', key: null });
  const status = providerKeys.providerKeyStatus({ db: brain.getDb(), dataDir });
  assert.equal(status.sealed, 1);
  assert.equal(status.plaintext, 1);
  assert.equal(status.empty, 1);
  assert.equal(status.keyPresent, true);
  assert.equal(status.keyPath, keyPath);
  assert.deepEqual(status.preSealBackups, [], 'a fixture that never ran the boot seal has no pre-seal backup');
  assert.equal(JSON.stringify(status).includes(key), false, 'status must never carry a credential');
});

test('status lists the pre-seal provider backups (name/age/mode/bytes) and the CLI prints them', async () => {
  const key = syntheticKey();
  seedRow({ id: 'boot-plain', type: 'openai', key });
  const sealed = await providerKeys.sealPlaintextProviderKeys({ db: brain.getDb() });

  // The plaintext safety-net copies have to be visible to the owner, who
  // may want to delete them before the retention window ages them out.
  const status = providerKeys.providerKeyStatus({ db: brain.getDb(), dataDir });
  assert.equal(status.sealed, 1);
  assert.equal(status.preSealBackups.length, 1, 'the boot seal leaves exactly one pre-seal backup');
  const entry = status.preSealBackups[0];
  assert.deepEqual(Object.keys(entry).sort(), ['age_hours', 'bytes', 'mode', 'name']);
  assert.equal(entry.name, path.basename(sealed.backupPath));
  assert.equal(entry.mode, '600', 'the listing reports the octal mode');
  assert.ok(entry.bytes > 0, 'the listing reports the size');
  assert.ok(entry.age_hours >= 0 && entry.age_hours < 1, `a fresh backup is minutes old (got ${entry.age_hours} h)`);
  assert.equal(JSON.stringify(status.preSealBackups).includes(key), false, 'the listing never carries a credential');

  // The operator tool drives the same listing; it must print the file metadata and no credential.
  brain.closeDb(true); // the tool takes its own offline handle
  const cli = spawnSync(
    process.execPath,
    [require.resolve('../bin/provider-keys.js'), 'status', '--db', dbPath],
    { encoding: 'utf8' },
  );
  assert.equal(cli.status, 0, `provider-keys status failed: ${cli.stderr}`);
  const printed = JSON.parse(cli.stdout);
  assert.equal(printed.sealed, 1);
  assert.equal(printed.plaintext, 0);
  assert.deepEqual(printed.preSealBackups.map((row) => row.name), [path.basename(sealed.backupPath)]);
  assert.equal(printed.preSealBackups[0].mode, '600');
  assert.equal(cli.stdout.includes(key), false, 'the CLI never prints a credential');
});

test('a sealed provider key and the OAuth-proxy caller secret never cross', () => {
  // Routes the OAuth-proxy lane through oauthProxyClientConfig in the same client file
  // where the sealed keys are opened. The two credentials must stay in their own lanes.
  const key = syntheticKey();
  brain.saveSetupProvider({ type: 'anthropic', apiKeyEncrypted: key, registerModel: false });
  assert.ok(rawRow('anthropic-default').api_key_encrypted.startsWith('v1:'));

  const proxySecrets = require('../llm/oauth-proxy-client-secret');
  const proxyDir = path.join(dataDir, 'proxy-data');
  const secretFile = proxySecrets.clientSecretPath({ dataDir: proxyDir });
  fs.mkdirSync(path.dirname(secretFile), { recursive: true, mode: 0o700 });
  const proxySecret = `proxy-test-${crypto.randomBytes(8).toString('hex')}`;
  fs.writeFileSync(secretFile, proxySecret, { mode: 0o600 });
  proxySecrets._resetClientSecretCache();
  try {
    require('../llm/client');
    const clientParts = require('../llm/client/parts/01-functions');
    const row = brain.getModelProviderWithKey('anthropic-default');

    // API-key lane: the opened provider key; never the proxy secret, never ciphertext.
    for (const config of [clientParts._configFromProviderRow(row), clientParts._getProviderConfigFromDb('anthropic', row)]) {
      assert.equal(config.apiKey, key);
      assert.notEqual(config.apiKey, proxySecret);
    }

    // Proxy lane: the per-spawn secret file; never the provider key or its ciphertext.
    const proxyConfig = proxySecrets.oauthProxyClientConfig({ port: 1, dataDir: proxyDir });
    assert.equal(proxyConfig.apiKey, proxySecret);
    assert.equal(proxyConfig.apiKey.includes(key), false);
    assert.equal(proxyConfig.apiKey.startsWith('v1:'), false);
  } finally {
    proxySecrets._resetClientSecretCache();
  }
});
