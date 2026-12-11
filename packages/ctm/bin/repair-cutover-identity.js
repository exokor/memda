#!/usr/bin/env node
'use strict';

// Repair a box whose cutover left
// github-accounts.json stamped with the previous instance id and/or pointing its managed profiles
// at the previous data dir.
//
//   node bin/repair-cutover-identity.js [--apply] [--data-dir <dir>] [--target-id <instanceId>] [--json] [--census]
//
// Default is a DRY RUN. Exit 0 = nothing to do / applied, 2 = would change (dry run), 1 = refused
// (usage error or an unrecognised file shape). Fixes ONLY <data-dir>/github-accounts.json:
//   * ownerMachineId -> the target id (--target-id, else the id in <data-dir>/instance-id.json),
//   * every managed nativeProfiles.<id>.configDir -> <data-dir>/github/profiles/<id>,
//   * revision + 1 when anything changed (the store's own re-stamp rule).
// A timestamped backup is written beside the file first; the write is tmp + rename, mode 0600; a
// second run finds nothing to do. It never writes peers, brain rows, any DB or any other store.
// `--census` is a READ-ONLY report of which checkable stores are stale: names and booleans only,
// never an id, fingerprint or secret value. Pure Node: no network, no packages/installer/** dependency.

const fs = require('node:fs');
const path = require('node:path');
const { readIdentityFile } = require('@memda/shared/host-identity');
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace');
const { chmodPortable, OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs');

const ACCOUNTS_FILE = 'github-accounts.json';
const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_WOULD_CHANGE = 2;

class Refused extends Error {}

function parseArgs(argv) {
  const opts = { apply: false, json: false, census: false, dataDir: '', targetId: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--census') opts.census = true;
    else if (arg === '--data-dir' || arg === '--target-id') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value === '' || value.startsWith('--')) throw new Refused(`${arg} needs a value`);
      i += 1;
      if (arg === '--data-dir') opts.dataDir = value; else opts.targetId = value.trim();
    } else throw new Refused(`unknown argument ${arg}`);
  }
  if (opts.apply && opts.census) throw new Refused('--census is read-only and cannot be combined with --apply');
  return opts;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveDataDir(opts) {
  if (opts.dataDir) return path.resolve(opts.dataDir);
  return path.resolve(require('../lib/data-dir').getDataDir());
}

function resolveTargetId(opts, dataDir) {
  if (opts.targetId) return opts.targetId;
  const identity = readIdentityFile(dataDir);
  if (!identity || !identity.instanceId) throw new Refused('no --target-id and no readable instance-id.json in the data dir');
  return identity.instanceId;
}

// Read a JSON file. Returns {state:'absent'} | {state:'unreadable'} | {state:'ok', value}.
function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable' };
  }
  try {
    return { state: 'ok', value: JSON.parse(raw) };
  } catch (_error) {
    return { state: 'unreadable' }; // REPORT: the caller names the file as unreadable
  }
}

function assertAccountsShape(world) {
  const ok = isPlainObject(world)
    && Number.isInteger(world.version)
    && Number.isInteger(world.revision) && world.revision >= 0
    && typeof world.ownerMachineId === 'string' && world.ownerMachineId !== ''
    && Array.isArray(world.accounts)
    && isPlainObject(world.bindings)
    && (world.nativeProfiles === undefined || isPlainObject(world.nativeProfiles));
  if (!ok) throw new Refused(`${ACCOUNTS_FILE} has an unrecognised shape`);
  for (const [profileId, profile] of Object.entries(world.nativeProfiles || {})) {
    if (!isPlainObject(profile) || typeof profile.configDir !== 'string' || typeof profile.source !== 'string'
      || !/^[A-Za-z0-9_-]+$/.test(profileId)) {
      throw new Refused(`${ACCOUNTS_FILE} has an unrecognised nativeProfiles entry`);
    }
  }
}

function planAccounts(world, dataDir, targetId) {
  assertAccountsShape(world);
  const fixes = [];
  const next = JSON.parse(JSON.stringify(world));
  if (world.ownerMachineId !== targetId) {
    next.ownerMachineId = targetId;
    fixes.push({ kind: 'ownerMachineId' });
  }
  const profileRoot = path.join(dataDir, 'github', 'profiles');
  for (const [profileId, profile] of Object.entries(next.nativeProfiles || {})) {
    if (profile.source !== 'managed') continue; // a non-managed profile is the user's own path: never touched
    const expected = path.join(profileRoot, profileId);
    if (profile.configDir !== expected) {
      profile.configDir = expected;
      fixes.push({ kind: 'managedConfigDir', profile: profileId });
    }
  }
  if (fixes.length) next.revision = world.revision + 1;
  return { fixes, next };
}

function timestamp(now) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function writeAtomically(file, body) {
  writeFileAtomicSync(file, body, { mode: OWNER_FILE_MODE });
}

