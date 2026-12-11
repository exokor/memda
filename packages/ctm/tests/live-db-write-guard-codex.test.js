'use strict';

// @test-inputs: ../lib/live-db-write-guard.js ../lib/codex-approval-proxy-runtime.js ../lib/codex-approval-bridge.js ../lib/data-dir.js

// The CODEX seam of the live-db write guard. The guard has two entry points onto the same pure
// predicate (lib/live-db-write-guard.js): the Claude PreToolUse Bash path (lib/api/permissions.js,
// covered by live-db-write-guard-wiring.test.js) and the Codex approval proxy
// (lib/codex-approval-proxy-runtime.js `decideCodexApprovalRequest`). This file pins the Codex one: a
// read-write `sqlite3` on the live data dir is declined with the read-only-reopen hint and never
// reaches decideApproval; a read-only or scratch command passes straight through.
//
// Tier: unit (pure — no process, port or database; the approval agent is a stub). Every path is built
// at run time under a fresh temp dir and the live dir is injected by pointing CTM_DATA_DIR at it around
// the call, so no real CTM/Memda data directory, session id or absolute home path is ever named here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { decideCodexApprovalRequest } = require('../lib/codex-approval-proxy-runtime');
const { parseCodexApprovalRequest } = require('../lib/codex-approval-bridge');

function mkTemp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

/** Run `fn` with CTM_DATA_DIR pointed at `dir` (and MEMDA_DATA_DIR cleared), restoring both after. */
function withLiveDataDir(dir, fn) {
  const priorCtm = process.env.CTM_DATA_DIR;
  const priorMemda = process.env.MEMDA_DATA_DIR;
  const priorFlag = process.env.CTM_LIVE_DB_WRITE_GUARD;
  process.env.CTM_DATA_DIR = dir;
  delete process.env.MEMDA_DATA_DIR;
  try {
    return fn();
  } finally {
    if (priorCtm === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = priorCtm;
    if (priorMemda === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = priorMemda;
    if (priorFlag === undefined) delete process.env.CTM_LIVE_DB_WRITE_GUARD;
    else process.env.CTM_LIVE_DB_WRITE_GUARD = priorFlag;
  }
}

/** A Codex command-execution approval for `command` running in `cwd` — the shape the proxy parses. */
function codexCommand(command, cwd) {
  const parsed = parseCodexApprovalRequest('item/commandExecution/requestApproval', {
    itemId: 'item-1', approvalId: 'appr-1', command, cwd,
  });
  parsed.request = { ...parsed.request, rpcId: 'rpc-1' };
  return parsed;
}

/** Decide one Codex command approval against live dir `dir`; returns `{result, calls}` where `calls`
 *  records every decideApproval invocation (empty ⇒ the guard short-circuited before the cascade). */
async function decide(command, { cwd, dir, flag } = {}) {
  const calls = [];
  const approvalAgent = {
    decideApproval: async (context) => {
      calls.push(context);
      return { decision: 'allow', decidedBy: 'auto', blocklistPolicyRevision: 'r1' };
    },
    getApprovalBlocklistPolicyRevision: () => 'r1',
  };
  const result = await withLiveDataDir(dir, () => {
    if (flag !== undefined) process.env.CTM_LIVE_DB_WRITE_GUARD = flag;
    return decideCodexApprovalRequest({
      request: codexCommand(command, cwd),
      approvalAgent,
      session: { id: 'codex-guard', cwd },
      sessionId: 'codex-guard',
    });
  });
  return { result, calls };
}

test.describe('decideCodexApprovalRequest — live-db write guard', () => {
  test('a live-dir read-write sqlite3 command is denied with the read-only hint, before decideApproval', async () => {
    const dir = mkTemp('live-db-codex-');
    const { result, calls } = await decide(`sqlite3 ${dir}/core.db "select 1"`, { cwd: '/tmp', dir });
    assert.equal(typeof result, 'object', 'a deny must carry a payload');
    assert.equal(result.decision, 'deny');
    assert.ok(result.payload.rejection.includes('mode=ro'), result.payload.rejection);
    assert.ok(result.payload.rejection.includes('-readonly'), result.payload.rejection);
    assert.ok(result.payload.rejection.includes(path.join(dir, 'core.db')), result.payload.rejection);
    assert.equal(calls.length, 0, 'the cascade must not run for a guarded deny');
  });

  test('the incident shape `cd <live>; sqlite3 core.db "select 1"` is denied', async () => {
    const dir = mkTemp('live-db-codex-');
    const { result } = await decide(`cd ${dir}; sqlite3 core.db "select 1"`, { cwd: '/tmp', dir });
    assert.equal(result.decision, 'deny');
    assert.ok(result.payload.rejection.includes(path.join(dir, 'core.db')));
  });

  test('a `file:…?mode=ro` command passes through to decideApproval', async () => {
    const dir = mkTemp('live-db-codex-');
    const { result, calls } = await decide(`sqlite3 "file:${dir}/core.db?mode=ro" "select 1"`, { cwd: '/tmp', dir });
    assert.equal(result, 'allow');
    assert.equal(calls.length, 1, 'an allowed command still reaches the cascade');
  });

  test('a `-readonly` command passes through to decideApproval', async () => {
    const dir = mkTemp('live-db-codex-');
    const { result, calls } = await decide(`sqlite3 -readonly ${dir}/core.db "select 1"`, { cwd: '/tmp', dir });
    assert.equal(result, 'allow');
    assert.equal(calls.length, 1);
  });

  test('a database under /tmp passes through to decideApproval', async () => {
    const dir = mkTemp('live-db-codex-');
    const { result, calls } = await decide('sqlite3 /tmp/scratch.db "select 1"', { cwd: '/tmp', dir });
    assert.equal(result, 'allow');
    assert.equal(calls.length, 1);
  });

  test('the flag `0` restores the old behaviour (live-dir command passes through)', async () => {
    const dir = mkTemp('live-db-codex-');
    const { result, calls } = await decide(`sqlite3 ${dir}/core.db "select 1"`, { cwd: '/tmp', dir, flag: '0' });
    assert.equal(result, 'allow');
    assert.equal(calls.length, 1);
  });
});
