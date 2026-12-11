#!/usr/bin/env node
'use strict';

// Dev-pool rehearsal of the one-time core.db shrink + pool re-baseline. DEV-ONLY CLI in the
// style of bin/pool-sandbox-proof.js: CLI args only, no new
// CTM_*/MEMDA_* env reads, and a JSON receipt written to a printed path.
//
// WHAT IT PROVES. On a real pool of THREE dev CTM instances in production's own shape —
//   A = the primary (assignment coordinatorIds[0]),
//   B = the standby / the ONE full-feed replica (coordinatorIds[1]; the primary feeds only this one),
//   C = an upload-only member (NOT a coordinator; it uploads its own source to A and receives nothing)
// — the one-time shrink keeps the pool syncing:
//
//   (a) the journal flows: B's and C's own sources are uploaded to A, and B's replica cursor reaches
//       A's fanout head; C's upload head equals A's `population_history_sources.last_seq` for C;
//   (b) history exists on all three (folders/prompts/settings/sessions written in THREE versions per
//       key, so SUPERSEDED journal rows exist — asserted before the shrink — plus >= 2 transcript
//       files per instance on disk);
//   (c) each instance's VISIBLE STATE is snapshotted through its own HTTP API before and after;
//   (d) the transcript coverage step runs (manifest on A, check on A/B/C, merge -> keep list);
//   (e) the shrink runs in production order (stop B,C; stop A; shrink A `--role primary`; shrink B,C
//       `--role member --expect-own-hash <A's per-source hash>`; start A, then B, C), every step timed;
//   (f) after re-convergence: no refusal codes, B's replica cursor reaches A's fanout head, the visible
//       state is unchanged per instance, and the journal is smaller (rows + file bytes, per instance);
//   (g) new writes made after the re-baseline reach the other boxes;
//   (h) `--rollback TS` on one member restores its original journal and it boots again.
//
// SAFETY. Never contacts 3456/3457, never touches ~/.memda, never stops/restarts/kills the primary CTM
// or Memda, never runs a mutating launchctl/systemctl verb. Only dev instances started here
// (`tools/dev.sh`) and stopped with `tools/dev.sh --stop <port>`. `--keep` leaves them running.
//
// Usage:
//   node packages/ctm/bin/core-db-shrink-devpool-proof.js [--receipt PATH] [--run-dir DIR]
//        [--ready-ms N] [--converge-ms N] [--keep]
//   node tools/bounded.js --deadline-ms 3600000 -- node packages/ctm/bin/core-db-shrink-devpool-proof.js

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const CTM_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CTM_DIR, '../..');
// Resolve `bin/` through packages/shared/repo-root so the OSS export (which renames this tree's bin directory)
// still finds dev.sh — a literal `path.join(REPO_ROOT, 'bin', …)` is what repo-root-join-lint refuses.
const { binScript } = require('@memda/shared/repo-root');
// The pool file is owner-only. Its mode is the seam's `OWNER_FILE_MODE` (packages/shared/platform), not a raw
// owner-only mode literal: platform-seam-lint pattern 6 counts a bare owner-only mode outside the
// seam, and the seam is where the owner-only file/dir policy lives.
const { OWNER_FILE_MODE } = require('@memda/shared/platform/secure-fs.js');
const DEV_SH = binScript('dev.sh', __dirname, { root: REPO_ROOT });
const SHRINK_CLI = path.join(CTM_DIR, 'bin', 'core-db-shrink.js');
const COVERAGE_CLI = path.join(CTM_DIR, 'bin', 'core-db-shrink-coverage.js');
const PRIMARY_PORTS = Object.freeze([3456, 3457]);
const DEFAULT_SCRATCH = path.join(os.tmpdir(), 'ctm-devpool-shrink-proof');
const POOL_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'; // RFC 4648 lowercase base32 (lib/machine-pool.js)
// A `population_history` reason is a REFUSAL unless it is one of these two benign skips. Fail closed:
// any code this build adds later counts as a refusal until it is named here.
const BENIGN_REASON_RE = /(^|:)(no_recipients|empty_page)(:|$)/;

const opts = { receipt: null, runDir: null, readyMs: 300000, convergeMs: 240000, keep: false };
function parseArgs(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--receipt') { opts.receipt = next; i += 1; }
    else if (arg === '--run-dir') { opts.runDir = next; i += 1; }
    else if (arg === '--ready-ms') { opts.readyMs = Number(next) || opts.readyMs; i += 1; }
    else if (arg === '--converge-ms') { opts.convergeMs = Number(next) || opts.convergeMs; i += 1; }
    else if (arg === '--keep') { opts.keep = true; }
    else if (arg === '--help' || arg === '-h') { process.stdout.write('see the header of this file for usage\n'); process.exit(0); }
  }
}

