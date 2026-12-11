'use strict';

// Gate: worker-op domain-routing completeness (keystone A / P3).
//
// A db-owner mutation (a member of db.DB_OWNER_MUTATION_ACTIONS) is dispatched through
// db-owner-client → _runCtmDbWorkerOp('runDbMutation', {action, args}); dal.resolveDomain
// unwraps payload.action and routes it to that action's OP_META-domain worker. If the op has
// NO domain tag it falls to the BASE worker, whose task-manager.db holds only firehose tables
// after a core/telemetry flip. So any owner-mutation that WRITES a core/telemetry table on a
// bare getDb() handle must EITHER carry an OP_META domain tag (route to the domain worker) OR
// perform that write via getDomainDb('<domain>') (correct on any worker). Firehose stays in the
// base file, so firehose-only writes need neither.
//
// This gate scans each owner-mutation's db.js body for literal core/telemetry writes and fails
// if such a write is on a bare getDb() handle with no tag and no getDomainDb reroute — the exact
// post-flip mis-routing keystone A + the P3 reroutes closed.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CTM_ROOT = path.resolve(__dirname, '..');
const { OP_META } = require('@memda/shared/storage/contract');
const { domainForTable, isBaseResidentTable } = require('../lib/db-domains');

// Load DB_OWNER_MUTATION_ACTIONS without opening a live DB (requiring db.js does not connect until
// initDb()). The data dir this file publishes is ITS OWN empty mkdtemp dir -- never an inherited
// CTM_DATA_DIR` kept the
// inherited live path whenever it was set). The env is published in before() and restored in
// after(), and the require is lazy so db.js resolves its data dir under that env.
let dataDir = null;
let prevDataDir;
let db = null;

before(() => {
  prevDataDir = process.env.CTM_DATA_DIR;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-mutation-gate-'));
  process.env.CTM_DATA_DIR = dataDir;
  db = require('../db.js');
});

after(() => {
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = prevDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const dbSource = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(CTM_ROOT, 'db.js')));

function functionBody(source, name) {
  const re = new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\(', 'g');
  const m = re.exec(source);
  if (!m) return null;
  let i = source.indexOf('{', m.index);
  if (i < 0) return null;
  let depth = 0;
  for (let j = i; j < source.length; j += 1) {
    const c = source[j];
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return source.slice(i, j + 1); }
  }
  return null;
}

function literalWrites(body) {
  const tables = new Set();
  const re = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+([A-Za-z_][A-Za-z0-9_]*)/gi;
  let m;
  while ((m = re.exec(body))) tables.add(m[1]);
  return [...tables];
}

function domainOf(table) {
  try { return domainForTable(table); } catch { return 'UNCLASSIFIED'; }
}

test('every db-owner mutation that writes core/telemetry is tag-routed or getDomainDb-rerouted', () => {
  const ownerActions = db.DB_OWNER_MUTATION_ACTIONS || {};
  const ownerNames = Object.keys(ownerActions);
  assert.ok(ownerNames.length > 100, 'DB_OWNER_MUTATION_ACTIONS must be enumerated');

  const usesBareGetDb = (body) => /[^A-Za-z0-9_.]getDb\s*\(\s*\)/.test(body);
  const usesDomainDb = (body, domain) =>
    new RegExp(`getDomainDb\\(\\s*['"]${domain}['"]\\s*\\)`).test(body);

  const violations = [];
  for (const op of ownerNames) {
    const body = functionBody(dbSource, op);
    if (!body) continue; // owner action without a same-named db.js fn (worker-inlined) — out of scope here
    const writes = literalWrites(body);
    if (!writes.length) continue;
    const tag = OP_META[op] && OP_META[op].domain;
    for (const table of writes) {
      // Base-resident tables (e.g. settings) are never extracted — they stay in the base file,
      // so a getDb() write reaches them regardless of flip. Whether such a writer should ALSO
      // carry a domain tag is a separate base-resident-routing question, out of this gate's scope.
      if (isBaseResidentTable(table)) continue;
      const domain = domainOf(table);
      if (domain !== 'core' && domain !== 'telemetry') continue; // firehose stays base; unclassified ignored
      // Safe if the op is tagged (routes to the domain worker) OR the write is routed via
      // getDomainDb('<domain>'). A bare getDb() write with neither is a post-flip mis-route.
      if (tag) continue;
      if (usesDomainDb(body, domain)) continue;
      if (usesBareGetDb(body)) {
        violations.push(`${op}: writes ${table} (${domain}) on bare getDb() with no domain tag and no getDomainDb('${domain}')`);
      }
    }
  }

  assert.deepStrictEqual(
    violations,
    [],
    `owner-mutations mis-routing a core/telemetry write post-flip:\n  ${violations.join('\n  ')}`,
  );
});
