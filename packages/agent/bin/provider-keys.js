#!/usr/bin/env node
'use strict';

// Reverse migration / operator tool.
//
//   node bin/provider-keys.js status [--data-dir DIR] [--db PATH]
//       Counts only — sealed / plaintext / empty rows, whether the key file is
//       present, and where it is. Never prints a credential. Also
//       lists the pre-seal provider backups (name, age, mode, bytes — never
//       contents), because those files hold the PLAINTEXT rows until the
//       retention window ages them out.
//
//   node bin/provider-keys.js decrypt-in-place [--data-dir DIR] [--db PATH]
//       Opens every `v1:` row and writes the plaintext back, in ONE transaction, so a
//       downgrade to a build that cannot read `v1:` does not lose credentials. Rows
//       sealed after the migration are included, so nothing written since is lost.
//       RUN THIS BEFORE DOWNGRADING.
//
// The key file is `<data-dir>/keys/provider.key` (0600 in a 0700 dir); the default
// data dir is MEMDA_DATA_DIR, else ~/.memda/data. `--db` points at the brain DB
// directly and wins over --data-dir for the key location (the key lives beside the
// brain DB it belongs to).
//
// Exit codes: 0 ok · 2 usage / unreadable input · 3 the brain DB is not there.

const fs = require('node:fs');
const path = require('node:path');

const { strFlag } = require('../lib/env-flags');
const { defaultBrainDbPath } = require('../lib/brain-owner-env');
const providerKeys = require('../lib/provider-key-at-rest');

function parseArgs(argv) {
  const args = { command: argv[0] || '', dataDir: null, db: null };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') args.dataDir = argv[++i];
    else if (arg === '--db') args.db = argv[++i];
    else if (arg === '--help' || arg === '-h') args.command = args.command || 'help';
    else throw Object.assign(new Error(`unknown argument: ${arg}`), { code: 'usage' });
  }
  return args;
}

function usage() {
  return [
    'usage: node bin/provider-keys.js <status|decrypt-in-place> [--data-dir DIR] [--db PATH]',
    '',
    '  status            counts sealed/plaintext/empty rows, reports the key file and',
    '                    the pre-seal provider backups (name/age/mode/bytes only)',
    '  decrypt-in-place  write every sealed row back as plaintext (before a downgrade)',
  ].join('\n');
}

function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage()}\n`);
    return 2;
  }
  const command = String(args.command || '').trim();
  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (command !== 'status' && command !== 'decrypt-in-place') {
    process.stderr.write(`unknown command: ${command || '(none)'}\n${usage()}\n`);
    return 2;
  }

  const dataDir = args.dataDir || path.dirname(strFlag('MEMDA_DATA_DIR', '') || defaultBrainDbPath());
  const dbPath = args.db ? path.resolve(args.db) : path.join(dataDir, 'memda-brain.db');
  if (!fs.existsSync(dbPath)) {
    process.stderr.write(`brain DB not found: ${dbPath}\n`);
    return 3;
  }

  // A plain better-sqlite3 handle: this tool is a deliberate offline operation and
  // must never take the brain's write lock, open the owner worker, or run migrations.
  // `status` is read-only; `decrypt-in-place` refuses while Memda still owns the brain.
  const liveOwner = command === 'decrypt-in-place' ? liveWriteLockHolder(dbPath) : 0;
  if (liveOwner) {
    process.stderr.write(`provider-keys decrypt-in-place refused: the brain's write-lock holder pid ${liveOwner} is alive; stop Memda first\n`);
    return 4;
  }
  const Database = require('better-sqlite3');
  const db = new Database(dbPath, { fileMustExist: true, readonly: command === 'status' });
  try {
    // The key file lives beside the brain DB this handle opened.
    const keyDir = path.dirname(path.resolve(dbPath));
    const keySource = providerKeys.createFileKeySource({ dataDir: keyDir });
    if (command === 'status') {
      const status = providerKeys.providerKeyStatus({ db, keySource });
      process.stdout.write(`${JSON.stringify({
        db: dbPath,
        keyPath: status.keyPath,
        keyPresent: status.keyPresent,
        keyError: status.keyError || undefined,
        sealed: status.sealed,
        plaintext: status.plaintext,
        empty: status.empty,
        // The pre-seal backups hold the PLAINTEXT rows. Name, age, mode and
        // size only — never contents — so the owner can delete them earlier than the window.
        preSealBackups: status.preSealBackups,
      }, null, 2)}\n`);
      return 0;
    }
    const result = providerKeys.decryptProviderKeysInPlace({ db, keySource });
    process.stdout.write(`decrypt-in-place: ${result.status} (${result.decrypted} row(s) rewritten as plaintext)\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`provider-keys ${command} failed: ${error?.code || ''} ${error?.message || error}\n`);
    return 2;
  } finally {
    try { db.close(); } catch { /* expected: a close failure after the command already returned its own status must not mask it */ }
  }
}

// The pid of the brain's last write-lock holder when that process is still alive, else 0
// (same check as bin/brain-purge-legacy-ctm.js liveReason).
function liveWriteLockHolder(dbPath) {
  let pid = 0;
  try {
    pid = Number(JSON.parse(fs.readFileSync(`${dbPath}.write-lock`, 'utf8'))?.pid) || 0;
  } catch {
    return 0; /* expected: no lock file, or an unparseable stale one, means no live owner */
  }
  if (!pid || pid === process.pid) return 0;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    return error && error.code === 'EPERM' ? pid : 0; // EPERM: alive under another user; ESRCH: gone
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { main, parseArgs, usage, liveWriteLockHolder };