const startedAt = Date.now();
const receipt = {
  ok: false, startedAt: new Date(startedAt).toISOString(), finishedAt: null,
  runDir: null, receiptPath: null, instances: {}, pool: null, steps: [], timings: {},
  assertions: [], failedAssertions: [], journal: {}, sizes: {}, coverage: null, rollback: null,
  fatal: null, warnings: [],
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();

function note(name, extra) {
  const entry = { name, at: nowIso(), t_ms: Date.now() - startedAt, ...(extra || {}) };
  receipt.steps.push(entry);
  process.stderr.write(`[devpool] ${name}${extra === undefined ? '' : ` ${JSON.stringify(extra)}`}\n`);
  return entry;
}

function assert(id, ok, detail) {
  const row = { id, ok: !!ok, detail: detail === undefined ? null : detail };
  receipt.assertions.push(row);
  if (!row.ok) receipt.failedAssertions.push(id);
  process.stderr.write(`[devpool] assert ${id}: ${row.ok ? 'PASS' : 'FAIL'}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}\n`);
  return row.ok;
}

async function timeStep(key, fn) {
  const t = Date.now();
  try { return await fn(); } finally {
    receipt.timings[key] = (receipt.timings[key] || 0) + (Date.now() - t);
    note(`timing/${key}`, { ms: receipt.timings[key] });
  }
}

/* ------------------------------------------------ loopback HTTP --------------------------------- */

function request(url, { method = 'GET', body, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let payload = null;
    const headers = {};
    if (body !== undefined && body !== null) {
      payload = Buffer.from(JSON.stringify(body));
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    const req = http.request(url, { method, headers, agent: false, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; /* expected: a non-JSON body is read as text */ }
        finish({ status: res.statusCode, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => finish({ status: 0, text: String((error && error.message) || error), json: null, error: true }));
    req.end(payload === null ? undefined : payload);
  });
}

const api = (inst, method, pathname, body, timeoutMs) =>
  request(`http://127.0.0.1:${inst.port}${pathname}`, { method, body, timeoutMs });

/* ------------------------------------------------ ports ----------------------------------------- */

function isPrimaryPort(port) { return PRIMARY_PORTS.includes(Number(port)); }

function assertNotPrimary(ports, where) {
  for (const port of ports) {
    if (isPrimaryPort(port)) throw Object.assign(new Error(`refused primary port ${port} (${where})`), { code: 'primary_port_refused' });
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

// A dev instance owns FOUR listeners (CTM, Memda, OAuth proxy, native mTLS) at base..base+3.
async function pickBaseBlock(startFrom) {
  for (let base = startFrom; base < startFrom + 1200; base += 4) {
    const ports = [base, base + 1, base + 2, base + 3];
    if (ports.some(isPrimaryPort)) continue;
    let free = true;
    for (const port of ports) { if (!(await portFree(port))) { free = false; break; } }
    if (free) return base;
  }
  throw new Error(`no free four-port block found near ${startFrom}`);
}

/* ------------------------------------------------ dev instances --------------------------------- */

function devEnv(inst, extra) {
  return {
    ...process.env,
    ...(extra || {}),
    DEV_CTM_PORT: String(inst.port),
    MEMDA_DEV_DIR: inst.dir,
    CTM_DEV_KEEP_DATA: '1',
    CTM_DEV_POOL_SANDBOX: '1',
    CTM_CANONICAL_PUBLIC_ORIGIN: `http://127.0.0.1:${inst.port}`,
    CTM_LAN_DIRECT: '0',
    MEMDA_GWS_CONFIG_DIR: path.join(inst.dir, 'gws'),
    CTM_SYNC_PEER_TOKEN: '',
    CTM_SYNC_PEER_TOKENS: '',
    // Pin the identity: the population-ambient gate requires /^dev-\d+$/ on this box's own id AND on
    // every coordinator id (lib/population-ambient.js).
    CTM_INSTANCE_ID: `dev-${inst.port}`,
    // Speed the hosted sync worker's tick, which drives both the history driver and the interest round.
    CTM_SYNC_POLL_INTERVAL_MS: '2000',
  };
}

function spawnDev(inst, mode) {
  const fd = fs.openSync(inst.logPath, 'a');
  const child = spawn(DEV_SH, [mode, '--keep-data', '--population'], {
    cwd: REPO_ROOT, env: devEnv(inst), detached: true, stdio: ['ignore', fd, fd],
  });
  child.on('error', () => { /* reported through readiness / the log tail */ });
  inst.child = child;
  inst.pid = child.pid;
  return child;
}

function bootInstance(label, basePort, runDir) {
  const dir = path.join(runDir, label);
  fs.mkdirSync(dir, { recursive: true });
  const inst = { label, port: basePort, memdaPort: basePort + 1, dir, logPath: path.join(dir, 'dev.log'), child: null, pid: 0, instanceId: '', sessionIds: [] };
  spawnDev(inst, '--fresh');
  return inst;
}

function logTail(inst, lines = 60) {
  try { return fs.readFileSync(inst.logPath, 'utf8').split('\n').slice(-lines).join('\n'); } catch { return ''; }
}

async function waitReady(inst) {
  const deadline = Date.now() + opts.readyMs;
  while (Date.now() < deadline) {
    if (inst.child && inst.child.exitCode !== null) {
      return { ok: false, code: 'dev_instance_exited', detail: `exit=${inst.child.exitCode}` };
    }
    const res = await api(inst, 'GET', '/api/instance/manifest', null, 5000);
    if (res.status === 200 && res.json) {
      const id = res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId);
      if (id) { inst.instanceId = String(id); return { ok: true, instanceId: inst.instanceId }; }
    }
    await sleep(1500);
  }
  return { ok: false, code: 'ready_timeout' };
}

function stopInstance(inst) {
  if (!inst) return { label: '(none)', status: null };
  const res = spawnSync(DEV_SH, ['--stop', String(inst.port)], { cwd: REPO_ROOT, env: devEnv(inst), encoding: 'utf8', timeout: 120000 });
  // Belt and braces: signal only THIS launcher's own process group, never a shared one.
  if (inst.pid) { try { process.kill(-inst.pid, 'SIGTERM'); } catch { /* expected: the group already exited */ } }
  return { label: inst.label, port: inst.port, status: res.status, out: String(res.stdout || '').trim().slice(-240) };
}

/* ------------------------------------------------ SQLite helpers -------------------------------- */

function sqlite(file, { readonly = false } = {}) {
  const Database = require('better-sqlite3');
  const db = new Database(file, readonly ? { readonly: true, fileMustExist: true } : {});
  if (!readonly) db.pragma('busy_timeout = 8000');
  return db;
}

function tableExists(db, name) {
  try { return !!db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name); } catch { return false; }
}

function dbFiles(dir) {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.db')).map((f) => path.join(dir, f)); } catch { return []; }
}

/** The dev data dir holds several domain files; find the one that carries `table`. */
function findDbWith(dir, table) {
  for (const file of dbFiles(dir)) {
    let db;
    try { db = sqlite(file, { readonly: true }); if (tableExists(db, table)) return file; } catch { /* expected: a domain file that does not carry the table is skipped */ } finally { if (db) db.close(); }
  }
  return null;
}

function columnsOf(db, table) {
  try { return db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map((c) => c.name); } catch { return []; }
}

function insertRow(db, table, values) {
  const cols = columnsOf(db, table);
  if (!cols.length) return false;
  const keys = Object.keys(values).filter((k) => cols.includes(k));
  if (!keys.length) return false;
  try {
    db.prepare(`INSERT INTO ${JSON.stringify(table)} (${keys.map((k) => JSON.stringify(k)).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .run(...keys.map((k) => values[k]));
    return true;
  } catch { return false; }
}

function updateRow(db, table, whereKey, whereVal, values) {
  const cols = columnsOf(db, table);
  const keys = Object.keys(values).filter((k) => cols.includes(k));
  if (!keys.length) return false;
  try {
    db.prepare(`UPDATE ${JSON.stringify(table)} SET ${keys.map((k) => `${JSON.stringify(k)} = ?`).join(', ')} WHERE ${JSON.stringify(whereKey)} = ?`)
      .run(...keys.map((k) => values[k]), whereVal);
    return true;
  } catch { return false; }
}

function countRows(db, table, where = '', params = []) {
  try { return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(table)} ${where}`).get(...params).n) || 0; } catch { return -1; }
}

/* ------------------------------------------------ visible state --------------------------------- */

function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; }
}

function transcriptFilesOnDisk(dir) {
  const out = {};
  try {
    for (const name of fs.readdirSync(path.join(dir, 'sessions')).sort()) {
      if (name.endsWith('.jsonl')) out[name] = sha256File(path.join(dir, 'sessions', name));
    }
  } catch { /* expected: no sessions dir yet */ }
  return out;
}