function repairAccounts({ dataDir, targetId, apply, now = new Date() }) {
  const file = path.join(dataDir, ACCOUNTS_FILE);
  const read = readJson(file);
  if (read.state === 'absent') return { store: ACCOUNTS_FILE, present: false, fixes: [], changed: false, backup: false };
  if (read.state !== 'ok') throw new Refused(`${ACCOUNTS_FILE} is unreadable`);
  const { fixes, next } = planAccounts(read.value, dataDir, targetId);
  const result = { store: ACCOUNTS_FILE, present: true, fixes, changed: false, backup: false };
  if (!fixes.length || !apply) return result;
  const backup = `${file}.bak-${timestamp(now)}`;
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  chmodPortable(backup, OWNER_FILE_MODE);
  writeAtomically(file, `${JSON.stringify(next, null, 2)}\n`);
  return { ...result, changed: true, backup: true };
}

// READ-ONLY: names and booleans only.
function census({ dataDir, targetId }) {
  const stores = [];
  const identity = readIdentityFile(dataDir);
  stores.push({ store: 'instance-id.json', present: !!identity, stale: identity ? identity.instanceId !== targetId : null, priorIds: identity ? identity.priorInstanceIds.length : 0 });

  const accounts = readJson(path.join(dataDir, ACCOUNTS_FILE));
  if (accounts.state === 'ok' && isPlainObject(accounts.value)) {
    const profiles = isPlainObject(accounts.value.nativeProfiles) ? Object.entries(accounts.value.nativeProfiles) : [];
    const root = path.join(dataDir, 'github', 'profiles');
    stores.push({
      store: ACCOUNTS_FILE,
      present: true,
      stale: accounts.value.ownerMachineId !== targetId
        || profiles.some(([id, p]) => isPlainObject(p) && p.source === 'managed' && p.configDir !== path.join(root, id)),
      ownerStale: accounts.value.ownerMachineId !== targetId,
      staleManagedConfigDirs: profiles.filter(([id, p]) => isPlainObject(p) && p.source === 'managed' && p.configDir !== path.join(root, id)).length,
    });
  } else stores.push({ store: ACCOUNTS_FILE, present: accounts.state !== 'absent', readable: false, stale: null });

  const golive = readJson(path.join(dataDir, 'golive-state.json'));
  const pinned = golive.state === 'ok' && isPlainObject(golive.value) && isPlainObject(golive.value.steps)
    && isPlainObject(golive.value.steps.identity_lock) ? golive.value.steps.identity_lock.pinned_instance_id : null;
  stores.push({ store: 'golive-state.json', present: golive.state !== 'absent', pinned: !!pinned, stale: pinned ? pinned !== targetId : false });

  const pool = readJson(path.join(dataDir, 'machine-pool.json'));
  const by = pool.state === 'ok' && isPlainObject(pool.value) && isPlainObject(pool.value.roster) ? pool.value.roster.by : null;
  stores.push({ store: 'machine-pool.json', present: pool.state !== 'absent', rosterBySet: !!by, stale: by ? by !== targetId : false });
  return { stores, anyStale: stores.some((entry) => entry.stale === true) };
}

function render(report, json) {
  if (json) return `${JSON.stringify(report, null, 2)}\n`;
  const lines = [];
  if (report.census) {
    for (const entry of report.census.stores) {
      lines.push(`${entry.store}: ${entry.present ? (entry.stale === true ? 'STALE' : entry.stale === null ? 'unreadable' : 'ok') : 'absent'}`);
    }
  } else {
    const r = report.accounts;
    if (!r.present) lines.push(`${r.store}: absent, nothing to do`);
    else if (!r.fixes.length) lines.push(`${r.store}: already consistent, nothing to do`);
    else {
      for (const fix of r.fixes) lines.push(`${r.store}: ${report.applied ? 'fixed' : 'would fix'} ${fix.kind}${fix.profile ? ' (managed profile)' : ''}`);
      if (report.applied) lines.push(`${r.store}: backup written beside the file`);
      else lines.push('dry run: re-run with --apply to write');
    }
  }
  return `${lines.join('\n')}\n`;
}

function run(argv, { stdout = process.stdout, stderr = process.stderr, now = new Date() } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
    const dataDir = resolveDataDir(opts);
    const targetId = resolveTargetId(opts, dataDir);
    if (opts.census) {
      const report = { census: census({ dataDir, targetId }) };
      stdout.write(render(report, opts.json));
      return report.census.anyStale ? EXIT_WOULD_CHANGE : EXIT_OK;
    }
    const accounts = repairAccounts({ dataDir, targetId, apply: opts.apply, now });
    const report = { applied: opts.apply && accounts.changed, accounts };
    stdout.write(render(report, opts.json));
    return accounts.fixes.length && !opts.apply ? EXIT_WOULD_CHANGE : EXIT_OK;
  } catch (error) {
    if (error instanceof Refused) {
      stderr.write(`refused: ${error.message}\n`);
      return EXIT_REFUSED;
    }
    throw error;
  }
}

if (require.main === module) {
  process.exitCode = run(process.argv.slice(2));
}

module.exports = { run, parseArgs, planAccounts, census };
