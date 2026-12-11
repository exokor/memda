// @test-inputs: ../../../lib/migrations/v63-machine-self-outbound-only.js ../../../lib/machine-self.js ../../../lib/api/machine-pool.js ../../../lib/instance-manifest.js ../../../db.js ../../../public/js/app/machines-page.js ../../../public/js/app/machines-reach.js ../../../lib/population-contract.js ../../../lib/population-configuration.js ../../../lib/storage/hub-role-store.js ../../../lib/migrations/hub-role.js ../../../db/ ../../../lib/api/machine-pool/
'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const HUB_T0 = 1_700_000_000_000;



function openDb() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  return db;
}

// The exact pre-v63 shape: the real v56 migration (the one that created machine_self), nothing else.
function v62Db() {
  const db = openDb();
  S.migrateToV56(S.migrationDeps(db));
  return db;
}

// --- route -> cache -> manifest, with db.js's machine_self store doubled --------------

// A double of db.js getMachineSelf/setMachineSelf with the same merge semantics (only the given
// fields change; `undefined` means "not given"). Records every write as the store received it.
function createDbDouble() {
  const row = { displayName: '', favorite: 0, hidden: 0, outboundOnly: 0, updatedAt: 0 };
  const calls = [];
  return {
    calls,
    async getMachineSelf() { return { ...row }; },
    async setMachineSelf(patch = {}) {
      calls.push({ ...patch });
      if (patch.displayName !== undefined) row.displayName = String(patch.displayName || '');
      if (patch.favorite !== undefined) row.favorite = patch.favorite ? 1 : 0;
      if (patch.hidden !== undefined) row.hidden = patch.hidden ? 1 : 0;
      if (patch.outbound_only !== undefined) row.outboundOnly = patch.outbound_only ? 1 : 0;
      row.updatedAt = Number(patch.at) || row.updatedAt;
      return { ...row };
    },
  };
}

// Point the real handler at the double: the body comes from readJsonRequestBody, and the response
// is captured from sendJsonResponse. Returns the capture object, filled when the handler answers.
function configureRoutes(dbDouble, body) {
  const captured = { status: 0, json: null };
  S.machinePoolApi.configure({
    db: dbDouble,
    machineSelf: S.machineSelf,
    readJsonRequestBody: async () => body,
    sendJsonResponse: (_res, status, payload) => { captured.status = status; captured.json = payload; },
  });
  return captured;
}

/**
 * Strip `//` line comments and `/* ... *\/` block comments while leaving string and template literals
 * alone — a `//` inside a URL must not swallow the line it sits on. Whitespace is preserved so a
 * reported line number stays true.
 */
function maskComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') { out += ch + (next === undefined ? '' : next); i += 2; continue; }
      if (ch === quote) quote = null;
      out += ch; i += 1; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  '; i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' '; i += 1;
      }
      if (i < source.length) { out += '  '; i += 2; }
      continue;
    }
    out += ch; i += 1;
  }
  return out;
}

/** Every `*.js` under `dir`, recursively, as repo-relative POSIX paths sorted. */
function listJsFiles(dir, base, found) {
  const root = base || dir;
  const out = found || [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listJsFiles(full, root, out);
    else if (entry.name.endsWith('.js')) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out;
}

// A walked CTM-relative path normalised to the split ENTRY it belongs to (tools/logical-source.js's
// manifest index), or the path unchanged for a file with no split manifest. A split entry's body now
// lives in its emitted parts/init (docs/contributing/split-files.md), so a caller that reports WHICH
// module named an identifier must name the entry, not the part the code moved to.
const CTM_ROOT = path.resolve(__dirname, '..', '..', '..');
let splitEntryByMember = null;
function asRepoEntry(ctmRel) {
  if (!splitEntryByMember) {
    const { loadManifestIndex, repoRoot } = require('../../../../../tools/logical-source.js');
    const toolsRoot = repoRoot();
    splitEntryByMember = new Map();
    for (const [entry, manifest] of loadManifestIndex(toolsRoot)) {
      const entryRel = path.relative(CTM_ROOT, path.resolve(toolsRoot, entry)).split(path.sep).join('/');
      for (const member of manifest.files) {
        splitEntryByMember.set(path.relative(CTM_ROOT, path.resolve(toolsRoot, member)).split(path.sep).join('/'), entryRel);
      }
    }
  }
  return splitEntryByMember.get(ctmRel) || ctmRel;
}

/** A db.js double whose only role entry point is the one closed owner action. */
function hubRoleDbDouble() {
  const db = new Database(':memory:');
  S.OPEN_DBS.push(db);
  const store = S.createHubRoleStore({ getCoreDb: () => db });
  return { db, dbFor: () => db, hubRoleStoreMutate: (op, args) => store.mutate(op, args) };
}

function uuidSeq() {
  let n = 0;
  return () => {
    n += 1;
    return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  };
}

// --- strict assignment validation, responsibility CAS scope, manifest seam, transport ---

function hubRoleWithEffects(effects, selfId = 'box-self') {
  S.hubRole._resetForTests();
  const dbModule = hubRoleDbDouble();
  S.hubRole.configure({
    db: dbModule, selfInstanceId: () => selfId, now: () => HUB_T0, randomUUID: uuidSeq(), effects,
  });
  return dbModule;
}

/** The real store behind a recorder, so a test can see WHICH owner op answered. */
function recordingHubRoleDb() {
  const inner = hubRoleDbDouble();
  const ops = [];
  return {
    ops,
    hubRoleStoreMutate: (op, args) => { ops.push(op); return inner.hubRoleStoreMutate(op, args); },
  };
}
exports.openDb = openDb;
exports.v62Db = v62Db;
exports.createDbDouble = createDbDouble;
exports.configureRoutes = configureRoutes;
exports.maskComments = maskComments;
exports.listJsFiles = listJsFiles;
exports.asRepoEntry = asRepoEntry;
exports.hubRoleDbDouble = hubRoleDbDouble;
exports.uuidSeq = uuidSeq;
exports.hubRoleWithEffects = hubRoleWithEffects;
exports.recordingHubRoleDb = recordingHubRoleDb;