/**
 * A stable projection of a list endpoint's payload: sorted `[id, label]` pairs. The dev API returns
 * either a BARE array (`GET /api/prompts`, `GET /api/folders` — api-prompts.js `listReadResponse`)
 * or a wrapper (`{items}`/`{rows}`/`{sessions}`), so accept both. Volatile columns (`updated_at`)
 * are deliberately dropped: the shrink must not be judged on a timestamp.
 */
function pickItems(json, shape) {
  if (!json || typeof json !== 'object') return null;
  if (shape === 'settings') {
    const bag = json.settings && typeof json.settings === 'object' ? json.settings : json;
    return Object.entries(bag).filter(([k, v]) => typeof v !== 'object' || v === null)
      .map(([k, v]) => [k, v]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }
  const list = Array.isArray(json) ? json : (json.sessions || json.prompts || json.folders || json.items || json.rows || json.data);
  if (!Array.isArray(list)) return null;
  const key = shape === 'prompts' ? 'title' : shape === 'folders' ? 'name' : 'label';
  return list.map((row) => [row.id !== undefined ? row.id : (row.ctm_session_id || row.sessionId), row[key] === undefined ? null : row[key]])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
}

async function readVisibleState(inst) {
  const out = { files: transcriptFilesOnDisk(inst.dir), transcriptFilesTable: -1, http: {} };
  const candidates = {
    sessions: ['/api/sessions', '/api/sessions/'],
    prompts: ['/api/prompts'],
    folders: ['/api/folders'],
    settings: ['/api/settings'],
  };
  for (const [shape, paths] of Object.entries(candidates)) {
    out.http[shape] = { endpoint: null, status: null, items: null };
    for (const p of paths) {
      const res = await api(inst, 'GET', p, null, 15000);
      if (res.status === 200 && res.json) {
        const items = pickItems(res.json, shape);
        if (items) { out.http[shape] = { endpoint: p, status: 200, items, count: items.length }; break; }
        out.http[shape] = { endpoint: p, status: 200, items: null, note: 'unrecognised payload shape' };
      } else {
        out.http[shape] = { endpoint: p, status: res.status, items: null, note: res.text.slice(0, 160) };
      }
    }
  }
  const baseDb = findDbWith(inst.dir, 'transcript_files');
  if (baseDb) {
    const db = sqlite(baseDb, { readonly: true });
    try { out.transcriptFilesTable = countRows(db, 'transcript_files'); } finally { db.close(); }
  }
  return out;
}

/** Per-instance BEFORE vs AFTER comparison (the shrink must not change what a box can see). */
function compareState(before, after) {
  const diffs = [];
  const weak = [];
  const j = (v) => JSON.stringify(v);
  if (j(before.files) !== j(after.files)) {
    const b = Object.keys(before.files); const a = Object.keys(after.files);
    const changed = [...new Set([...b, ...a])].filter((k) => before.files[k] !== after.files[k]);
    diffs.push({ field: 'transcriptFilesOnDisk', beforeCount: b.length, afterCount: a.length, changed });
  }
  for (const shape of ['sessions', 'prompts', 'folders', 'settings']) {
    const b = before.http[shape]; const a = after.http[shape];
    if (!b || !a) { diffs.push({ field: shape, note: 'missing on one side' }); continue; }
    // A non-200 endpoint (e.g. `/api/sessions` is 404 on a dev instance) has no list to compare: the
    // shrink is proved equal by the STATUS being identical, not by inventing a diff for "no items".
    if (b.status !== 200 || a.status !== 200) {
      if (b.status !== a.status) diffs.push({ field: shape, note: 'status changed', before: b.status, after: a.status });
      continue;
    }
    // Both 200 but the payload shape is unrecognised on BOTH sides: report it as an uncomparable
    // (weak) surface rather than a false failure — the check is only a diff when one side resolves.
    if (!b.items && !a.items) { weak.push({ field: shape, note: 'payload shape unrecognised on both sides', status: b.status }); continue; }
    if (!b.items || !a.items) {
      diffs.push({ field: shape, note: 'resolvable on one side only', before: { status: b.status, count: b.items ? b.items.length : null }, after: { status: a.status, count: a.items ? a.items.length : null } });
      continue;
    }
    if (j(b.items) !== j(a.items)) {
      diffs.push({ field: shape, beforeCount: b.items.length, afterCount: a.items.length });
    }
  }
  return { ok: diffs.length === 0, diffs, weak };
}

/* ------------------------------------------------ journal introspection ------------------------ */

function readJournal(inst, poolId) {
  const dbFile = findDbWith(inst.dir, 'population_history_entries');
  const out = {
    dbFile: dbFile ? path.basename(dbFile) : null, found: !!dbFile, entries: {}, totalEntries: 0,
    sources: [], fanoutHead: 0, replicas: [], bytes: dbFile ? fs.statSync(dbFile).size : 0,
    supersededKeys: 0, transcriptEntries: 0,
  };
  if (!dbFile) return out;
  const db = sqlite(dbFile, { readonly: true });
  try {
    for (const row of db.prepare('SELECT source_instance_id AS s, COUNT(*) AS n FROM population_history_entries WHERE pool_id = ? GROUP BY source_instance_id').all(poolId)) {
      out.entries[row.s] = Number(row.n);
    }
    out.totalEntries = Object.values(out.entries).reduce((a, b) => a + b, 0);
    out.sources = db.prepare('SELECT source_instance_id AS s, last_seq AS lastSeq, seed_done AS seedDone FROM population_history_sources WHERE pool_id = ? ORDER BY source_instance_id').all(poolId)
      .map((r) => ({ source: String(r.s), lastSeq: Number(r.lastSeq), seedDone: Number(r.seedDone) ? true : false }));
    try { out.fanoutHead = Number(db.prepare('SELECT COALESCE(MAX(fanout_seq),0) AS m FROM population_history_fanout WHERE pool_id = ?').get(poolId).m) || 0; } catch { out.fanoutHead = 0; }
    try { out.replicas = db.prepare('SELECT primary_instance_id AS p, last_seq AS l FROM population_history_replicas WHERE pool_id = ?').all(poolId).map((r) => ({ primary: String(r.p), lastSeq: Number(r.l) })); } catch { out.replicas = []; }
    // The entity id has NO column: it lives inside `entry_json` as `entityId` (lib/storage/
    // population-history-store.js `canonicalEntry`). A key with more than one row is SUPERSEDED.
    out.supersededKeys = Number(db.prepare(`
      SELECT COUNT(*) AS n FROM (
        SELECT source_instance_id, entity_type, json_extract(entry_json, '$.entityId') AS entity_id, COUNT(*) AS c
        FROM population_history_entries WHERE pool_id = ?
        GROUP BY source_instance_id, entity_type, json_extract(entry_json, '$.entityId') HAVING c > 1
      )`).get(poolId).n) || 0;
    out.transcriptEntries = countRows(db, 'population_history_entries', "WHERE pool_id = ? AND entity_type = 'transcript_file'", [poolId]);
  } finally { db.close(); }
  out.totalEntries = Object.values(out.entries).reduce((a, b) => a + b, 0);
  return out;
}

/* ------------------------------------------------ history generation --------------------------- */

function mkPoolId() {
  const bytes = crypto.randomBytes(12);
  let out = '';
  for (let i = 0; i < 12; i += 1) out += POOL_ID_ALPHABET[bytes[i] % POOL_ID_ALPHABET.length];
  return out;
}

function writePoolFile(dir, poolToken, members) {
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), JSON.stringify({
    version: 1, token: poolToken, previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' }, members,
  }, null, 2), { mode: OWNER_FILE_MODE });
}

