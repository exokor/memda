'use strict';

// The coordinator's
// replica freshness read.
//
//   GET /api/pool/replicas -> { replicas: [ { box_uuid, box_name, db_name, as_of_ms, age_ms, … } ] }
//
// One row per (box_uuid, db_name) from the ledger the receiver writes (lib/box-replica-read.js
// owns the shape and the missing-db red line). It is a READ-ONLY surface: it never writes a replica,
// never opens one writable, and never changes a journal mode. The ledger's times are integer ms; the
// route returns them raw (`as_of_ms`, `applied_at_ms`, `age_ms`) — the ISO Pacific rendering is the
// MCP tool's (memda_pool_replicas), so a browser and an agent read the same numbers.
//
// The core handle is resolved lazily here (lib/api/prompt-provenance.js's `coreDb()` pattern);
// `dataDir` is the CTM data dir holding `box-replicas/`. A deployment may inject either through
// `configure({ … })` (a test harness), and the module is safe UNCONFIGURED (deps are resolved at
// call time, never at registration).
//
// The auth row (owner-authenticated read, like the other pool-status GETs) lives in
// lib/auth-rules/init/02.js and is added by the lead with the registration; this module only
// registers the route. A brand-new route has no legacy handleApi branch, so
// tests-integration/api-router-parity.test.js has nothing to delete.

const { registerApiRoutes } = require('../api-router');
const boxReplicaRead = require('../box-replica-read');

let configured = null;

/** The core db handle the ledger lives on (lib/api/prompt-provenance.js's resolver). */
function coreDb() {
  const dbModule = require('../../db');
  if (dbModule && typeof dbModule.getDomainDb === 'function') return dbModule.getDomainDb('core');
  return dbModule.getDb();
}

/** The CTM data dir holding `box-replicas/`, or '' before boot (lib/data-dir.js). */
function dataDir() {
  try {
    return require('../data-dir').getDataDir();
  } catch {
    return ''; // expected: an unreadable data dir ⇒ no file stats, never a failed request
  }
}

function defaults() {
  return {
    listReplicas: ({ db, dataDir: dir, nowMs }) => boxReplicaRead.listReplicas({ db, dataDir: dir, nowMs }),
    db: () => coreDb(),
    dataDir,
    now: () => Date.now(),
  };
}

function configure(overrides = {}) { configured = { ...defaults(), ...overrides }; }
function dependencies() { return configured || (configured = defaults()); }

function send(res, status, payload) {
  if (res && typeof res.setHeader === 'function' && res.headersSent !== true) {
    try {
      res.setHeader('Cache-Control', 'no-store');
    } catch {
      /* expected: a non-Node response double has no header bag — the payload is unaffected */
    }
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function handler(req, res) {
  void req;
  const d = dependencies();
  let db = null;
  try { db = typeof d.db === 'function' ? d.db() : d.db; } catch { db = null; /* REPORT: no core handle ⇒ the reader lists nothing */ }
  const dir = typeof d.dataDir === 'function' ? d.dataDir() : d.dataDir;
  const nowMs = typeof d.now === 'function' ? d.now() : Date.now();
  let replicas;
  try { replicas = await d.listReplicas({ db, dataDir: dir, nowMs }); }
  catch { return send(res, 500, { error: 'replica_read_failed' }); }
  return send(res, 200, { replicas: Array.isArray(replicas) ? replicas : [] });
}

function register() {
  registerApiRoutes('pool-replicas', [
    { phase: 'api', method: 'GET', path: '/api/pool/replicas', handler },
  ]);
}

module.exports = { configure, register, handler };
