'use strict';

// The System surface, end to end over a real brain and
// the real dispatch.
//
//   Each of the four maintenance actions (rebuild-source-index, repair-scan,
//           dedup-scan, export-brain) answers the route with its documented result shape
//           over a real fixture brain — one implementation (lib/maintenance-actions.js),
//           and (after the four MCP tools were removed) exactly one caller. The removed
//           tool names are asserted to be unknown to the MCP server.
//   GET /api/memda/mcp/usage?days=30 sums exactly the in-window `mcp_tool_usage`
//           rows per tool over a fixture that spans 40 days (per-tool numbers asserted),
//           and the window is clamped to 1..90.
//   GET /api/memda/system returns the daemon + scheduler shape, and
//           POST /api/memda/system/maintenance/:action is 400 without `confirm: true`
//           and 404 for an unknown action.
//
// The routes are driven through api.routeMemdaApi — the pre-dispatch wrapper the daemon
// calls — against a real brain on a temp path, with api._setReadDb/_setBrain installing
// the same handles the MCP tools reach through the brain singleton.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const brain = require('../brain.js');
const api = require('../api-memda.js');
const mcp = require('../mcp-server.js');
const { Scheduler } = require('../lib/scheduler');
const createMcpUsageStore = require('../brain/mcp-usage-store.js');

const DAY_MS = 86_400_000;

let testDir;
let readDb;
let sourceSeq = 0;