/**
 * Write `version` of the synced entities this box OWNS. Every entity id is stable per (instance,
 * index) and the payload carries the version, so re-writing it yields a NEW journal operationId and
 * the previous row becomes SUPERSEDED — which is exactly what the shrink has to compact.
 */
function seedHistoryRows(inst, version) {
  const coreFile = findDbWith(inst.dir, 'startup_tasks') || path.join(inst.dir, 'core.db');
  const baseFile = findDbWith(inst.dir, 'settings') || path.join(inst.dir, 'task-manager.db');
  const core = sqlite(coreFile);
  const base = baseFile === coreFile ? core : sqlite(baseFile);
  const tag = `v${version}`;
  const suffix = String(inst.port);
  const out = { coreDb: path.basename(coreFile), baseDb: path.basename(baseFile), folders: 0, prompts: 0, settings: 0, sessions: 0, transcripts: 0, failures: [] };
  try {
    for (let i = 1; i <= 3; i += 1) {
      const id = Number(`${inst.port}${i}`);
      const row = { id, name: `folder-${suffix}-${i}-${tag}`, created_at: new Date().toISOString() };
      if (!insertRow(core, 'folders', row) && !updateRow(core, 'folders', 'id', id, row)) out.failures.push(`folders/${id}`);
      else out.folders += 1;
    }
    for (let i = 1; i <= 5; i += 1) {
      const id = Number(`${inst.port}9${i}`);
      const row = { id, title: `prompt-${suffix}-${i}-${tag}`, content: `body ${tag} #${i}`, tags: '[]', created_at: new Date().toISOString() };
      if (!insertRow(core, 'prompts', row) && !updateRow(core, 'prompts', 'id', id, row)) out.failures.push(`prompts/${id}`);
      else out.prompts += 1;
    }
    for (let i = 1; i <= 4; i += 1) {
      const key = `devpool.setting.${suffix}.${i}`;
      const row = { key, value: JSON.stringify({ v: version, i }) };
      if (!insertRow(base, 'settings', row) && !updateRow(base, 'settings', 'key', key, row)) out.failures.push(`settings/${key}`);
      else out.settings += 1;
    }
    // Two EXITED + one PARKED, so the seed's `files` phase enqueues raw-file work for this box.
    const states = ['exited', 'exited', 'parked'];
    inst.sessionIds = [];
    for (let i = 0; i < states.length; i += 1) {
      const sid = `${suffix}-sess-${i}`;
      inst.sessionIds.push(sid);
      const row = { ctm_session_id: sid, status: states[i], label: `sess-${sid}-${tag}`, cwd: inst.dir, type: 'pty', args: '[]', created_at: new Date().toISOString() };
      if (!insertRow(core, 'startup_tasks', row) && !updateRow(core, 'startup_tasks', 'ctm_session_id', sid, row)) out.failures.push(`startup_tasks/${sid}`);
      else out.sessions += 1;
    }
    // Transcript FILES on disk (>= 2 per instance, >= 1 MiB and GROWING per version) plus a
    // transcript_files row in the firehose (base) file, so the seed's file phase can locate them.
    const sessDir = path.join(inst.dir, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    for (const sid of inst.sessionIds.slice(0, 2)) {
      const file = path.join(sessDir, `${sid}.jsonl`);
      const size = writeTranscriptFile(file, version);
      const row = {
        jsonl_path: file, agent_session_id: sid, ctm_session_id: sid, provider: 'claude', dev: '1',
        ino: String(fs.statSync(file).ino), size, mtime_ms: Math.floor(fs.statSync(file).mtimeMs),
        offset: 0, partial_line: '', parser_version: 3, ingest_chunk_size: 65536, cursor_guard: '', status: 'ok', last_error: '',
      };
      if (!insertRow(base, 'transcript_files', row) && !updateRow(base, 'transcript_files', 'jsonl_path', file, row)) out.failures.push(`transcript_files/${sid}`);
      else out.transcripts += 1;
    }
  } finally {
    try { if (base !== core) base.close(); } catch { /* expected: closing an already-closed or aliased handle is not an error */ }
    try { core.close(); } catch { /* expected: closing an already-closed handle is not an error */ }
  }
  return out;
}

/** A >= 1 MiB, append-only provider-style jsonl transcript, growing with `version`. */
function writeTranscriptFile(file, version) {
  const lines = [];
  const chunks = 16 + version * 4;
  const pad = 'x'.repeat(60 * 1024);
  for (let i = 0; i < chunks; i += 1) {
    lines.push(JSON.stringify({ type: 'assistant', index: i, v: version, uuid: `${version}-${i}`, text: pad }));
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return fs.statSync(file).size;
}

/** Reset this box's OWN source cursor so the next seed tick re-reads the (now changed) rows. */
function resetSeedState(inst, poolId) {
  const coreFile = findDbWith(inst.dir, 'population_history_sources');
  if (!coreFile) return false;
  const db = sqlite(coreFile);
  try {
    return db.prepare("UPDATE population_history_sources SET seed_phase = 'folders', seed_cursor = '', seed_done = 0 WHERE pool_id = ? AND source_instance_id = ?")
      .run(poolId, inst.instanceId).changes > 0;
  } catch { return false; } finally { db.close(); }
}

/* ------------------------------------------------ convergence helpers --------------------------- */

async function instanceStatus(inst) {
  const res = await api(inst, 'GET', '/api/population/status', null, 15000);
  if (res.status !== 200 || !res.json) return { runtime: null, history: null, status: res.status };
  return { runtime: res.json.runtime || null, history: res.json.history || null, status: 200 };
}

async function waitFor(fn, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); } catch (error) { last = { ok: false, error: String(error.message) }; }
    if (last && last.ok) return { ok: true, detail: last.detail === undefined ? null : last.detail };
    await sleep(2000);
  }
  return { ok: false, detail: last };
}

