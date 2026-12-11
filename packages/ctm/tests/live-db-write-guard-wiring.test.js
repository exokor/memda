'use strict';

// @test-inputs: ../lib/api/permissions.js ../lib/live-db-write-guard.js ../lib/approval-hook.js ../lib/claude-approval-hook-route.js ../lib/data-dir.js ../lib/env-flags.js

// The live-db write guard WIRING in lib/api/permissions.js#handleApprovalHook: a Bash command that
// opens the live CTM/Memda database read-write is refused with the read-only hint, and a command the
// guard does not own is left to the normal cascade.
//
// Tier: unit. `handleApprovalHook` is driven directly with the same fake decision layer the push-guard
// tests use — no server, no port, no git, no DB. The live data directory is a fresh temp dir named
// through CTM_DATA_DIR (lib/data-dir.js), so no CTM/Memda data directory, session id or home path is
// ever named in this file.

const assert = require('node:assert/strict');
const { test, describe } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const permissionsApi = require('../lib/api/permissions');
const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');

function mkTemp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// Configure the hook with a fake decision layer whose cascade returns `ask` for anything the guard
// does not refuse — so a `deny` can only have come from a guard.
function configureHook({ approvalAgent, extra = {} } = {}) {
  permissionsApi.configure({
    now: () => Date.parse('2026-12-08T00:00:00.000Z'),
    findLiveSessionByAnyId: () => null,
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => 'ask',
    recordSessionDiagnostic: () => {},
    approvalAgent: approvalAgent || {
      decideApproval: async () => ({
        decision: 'ask', decidedBy: 'verifier', riskLevel: 'medium',
        reason: 'needs review', reasonCode: 'verifier_offgoal_side_effect',
      }),
    },
    // A dbModule with no dbFor/getDomainDb → the push guard reads no program membership (non-program).
    dbModule: { addApprovalDecision: async () => 1 },
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
    ...extra,
  });
}

async function runHook(payload) {
  const body = JSON.stringify(payload);
  const res = {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(value) { this.body = String(value == null ? '' : value); return this; },
  };
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(body);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  return res;
}

function bashPayload(command, cwd) {
  return {
    session_id: 'claude-sess-1', cwd, tool_name: 'Bash',
    tool_input: { command }, permission_mode: 'default',
  };
}

function hookOut(res) { return JSON.parse(res.body).hookSpecificOutput; }

/** Run `fn` with CTM_DATA_DIR pointed at `dir`, restoring the prior value regardless. */
async function withLiveDataDir(dir, fn) {
  const saved = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = saved;
  }
}

describe('live-db write guard wiring (handleApprovalHook)', () => {
  test('a read-write sqlite3 on the live dir is denied with the read-only hint', async () => {
    const dir = mkTemp('ctm-live-');
    configureHook();
    const res = await withLiveDataDir(dir, () => runHook(bashPayload(`cd ${dir}; sqlite3 core.db "select 1"`, dir)));
    const out = hookOut(res);
    assert.equal(out.permissionDecision, 'deny');
    assert.match(out.permissionDecisionReason, /mode=ro/);
    assert.match(out.permissionDecisionReason, /-readonly/);
    assert.ok(out.permissionDecisionReason.includes(path.join(dir, 'core.db')));
  });

  test('a read-only reopen is left to the normal cascade (not this guard)', async () => {
    const dir = mkTemp('ctm-live-');
    configureHook();
    const res = await withLiveDataDir(dir, () => runHook(bashPayload(`sqlite3 -readonly ${dir}/core.db "select 1"`, dir)));
    const out = hookOut(res);
    assert.equal(out.permissionDecision, 'ask');
  });

  test('a copy elsewhere is left to the normal cascade', async () => {
    const dir = mkTemp('ctm-live-');
    configureHook();
    const res = await withLiveDataDir(dir, () => runHook(bashPayload(`sqlite3 /tmp/scratch.db "select 1"`, dir)));
    assert.equal(hookOut(res).permissionDecision, 'ask');
  });

  test('the flag `=0` restores today\'s behaviour (no refusal)', async () => {
    const dir = mkTemp('ctm-live-');
    configureHook();
    const saved = process.env.CTM_LIVE_DB_WRITE_GUARD;
    process.env.CTM_LIVE_DB_WRITE_GUARD = '0';
    try {
      const res = await withLiveDataDir(dir, () => runHook(bashPayload(`cd ${dir}; sqlite3 core.db "select 1"`, dir)));
      assert.equal(hookOut(res).permissionDecision, 'ask');
    } finally {
      if (saved === undefined) delete process.env.CTM_LIVE_DB_WRITE_GUARD;
      else process.env.CTM_LIVE_DB_WRITE_GUARD = saved;
    }
  });

  test('a non-Bash tool is untouched', async () => {
    const dir = mkTemp('ctm-live-');
    configureHook();
    const res = await withLiveDataDir(dir, () => runHook({
      session_id: 'claude-sess-1', cwd: dir, tool_name: 'Read',
      tool_input: { file_path: path.join(dir, 'core.db') }, permission_mode: 'default',
    }));
    assert.equal(hookOut(res).permissionDecision, 'ask');
  });
});