function setupTestDb(tag) {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-system-api-${tag}-`));
  const testDbPath = path.join(testDir, 'test-brain.db');
  try { brain.closeDb(); } catch {}
  brain.initDb(testDbPath);
  const Database = require('better-sqlite3');
  readDb = new Database(testDbPath, { readonly: true });
  api._setReadDb(readDb);
  api._setBrain(brain);
  return testDbPath;
}

function teardownTestDb() {
  if (readDb) { try { readDb.close(); } catch {} readDb = null; }
  try { brain.closeDb(); } catch {}
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

function callApi(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    req.socket = { remoteAddress: '127.0.0.1' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); },
      write(chunk) { if (chunk) chunks.push(Buffer.from(String(chunk))); },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); }
        catch (err) { reject(err); }
      },
    };
    try { api.routeMemdaApi(req, res, new URL(apiPath, 'http://localhost')); }
    catch (err) { reject(err); }
  });
}

function insertMemory({ content, timestamp, source = 'slack' }) {
  sourceSeq += 1;
  return brain.insertMemory({
    source,
    source_id: `system-fixture-${sourceSeq}`,
    memory_type: 'message',
    content,
    timestamp,
  });
}

// The export carries the wall-clock moment it ran ("Exported: <iso>") in README.md and
// again in the README entry of `files`, so the two route calls are compared after
// normalizing exactly that line wherever it appears.
function stabilizeExport(result) {
  if (!result || typeof result !== 'object') return result;
  const clone = JSON.parse(JSON.stringify(result));
  const unclock = (text) => text.replace(/^Exported: .*$/m, 'Exported: <clock>');
  if (typeof clone.readme === 'string') clone.readme = unclock(clone.readme);
  if (Array.isArray(clone.files)) {
    for (const file of clone.files) {
      if (file && typeof file.content === 'string') file.content = unclock(file.content);
    }
  }
  return clone;
}

describe('System API — GET /api/memda/system', () => {
  before(() => {
    // This file drives the route IN-PROCESS (no server.js boot step), so the memory capability
    // report is configured here exactly as the real boot does it — before any route assertion.
    require('../memory/agent-memory-runtime-bootstrap').configure();
    return setupTestDb('system');
  });
  after(() => teardownTestDb());

  it('returns the daemon block and the scheduler rows', async () => {
    const res = await callApi('GET', '/api/memda/system');
    assert.equal(res.status, 200);
    assert.ok(res.body && res.body.daemon && Array.isArray(res.body.scheduler), 'daemon + scheduler shape');

    const daemon = res.body.daemon;
    assert.equal(daemon.pid, process.pid);
    assert.equal(typeof daemon.uptime, 'number');
    assert.ok(daemon.uptime >= 0);
    assert.equal(daemon.version, require('../package.json').version);
    // The responder verdict is served from the brain (mode + which rung decided it).
    assert.ok(['active', 'observer'].includes(daemon.responder_mode), `responder_mode: ${daemon.responder_mode}`);
    assert.equal(typeof daemon.responder_source, 'string');
    // Code identity: boot sha (this checkout at module load) and the boot build hash.
    assert.equal(typeof daemon.code, 'object');
    assert.ok('boot_sha' in daemon.code && 'head_sha' in daemon.code && 'build_hash' in daemon.code);
    assert.equal(typeof daemon.code.stale, 'boolean');
    // The daemon projection passes the boot-frozen memory report through VERBATIM — the very
    // object /healthz's `code` carries, never a re-derivation of what is on disk now.
    const health = require('../lib/health');
    // The route serializes its body, so this is the same SERIALIZED report as /healthz code.memory,
    // compared by value (object identity cannot cross JSON.stringify/parse).
    assert.deepEqual(daemon.code.memory, health.getCodeVersionStatus().memory,
      'same serialized report as /healthz code.memory');
    assert.equal(daemon.code.memory.schema, 1);
    assert.equal(daemon.code.memory.boot_sha, daemon.code.boot_sha);
    assert.equal(daemon.code.memory.pid, process.pid, 'the report belongs to THIS daemon process');
    assert.deepEqual(daemon.code.memory.capabilities, {
      capture_policy: require('../brain/agent-memory').CAPTURE_POLICY_VERSION,
      recall_policy: require('../brain/agent-memory-recall').RECALL_POLICY_VERSION,
      // Wired the usage export here; context_state_policy was wired above. Both come from the
      // LOADED modules, never a literal.
      usage_schema: require('../lib/mcp-usage').USAGE_SCHEMA_VERSION,
      context_state_policy: require('../brain/current-state-memory').CURRENT_STATE_POLICY_VERSION,
      // Appended the shared automatic-memory QUERY policy, read from the loaded shared export
      // (packages/agent/memory/agent-memory-runtime-bootstrap.js) — again the module's own version, not a literal.
      query_context_policy: require('@memda/shared/agent-memory-query').QUERY_CONTEXT_POLICY_VERSION,
    });
  });

  it('reports one row per scheduler job, with the expected field names', async () => {
    // A fake scheduler through the real seam (Scheduler.setInstance) — no jobs are
    // registered in this process, and the route must read whatever instance is installed.
    const fakeJob = {
      name: 'fixture-job',
      pool: 'default',
      lastRunAt: 1700000000000,
      lastSuccessAt: 1699999990000,
      nextEligibleAt: 1700000060000,
      consecutiveFailures: 2,
      lastError: 'fixture failure',
    };
    const previous = Scheduler.getInstance();
    Scheduler.setInstance({ getJobs: () => [fakeJob] });
    try {
      const res = await callApi('GET', '/api/memda/system');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.scheduler, [{
        name: 'fixture-job',
        pool: 'default',
        last_run_at: 1700000000000,
        last_ok_at: 1699999990000,
        next_eligible_at: 1700000060000,
        consecutive_failures: 2,
        last_error: 'fixture failure',
      }]);
    } finally {
      if (previous) Scheduler.setInstance(previous);
    }
  });

  it('answers with an empty scheduler table when no scheduler is running', async () => {
    const previous = Scheduler.getInstance();
    Scheduler.setInstance(null);
    try {
      const res = await callApi('GET', '/api/memda/system');
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.scheduler, []);
      assert.ok(res.body.daemon, 'the daemon block still answers');
    } finally {
      if (previous) Scheduler.setInstance(previous);
    }
  });
});

describe('System API — POST /api/memda/system/maintenance/:action', () => {
  before(() => setupTestDb('maintenance'));
  after(() => teardownTestDb());

  it('is 400 without confirm: true, for every action', async () => {
    for (const action of ['rebuild-source-index', 'repair-scan', 'dedup-scan', 'export-brain']) {
      const res = await callApi('POST', `/api/memda/system/maintenance/${action}`, {});
      assert.equal(res.status, 400, `${action} without confirm`);
      assert.equal(res.body.error, 'confirmation_required');
      const explicitFalse = await callApi('POST', `/api/memda/system/maintenance/${action}`, { confirm: false });
      assert.equal(explicitFalse.status, 400, `${action} with confirm:false`);
    }
  });

  it('is 404 for an unknown action, listing the four it serves', async () => {
    const res = await callApi('POST', '/api/memda/system/maintenance/not-an-action', { confirm: true });
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'unknown_action');
    assert.deepEqual(res.body.actions, ['rebuild-source-index', 'repair-scan', 'dedup-scan', 'export-brain']);
  });

  // The four maintenance tools left the MCP surface, so the
  // "route result === tool result" equality has no second caller left to compare against.
  // These tests are the same result-shape assertions, route-only, over the same fixture
  // brain — one implementation (lib/maintenance-actions.js), one caller.
  it('dedup-scan route result has the dedup_scan shape over a real duplicate pair', async () => {
    insertMemory({ content: 'the same sentence about the dedup fixture and its twin', timestamp: new Date().toISOString() });
    insertMemory({ content: 'the same sentence about the dedup fixture and its twin', timestamp: new Date().toISOString() });

    const viaRoute = await callApi('POST', '/api/memda/system/maintenance/dedup-scan', { confirm: true });
    assert.equal(viaRoute.status, 200);
    assert.deepEqual(Object.keys(viaRoute.body.data).sort(), ['details', 'groups', 'total_duplicates']);
    // The fixture really produced a group (so the shape above is not an empty result).
    assert.equal(viaRoute.body.data.total_duplicates, 1);
    assert.equal(viaRoute.body.data.groups, 1);
    // The removed MCP name answers the server's unknown-tool path.
    assert.equal(await mcp.executeTool('dedup_scan', {}), null);
  });

  it('repair-scan route result has the memda_repair_status shape', async () => {
    const viaRoute = await callApi('POST', '/api/memda/system/maintenance/repair-scan', { confirm: true });
    assert.equal(viaRoute.status, 200);
    assert.equal(typeof viaRoute.body.data.total_issues, 'number');
    assert.ok(Array.isArray(viaRoute.body.data.issues_sample));
    assert.equal(viaRoute.body.data.issues_truncated, false);
    assert.deepEqual(viaRoute.body.data.issues, viaRoute.body.data.issues_sample);
    assert.equal(await mcp.executeTool('memda_repair_status', {}), null);
  });

  it('rebuild-source-index (dry run) route result has the memda_rebuild_source_index shape', async () => {
    const viaRoute = await callApi('POST', '/api/memda/system/maintenance/rebuild-source-index', { confirm: true, dry_run: true });
    assert.equal(viaRoute.status, 200);
    assert.equal(viaRoute.body.data.dry_run, true);
    assert.equal(viaRoute.body.data.indexed, 0);
    assert.equal(await mcp.executeTool('memda_rebuild_source_index', { dry_run: true }), null);
  });

  it('export-brain route result has the export_brain shape (clock-normalized)', async () => {
    const viaRoute = await callApi('POST', '/api/memda/system/maintenance/export-brain', { confirm: true });
    assert.equal(viaRoute.status, 200);
    assert.ok(Array.isArray(viaRoute.body.data.files) && viaRoute.body.data.files.length > 0);
    // The result carries a wall-clock stamp; `stabilizeExport` is this suite's normalizer
    // for it (kept from the earlier tool-vs-route comparison), so the stabilized shape
    // is asserted to stay stable across two consecutive calls.
    const first = stabilizeExport(viaRoute.body.data);
    const second = stabilizeExport((await callApi('POST', '/api/memda/system/maintenance/export-brain', { confirm: true })).body.data);
    assert.deepEqual(second, first);
    assert.match(first.readme, /^Exported: <clock>$/m);
    assert.equal(await mcp.executeTool('export_brain', {}), null);
  });

  it('the route still carries the write gate: an explicit confirm_write:false is refused', async () => {
    // The HTTP `confirm: true` gate maps ONTO the maintenance actions' write confirmation
    // (it sets confirm_write=true), but an explicit confirm_write:false on the body still
    // reaches lib/maintenance-actions.js's requireWriteConfirmation and is refused — the
    // gate lives once, in lib/maintenance-actions.js.
    const refused = await callApi('POST', '/api/memda/system/maintenance/rebuild-source-index', {
      confirm: true, confirm_write: false, dry_run: false,
    });
    assert.equal(refused.status, 500);
    assert.match(refused.body.message, /memda_rebuild_source_index writes Memda or CTM state/);
  });
});

describe('System API — GET /api/memda/mcp/usage', () => {
  let dbPath;

  before(() => { dbPath = setupTestDb('usage'); });
  after(() => teardownTestDb());

  function utcDayOffset(offset) {
    return new Date(Date.now() - offset * DAY_MS).toISOString().slice(0, 10);
  }

  function seedUsageRows() {
    const db = brain.getDb();
    const insert = db.prepare(
      'INSERT OR REPLACE INTO mcp_tool_usage(day, tool, client, calls, errors, total_ms) VALUES (?, ?, ?, ?, ?, ?)'
    );
    // 40 days of history for `memda_context_hint`: 1 call / 0 errors / 100 ms per day.
    // Only the 30 most recent days (offsets 0..29) are inside a 30-day window.
    for (let offset = 0; offset < 40; offset += 1) {
      insert.run(utcDayOffset(offset), 'memda_context_hint', 'claude-code', 1, 0, 100);
    }
    // `ask_memda`: 5 in-window days at 2 calls / 1 error / 250 ms, plus 3 out-of-window
    // days that must not leak into the sums.
    for (let offset = 0; offset < 5; offset += 1) {
      insert.run(utcDayOffset(offset), 'ask_memda', 'codex', 2, 1, 250);
    }
    for (let offset = 35; offset < 38; offset += 1) {
      insert.run(utcDayOffset(offset), 'ask_memda', 'codex', 7, 7, 7000);
    }
    // The boundary row: exactly 30 days back is OUTSIDE a 30-day window (today inclusive).
    insert.run(utcDayOffset(30), 'search_memories', 'claude-code', 9, 9, 900);
  }

  it('sums exactly the in-window rows per tool, ordered by calls desc', async () => {
    seedUsageRows();
    const db = brain.getDb();
    // The additive semantic breakdown beside the legacy totals, proven by this SAME single
    // request — real store schema plus one real `mcp_tool_outcomes` row, never a second duplicate
    // invocation of the same URL.
    require('../brain/mcp-usage-schema').ensureMcpToolOutcomesSchema(db);
    db.prepare('DELETE FROM mcp_tool_outcomes').run();
    db.prepare('INSERT INTO mcp_tool_outcomes(day,tool,client,surface,outcome,reason,calls,total_ms) VALUES (?,?,?,?,?,?,?,?)')
      .run(utcDayOffset(1), 'memda_context_hint', 'claude', 'explicit', 'ok', '', 4, 40);
    const res = await callApi('GET', '/api/memda/mcp/usage?days=30');
    assert.equal(res.status, 200);
    assert.equal(res.body.since_day, utcDayOffset(29), 'today inclusive');
    assert.deepEqual(res.body.rows, [
      { tool: 'memda_context_hint', calls: 30, errors: 0, total_ms: 3000, avg_ms: 100 },
      { tool: 'ask_memda', calls: 10, errors: 5, total_ms: 1250, avg_ms: 125 },
    ]);
    // Purely additive: the per-client/surface/outcome/reason page rides beside the rows above.
    assert.deepEqual(res.body.breakdown, [
      { tool: 'memda_context_hint', client: 'claude', surface: 'explicit', outcome: 'ok', reason: '', calls: 4, total_ms: 40 },
    ]);
  });

  it('respects a narrower window (days=7)', async () => {
    seedUsageRows();
    const res = await callApi('GET', '/api/memda/mcp/usage?days=7');
    assert.equal(res.status, 200);
    assert.equal(res.body.since_day, utcDayOffset(6));
    // Ordered by calls desc — ask_memda (10) outranks memda_context_hint (7) in this window.
    assert.deepEqual(res.body.rows, [
      { tool: 'ask_memda', calls: 10, errors: 5, total_ms: 1250, avg_ms: 125 },
      { tool: 'memda_context_hint', calls: 7, errors: 0, total_ms: 700, avg_ms: 100 },
    ]);
  });

  it('clamps days to 1..90 and defaults a missing/invalid value to 30', async () => {
    seedUsageRows();
    const wide = await callApi('GET', '/api/memda/mcp/usage?days=1000');
    assert.equal(wide.body.since_day, utcDayOffset(89), 'clamped to 90 days');
    // 40 + 3 out-of-window rows for ask_memda are all inside a 90-day window.
    const askWide = wide.body.rows.find((row) => row.tool === 'ask_memda');
    assert.deepEqual(askWide, { tool: 'ask_memda', calls: 31, errors: 26, total_ms: 22250, avg_ms: 718 });

    const narrow = await callApi('GET', '/api/memda/mcp/usage?days=0');
    assert.equal(narrow.body.since_day, utcDayOffset(0), 'clamped to 1 day');

    const invalid = await callApi('GET', '/api/memda/mcp/usage?days=abc');
    assert.equal(invalid.body.since_day, utcDayOffset(29), 'invalid → the 30-day default');

    const missing = await callApi('GET', '/api/memda/mcp/usage');
    assert.equal(missing.body.since_day, utcDayOffset(29), 'missing → the 30-day default');
  });

  it('the store itself is the clamp authority, with `now` injectable', () => {
    const store = createMcpUsageStore({ getDb: () => brain.getDb() });
    const fixed = Date.UTC(2026, 9, 18, 12, 0, 0);
    const window = store.getMcpToolUsage({ days: 30, now: fixed });
    assert.equal(window.since_day, '2026-09-19');
    const clampedHigh = store.getMcpToolUsage({ days: 500, now: fixed });
    assert.equal(clampedHigh.since_day, '2026-07-21');
    const clampedLow = store.getMcpToolUsage({ days: -3, now: fixed });
    assert.equal(clampedLow.since_day, '2026-10-18');
    assert.deepEqual(store.getMcpToolUsage({ days: 'nonsense', now: fixed }).since_day, '2026-09-19');
  });

  it('an empty brain answers with an empty table, not an error', async () => {
    brain.getDb().prepare('DELETE FROM mcp_tool_usage').run();
    const res = await callApi('GET', '/api/memda/mcp/usage?days=30');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rows, []);
    assert.equal(res.body.since_day, utcDayOffset(29));
    void dbPath;
  });
});