function refusalCodes(history) {
  const reasons = (history && history.counts && Array.isArray(history.counts.reasons)) ? history.counts.reasons : [];
  return reasons.map((r) => String((r && r.code) || '')).filter((code) => code && !BENIGN_REASON_RE.test(code));
}

/* ------------------------------------------------ shrink / coverage ----------------------------- */

function runShrinkCli(inst, extraArgs) {
  const dbFile = findDbWith(inst.dir, 'population_history_entries') || path.join(inst.dir, 'core.db');
  const res = spawnSync(process.execPath, [SHRINK_CLI, '--db', dbFile, ...extraArgs], { cwd: CTM_DIR, encoding: 'utf8', timeout: 600000 });
  let report = null;
  try { report = JSON.parse(res.stdout); } catch { report = null; }
  return {
    ok: res.status === 0 && !!report && report.ok === true,
    code: res.status, report,
    error: (report && report.error) || (res.stderr || '').trim().slice(-500) || null,
  };
}

function runCoverage(A, B, C, runDir, instances) {
  const out = { ran: false, note: '', manifest: null, checks: {}, merge: null, keepPath: null, keepCount: 0, keepLines: [] };
  if (!fs.existsSync(COVERAGE_CLI)) {
    out.note = 'bin/core-db-shrink-coverage.js is absent: --transcripts drop with an EMPTY keep list';
    return out;
  }
  const run = (args) => spawnSync(process.execPath, [COVERAGE_CLI, ...args], { cwd: CTM_DIR, encoding: 'utf8', timeout: 180000 });
  const strip = (t) => String(t || '').trim().slice(-300);
  out.ran = true;
  const manifestPath = path.join(runDir, 'coverage-manifest.json');
  const aDb = findDbWith(A.dir, 'population_history_entries');
  const man = run(['manifest', '--db', aDb, '--out', manifestPath]);
  out.manifest = { status: man.status, stdout: strip(man.stdout), stderr: strip(man.stderr) };
  const results = [];
  for (const inst of instances) {
    const r = path.join(runDir, `coverage-check-${inst.label}.json`);
    // `check` REQUIRES --db (bin/core-db-shrink-coverage.js:347 defaults it to `<data-dir>/core.db`,
    // and a missing --data-dir resolves to a cwd-relative `core.db` → "unable to open database file").
    // The firehose `transcript_files` table lives in the BASE file, so name it too (line 376).
    const checkArgs = ['check', '--manifest', manifestPath, '--instance-id', inst.instanceId, '--db', findDbWith(inst.dir, 'population_history_entries') || path.join(inst.dir, 'core.db'), '--out', r];
    const baseDb = findDbWith(inst.dir, 'transcript_files');
    if (baseDb) checkArgs.push('--transcripts-db', baseDb);
    const res = run(checkArgs);
    out.checks[inst.label] = { status: res.status, stdout: strip(res.stdout), stderr: strip(res.stderr) };
    results.push(r);
  }
  const keepPath = path.join(runDir, 'KEEP.txt');
  const merged = run(['merge', '--results', ...results, '--out', keepPath]);
  out.merge = { status: merged.status, stdout: strip(merged.stdout), stderr: strip(merged.stderr) };
  out.keepPath = keepPath;
  try {
    out.keepLines = fs.readFileSync(keepPath, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    out.keepCount = out.keepLines.length;
  } catch { out.keepCount = 0; }
  return out;
}

/* ------------------------------------------------ phases --------------------------------------- */
//
// `main` is the conductor: setup, then one call per phase in production order. Each phase owns its
// own steps and asserts, so the file-size budget is spent on the phases that carry the proof rather
// than on one long body. Behaviour is unchanged — the phases are the same statements, in the same
// order, with the cross-phase state (`ts`, `before`, `journalBefore`, the instance list) carried on
// `ctx`.

async function phasePickPorts() {
  // Self-test the primary-port refusal BEFORE anything is spawned.
  for (const port of PRIMARY_PORTS) {
    let refused = false;
    try { assertNotPrimary([port], 'self-test'); } catch { refused = true; }
    if (!refused) throw new Error(`primary-port self-test failed for ${port}`);
  }
  note('primary-port refusal self-test passed', { ports: PRIMARY_PORTS });

  const baseA = await pickBaseBlock(4612);
  const baseB = await pickBaseBlock(baseA + 4);
  const baseC = await pickBaseBlock(baseB + 4);
  assertNotPrimary([baseA, baseA + 1, baseA + 2, baseA + 3, baseB, baseB + 1, baseB + 2, baseB + 3, baseC, baseC + 1, baseC + 2, baseC + 3], 'dev port blocks');
  note('ports', { baseA, baseB, baseC });
  return { baseA, baseB, baseC };
}

async function phaseBootPool(ctx) {
  const { runDir, poolToken, members, bases } = ctx;
  // The pool file is written BEFORE boot; dev.sh --fresh removes only *.db files, not this.
  const labels = ['a', 'b', 'c'];
  for (let i = 0; i < 3; i += 1) fs.mkdirSync(path.join(runDir, labels[i]), { recursive: true });
  for (let i = 0; i < 3; i += 1) writePoolFile(path.join(runDir, labels[i]), poolToken, members);

  const A = bootInstance('a', bases.baseA, runDir);
  const B = bootInstance('b', bases.baseB, runDir);
  const C = bootInstance('c', bases.baseC, runDir);
  ctx.A = A; ctx.B = B; ctx.C = C;
  ctx.instances.push(A, B, C);
  note('spawned', { a: A.pid, b: B.pid, c: C.pid });

  for (const inst of [A, B, C]) {
    const ready = await timeStep(`boot:${inst.label}`, () => waitReady(inst));
    if (!ready.ok) throw Object.assign(new Error(`instance ${inst.label} not ready`), { fatal: { step: `boot:${inst.label}`, ...ready, tail: logTail(inst) } });
    receipt.instances[inst.label] = { port: inst.port, dir: inst.dir, instanceId: inst.instanceId, pid: inst.pid };
    note(`${inst.label} ready`, { instanceId: inst.instanceId });
    assert(`id:${inst.label}`, inst.instanceId === `dev-${inst.port}`, { instanceId: inst.instanceId, expected: `dev-${inst.port}` });
  }
}

async function phasePopulation(A, B, C, poolId) {
  // Register each peer's machine row on every box (the runtime + driver both read the registry).
  for (const inst of [A, B, C]) {
    for (const peer of [A, B, C]) {
      if (peer === inst) continue;
      const res = await api(inst, 'POST', '/api/machines', { url: `http://127.0.0.1:${peer.port}` });
      if (res.status !== 200) note(`pin ${peer.label} on ${inst.label} FAILED`, { status: res.status, body: res.text.slice(0, 200) });
    }
  }

  // The population: assignment on ALL THREE; the hub role (coordinator) on the two coordinators,
  // A and B — production's own order is primary, then standby.
  const assignment = { poolId, authorityId: A.instanceId, revision: 1, coordinatorIds: [A.instanceId, B.instanceId] };
  for (const inst of [A, B, C]) {
    const asg = await api(inst, 'PUT', '/api/population-assignment', { expectedRevision: 0, assignment });
    assert(`assignment:${inst.label}`, asg.status === 200, { status: asg.status, body: asg.text.slice(0, 300) });
  }
  for (const inst of [A, B]) {
    // A preflight is single-use and short-lived (lib/hub-role.js:628 `preflight_stale` "expired,
    // consumed or pre-restart"), and it is also invalidated when the machine effects or the
    // population assignment move (lib/hub-role.js:635). A standby that races the assignment
    // convergence therefore returns 409 once in a while; the commit is idempotent per requestId,
    // so a bounded re-preflight is the correct caller behaviour, not a proof failure.
    const attempts = [];
    let cm = { status: 0 };
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const pf = await api(inst, 'POST', '/api/hub-role/preflight', {
        enabled: true, historyMode: 'existing', coordinatorIds: [A.instanceId, B.instanceId], expectedRevision: 0,
      });
      const preflightId = pf.json && (pf.json.preflightId || (pf.json.preflight && pf.json.preflight.preflightId));
      if (!preflightId) { attempts.push({ attempt, preflightStatus: pf.status }); continue; }
      cm = await api(inst, 'PUT', '/api/hub-role', { requestId: `devpool-${inst.label}-${attempt}`, preflightId, expectedRevision: 0 });
      attempts.push({ attempt, status: cm.status, code: cm.json && cm.json.code });
      if (cm.status === 202 || cm.status === 200) break;
      await sleep(3000);
    }
    note(`hub-role ${inst.label}`, { status: cm.status, attempts });
    assert(`hub-role:${inst.label}`, cm.status === 202 || cm.status === 200, { status: cm.status, body: cm.text.slice(0, 300), attempts });
  }
}

async function phaseSeedAndFlow(A, B, C, poolId) {
  const admitted = await timeStep('admit', () => waitFor(async () => {
    const sa = await instanceStatus(A);
    const r = sa.runtime || {};
    const ok = r.coordinator === true && Array.isArray(r.admittedPeerIds) && r.admittedPeerIds.includes(B.instanceId) && r.admittedPeerIds.includes(C.instanceId);
    return { ok, detail: { coordinator: r.coordinator, admitted: r.admittedPeerIds } };
  }, opts.convergeMs));
  assert('admit:A-coordinator-admits-B-and-C', admitted.ok, admitted.detail);

  // (b) history on all three, three versions per key.
  const seedLog = [];
  for (let version = 1; version <= 3; version += 1) {
    for (const inst of [A, B, C]) {
      seedLog.push({ version, label: inst.label, ...seedHistoryRows(inst, version) });
      resetSeedState(inst, poolId);
    }
    await sleep(version === 1 ? 15000 : 12000);
  }
  receipt.seed = seedLog;
  note('history written', { passes: 3 });

  // (a) the journal flows: B and C upload their own sources to A, and A feeds B.
  const flow = await timeStep('flow', () => waitFor(async () => {
    const ja = readJournal(A, poolId);
    const forB = (ja.sources.find((s) => s.source === B.instanceId) || {}).lastSeq || 0;
    const forC = (ja.sources.find((s) => s.source === C.instanceId) || {}).lastSeq || 0;
    const sb = await instanceStatus(B);
    const sc = await instanceStatus(C);
    const bOwn = Number((sb.history && sb.history.ownThrough) || 0);
    const cOwn = Number((sc.history && sc.history.ownThrough) || 0);
    const bReplica = Number((sb.history && sb.history.replicaThrough) || 0);
    const ok = forB > 0 && forC > 0 && forB === bOwn && forC === cOwn && bReplica >= ja.fanoutHead && ja.fanoutHead > 0;
    return { ok, detail: { A_forB: forB, B_own: bOwn, A_forC: forC, C_own: cOwn, A_fanoutHead: ja.fanoutHead, B_replica: bReplica } };
  }, opts.convergeMs));
  note('flow converged', flow);
  const jFlow = readJournal(A, poolId);
  assert('flow:B-source-fully-uploaded-to-A', ((jFlow.sources.find((s) => s.source === B.instanceId) || {}).lastSeq || 0) > 0, jFlow.sources);
  assert('flow:C-source-fully-uploaded-to-A', ((jFlow.sources.find((s) => s.source === C.instanceId) || {}).lastSeq || 0) > 0, jFlow.sources);
  assert('flow:B-replica-reaches-A-fanout-head', flow.ok, flow.detail);

  const superseded = { A: readJournal(A, poolId), B: readJournal(B, poolId), C: readJournal(C, poolId) };
  receipt.superseded = {
    A: { supersededKeys: superseded.A.supersededKeys, totalEntries: superseded.A.totalEntries, transcriptEntries: superseded.A.transcriptEntries },
    B: { supersededKeys: superseded.B.supersededKeys, totalEntries: superseded.B.totalEntries, transcriptEntries: superseded.B.transcriptEntries },
    C: { supersededKeys: superseded.C.supersededKeys, totalEntries: superseded.C.totalEntries, transcriptEntries: superseded.C.transcriptEntries },
  };
  note('superseded rows', receipt.superseded);
  assert('journal:has-superseded-rows',
    ['A', 'B', 'C'].every((l) => superseded[l].supersededKeys > 0),
    receipt.superseded);
  if (superseded.A.transcriptEntries === 0) receipt.warnings.push('no transcript_file journal entries were produced by the seed file phase');
}

async function phaseSnapshotAndCoverage(A, B, C, runDir, poolId, ctx) {
  // (c) pre-shrink visible state.
  const before = {};
  for (const inst of [A, B, C]) before[inst.label] = await readVisibleState(inst);
  ctx.before = before;
  receipt.visibleBefore = before;
  for (const inst of [A, B, C]) {
    const files = Object.keys(before[inst.label].files).length;
    assert(`state:transcript-files-on-disk:${inst.label}`, files >= 2, { files: Object.keys(before[inst.label].files) });
  }

  // (d) transcript coverage.
  receipt.coverage = runCoverage(A, B, C, runDir, [A, B, C]);
  note('coverage', { ran: receipt.coverage.ran, keepCount: receipt.coverage.keepCount, note: receipt.coverage.note });

  const journalBefore = {};
  for (const inst of [A, B, C]) journalBefore[inst.label] = readJournal(inst, poolId);
  ctx.journalBefore = journalBefore;
  receipt.journal.before = journalBefore;
  note('journal before shrink', Object.fromEntries(Object.entries(journalBefore).map(([k, v]) => [k, { rows: v.totalEntries, bytes: v.bytes, fanout: v.fanoutHead }])));
}

// (e) the shrink, in production order: stop B and C, stop A, shrink A (primary), shrink B and C
// (member, checked against A's per-source hash), then start A and finally B and C.
async function phaseShrink(A, B, C, poolId, ctx) {
  const ts = String(Date.now());
  ctx.ts = ts;
  const stopB = await timeStep('stop:B', async () => stopInstance(B));
  const stopC = await timeStep('stop:C', async () => stopInstance(C));
  const stopA = await timeStep('stop:A', async () => stopInstance(A));
  receipt.stops = { B: stopB, C: stopC, A: stopA };

  const transcriptsArgs = receipt.coverage.ran && receipt.coverage.keepPath && fs.existsSync(receipt.coverage.keepPath)
    ? ['--transcripts', 'drop', '--keep-transcript-sessions', receipt.coverage.keepPath]
    : ['--transcripts', 'drop'];

  const shrinkA = await timeStep('shrink:A', async () => runShrinkCli(A, ['--role', 'primary', ...transcriptsArgs, '--apply', '--swap', '--ts', ts, '--json']));
  note('shrink A', { ok: shrinkA.ok, code: shrinkA.code, error: shrinkA.error });
  assert('shrink:A-ok', shrinkA.ok === true, shrinkA.error);
  const hashFor = (inst) => {
    const row = ((shrinkA.report && shrinkA.report.sources) || []).find((s) => s.sourceInstanceId === inst.instanceId);
    return row ? row.keptSetHash : null;
  };
  if (shrinkA.report) {
    receipt.shrink = {
      ts,
      a: { sources: shrinkA.report.sources, totals: shrinkA.report.totals, sourceBytes: shrinkA.report.sourceBytes, outputBytes: shrinkA.report.outputBytes, swap: shrinkA.report.swap },
    };
    assert('shrink:A-kept-every-source', shrinkA.report.sources.length === 3, shrinkA.report.sources.map((s) => s.sourceInstanceId));
  }
  assert('shrink:A-printed-own-hash-for-B', typeof hashFor(B) === 'string' && hashFor(B).length === 64, hashFor(B));
  assert('shrink:A-printed-own-hash-for-C', typeof hashFor(C) === 'string' && hashFor(C).length === 64, hashFor(C));

  const shrinkB = await timeStep('shrink:B', async () => runShrinkCli(B, ['--role', 'member', '--instance-id', B.instanceId, '--expect-own-hash', hashFor(B) || '', ...transcriptsArgs, '--apply', '--swap', '--ts', ts, '--json']));
  const shrinkC = await timeStep('shrink:C', async () => runShrinkCli(C, ['--role', 'member', '--instance-id', C.instanceId, '--expect-own-hash', hashFor(C) || '', ...transcriptsArgs, '--apply', '--swap', '--ts', ts, '--json']));
  note('shrink B', { ok: shrinkB.ok, code: shrinkB.code, error: shrinkB.error });
  note('shrink C', { ok: shrinkC.ok, code: shrinkC.code, error: shrinkC.error });
  assert('shrink:B-ok', shrinkB.ok === true, shrinkB.error);
  assert('shrink:C-ok', shrinkC.ok === true, shrinkC.error);
  receipt.shrink = receipt.shrink || { ts };
  receipt.shrink.b = shrinkB.report ? { sources: shrinkB.report.sources, outputBytes: shrinkB.report.outputBytes } : null;
  receipt.shrink.c = shrinkC.report ? { sources: shrinkC.report.sources, outputBytes: shrinkC.report.outputBytes } : null;

  const journalOnDisk = {};
  for (const inst of [A, B, C]) journalOnDisk[inst.label] = readJournal(inst, poolId);
  receipt.journal.onDiskAfterShrink = journalOnDisk;
  // `journalBefore` / `journalOnDisk` are keyed by the instance LABEL (`a`/`b`/`c`), so iterate
  // the instances, never the uppercase display names — the mismatch crashed the first full run.
  assert('shrink:journal-file-smaller', [A, B, C].every((inst) => journalOnDisk[inst.label].bytes <= ctx.journalBefore[inst.label].bytes),
    Object.fromEntries([A, B, C].map((inst) => [inst.label, { before: ctx.journalBefore[inst.label].bytes, after: journalOnDisk[inst.label].bytes }])));
}

// (f) restart on the shrunk files, then convergence + assertions.
async function phaseRestartAndVerify(A, B, C, poolId, ctx) {
  spawnDev(A, '--reuse');
  const readyA = await timeStep('start:A', () => waitReady(A));
  if (!readyA.ok) throw Object.assign(new Error('A did not come back after the shrink'), { fatal: { step: 'start:A', ...readyA, tail: logTail(A) } });
  spawnDev(B, '--reuse');
  spawnDev(C, '--reuse');
  await timeStep('start:B', () => waitReady(B));
  await timeStep('start:C', () => waitReady(C));
  note('restarted on shrunk files', { a: A.instanceId, b: B.instanceId, c: C.instanceId });

  const reconverge = await timeStep('reconverge', () => waitFor(async () => {
    const ja = readJournal(A, poolId);
    const sb = await instanceStatus(B);
    const sc = await instanceStatus(C);
    const bReplica = Number((sb.history && sb.history.replicaThrough) || 0);
    const cOwn = Number((sc.history && sc.history.ownThrough) || 0);
    const aForC = (ja.sources.find((s) => s.source === C.instanceId) || {}).lastSeq || 0;
    return { ok: ja.fanoutHead > 0 && bReplica >= ja.fanoutHead && cOwn === aForC && aForC > 0, detail: { A_fanoutHead: ja.fanoutHead, B_replica: bReplica, C_own: cOwn, A_forC: aForC } };
  }, opts.convergeMs));
  note('reconverged', reconverge);
  assert('post:B-replica-reaches-A-fanout-head', reconverge.ok, reconverge.detail);

  const statuses = { A: await instanceStatus(A), B: await instanceStatus(B), C: await instanceStatus(C) };
  receipt.statusAfter = statuses;
  const refusals = Object.fromEntries(['A', 'B', 'C'].map((l) => [l, refusalCodes(statuses[l].history)]));
  receipt.refusalsAfter = refusals;
  assert('post:no-refusal-codes', Object.values(refusals).every((list) => list.length === 0), refusals);

  const after = {};
  for (const inst of [A, B, C]) after[inst.label] = await readVisibleState(inst);
  receipt.visibleAfter = after;
  for (const inst of [A, B, C]) {
    const cmp = compareState(ctx.before[inst.label], after[inst.label]);
    if (cmp.weak.length) note(`visible-state weak surfaces ${inst.label}`, cmp.weak);
    assert(`post:visible-state-equal:${inst.label}`, cmp.ok, cmp.diffs);
  }
  const jAfter = readJournal(A, poolId);
  receipt.journal.after = jAfter;
  receipt.sizes = Object.fromEntries([A, B, C].map((inst) => {
    const now = readJournal(inst, poolId);
    return [inst.label, { beforeBytes: ctx.journalBefore[inst.label].bytes, afterBytes: now.bytes, beforeRows: ctx.journalBefore[inst.label].totalEntries, afterRows: now.totalEntries }];
  }));
  assert('post:journal-rows-not-larger', [A, B, C].every((inst) => receipt.sizes[inst.label].afterRows <= receipt.sizes[inst.label].beforeRows), receipt.sizes);
}

// (g) new writes after the re-baseline must reach the others; (h) rollback on ONE member.
async function phasePostWritesAndRollback(A, B, C, poolId, ctx) {
  for (const inst of [A, B, C]) { postShrinkWrite(inst); resetSeedState(inst, poolId); }
  const newWrites = await timeStep('new-writes', () => waitFor(async () => {
    const ja = readJournal(A, poolId);
    const sb = await instanceStatus(B);
    const bReplica = Number((sb.history && sb.history.replicaThrough) || 0);
    const forC = (ja.sources.find((s) => s.source === C.instanceId) || {}).lastSeq || 0;
    const sc = await instanceStatus(C);
    const cOwn = Number((sc.history && sc.history.ownThrough) || 0);
    return { ok: bReplica >= ja.fanoutHead && ja.fanoutHead > 0 && forC === cOwn && cOwn > 0, detail: { A_fanoutHead: ja.fanoutHead, B_replica: bReplica, A_forC: forC, C_own: cOwn } };
  }, opts.convergeMs));
  assert('post:new-writes-reach-the-others', newWrites.ok, newWrites.detail);

  // (h) rollback on ONE member (C): stop it, restore the ORIGINAL journal, boot it again.
  receipt.rollback = await runRollback(C, ctx.ts);
  assert('rollback:C-restored-and-booted', receipt.rollback.ok === true, receipt.rollback);
}

/* ------------------------------------------------ main ----------------------------------------- */

async function main() {
  parseArgs(process.argv.slice(2));
  const runDir = opts.runDir || path.join(DEFAULT_SCRATCH, `devpool-${Date.now()}`);
  fs.mkdirSync(runDir, { recursive: true });
  opts.runDir = runDir;
  receipt.runDir = runDir;
  receipt.receiptPath = opts.receipt || path.join(runDir, 'receipt.json');
  opts.receipt = receipt.receiptPath;

  const bases = await phasePickPorts();
  const poolId = mkPoolId();
  const poolToken = `ctmpool1_${poolId}.devpool-${crypto.randomBytes(6).toString('hex')}`;
  const members = [`dev-${bases.baseA}`, `dev-${bases.baseB}`, `dev-${bases.baseC}`];
  receipt.pool = { poolId, members };

  const ctx = { runDir, poolId, poolToken, members, bases, instances: [] };
  let fatal = null;
  try {
    await phaseBootPool(ctx);
    const { A, B, C } = ctx;

    await phasePopulation(A, B, C, poolId);
    await phaseSeedAndFlow(A, B, C, poolId);
    await phaseSnapshotAndCoverage(A, B, C, runDir, poolId, ctx);
    await phaseShrink(A, B, C, poolId, ctx);
    await phaseRestartAndVerify(A, B, C, poolId, ctx);
    await phasePostWritesAndRollback(A, B, C, poolId, ctx);

    receipt.ok = receipt.failedAssertions.length === 0;
  } catch (error) {
    fatal = (error && error.fatal) ? error.fatal : { message: String(error && error.message), stack: String(error && error.stack).split('\n').slice(0, 6) };
    receipt.fatal = fatal;
    note('FATAL', fatal);
  } finally {
    if (!opts.keep) {
      const stopped = [];
      for (const inst of ctx.instances) { try { stopped.push(stopInstance(inst)); } catch (error) { stopped.push({ label: inst.label, error: String(error.message) }); } }
      receipt.stopped = stopped;
    } else {
      receipt.stopped = 'kept (--keep)';
    }
    receipt.finishedAt = nowIso();
    fs.writeFileSync(opts.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
    process.stderr.write(`[devpool] receipt written to ${opts.receipt}\n`);
  }
  process.stdout.write(`${opts.receipt}\n`);
  return receipt.ok ? 0 : 1;
}

function postShrinkWrite(inst) {
  const coreFile = findDbWith(inst.dir, 'startup_tasks');
  if (!coreFile) return;
  const core = sqlite(coreFile);
  try {
    const id = Number(`${inst.port}77`);
    const row = { id, title: `post-shrink-${inst.port}`, content: 'post', tags: '[]', created_at: new Date().toISOString() };
    insertRow(core, 'prompts', row) || updateRow(core, 'prompts', 'id', id, row);
  } finally { core.close(); }
}

async function runRollback(C, ts) {
  const out = { ran: false };
  const dbFile = () => findDbWith(C.dir, 'population_history_entries') || path.join(C.dir, 'core.db');
  try {
    out.stopped = stopInstance(C);
    const file = dbFile();
    out.beforeBytes = fs.statSync(file).size;
    const res = spawnSync(process.execPath, [SHRINK_CLI, '--db', file, '--rollback', ts], { cwd: CTM_DIR, encoding: 'utf8', timeout: 180000 });
    out.rollback = { status: res.status, stdout: String(res.stdout || '').trim().slice(-240), stderr: String(res.stderr || '').trim().slice(-240) };
    out.afterBytes = fs.statSync(file).size;
    out.rolledBackTo = fs.readdirSync(C.dir).filter((f) => f.includes('.rolled-back-')).map((f) => f);
    spawnDev(C, '--reuse');
    out.booted = await waitReady(C);
    out.ok = res.status === 0 && out.booted.ok === true;
  } catch (error) {
    out.ok = false;
    out.error = String(error && error.message);
  }
  out.ran = true;
  return out;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  receipt.fatal = { message: String(error && error.message), stack: String(error && error.stack).split('\n').slice(0, 6) };
  receipt.finishedAt = nowIso();
  try { fs.writeFileSync(opts.receipt || path.join(opts.runDir || DEFAULT_SCRATCH, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`); } catch { /* expected: the receipt path may be unwritable in a sandbox; the exit code already reports failure */ }
  process.stderr.write(`[devpool] fatal: ${error && error.message}\n`);
  process.exitCode = 1;
});
