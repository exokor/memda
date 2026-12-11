'use strict';

// @test-inputs: ../lib/api/permissions.js ../lib/api/programs.js ../lib/program/push-guard.js
//   ../lib/program/grants.js ../lib/program/membership.js ../lib/program/report.js
//   ../lib/approval-hook.js ../lib/claude-approval-hook-route.js ../lib/approval-policy-revision.js
//   ../lib/permission-match.js ../lib/approval-blocklist-policy.js ../lib/env-flags.js ../approval-agent.js

// A GRANT-COVERED push asks nobody — end to end through the REAL PreToolUse hook and the REAL approval
// cascade.
//
// THE GAP THIS COVERS. The guard found the active grant and answered allow, but
// lib/api/permissions.js dropped every non-deny verdict, so the call fell through to `decideApproval`,
// where a global Permission Manager rule `Bash(git push:*) = deny` produced
// decidedBy:'user-deny' and parked at the EM as a `lane.approval` — even though a
// standing go covered that exact remote + ref.
//
// WHAT THIS PROVES. The real cascade (the deny rule INCLUDED, never stubbed) runs beside an active
// standing grant and a READY report for the exact sha:
//   - the covered command shapes are ALLOWED with decidedBy
//     'program-owner-grant', no park, and no lane.approval enqueued;
//   - the push chained with `; rm -rf ~/x` still PARKS — the remainder's own verdict stands.
//
// Tier: integration. The program tables are an in-memory handle, but the approval cascade is the REAL
// approval-agent.js (no `decideApproval` stub) — the only seam is the `../db` permission-rule reader,
// injected exactly as tests/approval-shell-dialect.test.js does. No server, no port, no git child.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// --- the `../db` the REAL cascade reads its permission rows from ------------------------------------
//
// `auto_approval_verifier_enabled:false` makes the heuristic 'ask' for a dangerous remainder
// deterministic and offline (no built-in LLM verifier call): the cascade answers
// decidedBy:'heuristic' on the risk floor alone.
const dbState = {
  settings: { auto_approval_verifier_enabled: false },
  permRules: [{ id: 1, rule: 'Bash(git push:*)', list_type: 'deny', scope: 'global', project: '__global__' }],
  approvalRules: [],
  decisionRows: [],
};
const mockDb = {
  getSetting: (key, def) => (key in dbState.settings ? dbState.settings[key] : def),
  setSetting: () => {},
  listPermRules: () => dbState.permRules,
  findApprovalRuleBySignature: () => null,
  listApprovalRules: () => dbState.approvalRules,
  addApprovalDecision: (row) => { dbState.decisionRows.push(row); return dbState.decisionRows.length; },
  incrementApprovalRuleMatch: () => {},
};
// Installed BEFORE approval-agent.js loads, so its db-owner-client → ./db edge resolves to this mock.
const dbPath = require.resolve('../db');
const savedDbCache = require.cache[dbPath];
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

const approvalAgent = require('../approval-agent'); // the REAL cascade
const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const permissionsApi = require('../lib/api/permissions');
const programsApi = require('../lib/api/programs');
const pushGuard = require('../lib/program/push-guard');

const LANE = 'claude-sess-1';
const EM = 'em-1';
const PROGRAM_ID = 'prog-1';
const REMOTE = 'git@github.com:example-org/example-repo.git';
const REF = 'refs/heads/master';
// A 40-hex object id — the guard resolves it from the text itself (no git read).
const SHA_A = 'aaaaaaa'.padEnd(40, '0').slice(0, 40);
const SHA_B = 'bbbbbbb'.padEnd(40, '0').slice(0, 40);
const SHA_C = 'ccccccc'.padEnd(40, '0').slice(0, 40);

// --- the program world (the guard's own reads) ------------------------------------------------------

function programRow() {
  return {
    id: PROGRAM_ID, slug: 'p', title: 'P', em_ctm_session_id: EM, charter_json: null,
    charter_version: 1, state: 'active', ended_at: null, created_at: null, updated_at: null,
  };
}

function buildWorld() {
  const world = {
    grants: [{
      id: 'gs-1', program_id: PROGRAM_ID, grantee_session_id: `program:${PROGRAM_ID}`,
      requested_by: EM, action: 'git_push',
      target_json: JSON.stringify({ remote_url: REMOTE, ref: REF, standing: true }),
      quote: 'synthetic: push both remotes going forward', state: 'active',
      attestation_json: JSON.stringify({ kind: 'owner_click' }), result_json: null,
      expires_at: '2099-01-01T00:00:00.000Z', max_uses: 50, consumed_uses: 0,
      label: null, created_at: null, updated_at: null,
    }],
    // One READY report per lane (listReadyPushTargets keeps only the LATEST per lane), re-pointed at
    // each sha the test pushes — the standing path requires THIS lane's report for the EXACT sha.
    latestSha: SHA_A,
    consumes: 0, parks: 0, diagnostics: [],
  };
  const member = { ctm_session_id: LANE, program_id: PROGRAM_ID, role: 'tl' };
  const handle = {
    prepare(sql) {
      if (/FROM program_members/.test(sql)) {
        return { get: (id) => (member.ctm_session_id === String(id) ? { ticket_id: null, rulings_seen_version: 0, joined_at: null, ...member } : undefined) };
      }
      if (/FROM programs\b/.test(sql)) return { get: () => programRow() };
      if (/FROM program_grants/.test(sql)) {
        return {
          get: (id) => world.grants.find((row) => String(row.id) === String(id)),
          all: () => world.grants,
        };
      }
      if (/FROM program_reports/.test(sql)) {
        return {
          all: () => [{
            id: 7, ticket_id: 't-1', state: 'ready', at: '2026-11-06T00:00:00.000Z',
            push_json: JSON.stringify({ remote_url: REMOTE, ref: REF, sha: world.latestSha }),
            lane_ctm_session_id: LANE,
          }],
        };
      }
      return { get: () => undefined, all: () => [] };
    },
  };
  const dbModule = {
    dbFor: () => handle,
    getDomainDb: () => handle,
    addApprovalDecision: async () => 1,
    programStoreMutate: (op, args) => {
      if (op !== 'programGrantConsume') return null;
      const grant = world.grants.find((row) => String(row.id) === String(args.id));
      if (!grant || grant.state !== 'active') return { ok: false, consumedUses: grant ? Number(grant.consumed_uses) : 0 };
      world.consumes += 1;
      grant.consumed_uses = Number(grant.consumed_uses || 0) + 1;
      grant.result_json = args.resultJson === undefined ? grant.result_json : JSON.stringify(args.resultJson);
      return { ok: true, consumedUses: grant.consumed_uses };
    },
  };
  return { world, dbModule };
}

let world = null;

function responseRecorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(value) { this.body = String(value == null ? '' : value); return this; },
  };
}

/** Drive the REAL PreToolUse hook (the real guard + the real cascade). */
async function drivePush(command) {
  world.parks = 0;
  world.diagnostics.length = 0;
  const res = responseRecorder();
  const payload = JSON.stringify({
    session_id: LANE, cwd: '/tmp', tool_name: 'Bash', tool_input: { command }, permission_mode: 'default',
  });
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(payload);
        if (event === 'end') Promise.resolve(cb()).then(() => resolve());
      },
    }, res);
  });
  return { out: (JSON.parse(res.body || '{}').hookSpecificOutput) || {}, parks: world.parks, diagnostics: [...world.diagnostics] };
}

function decidedBy(run) {
  const last = run.diagnostics[run.diagnostics.length - 1];
  return last ? last.decidedBy : null;
}

before(() => {
  const built = buildWorld();
  world = built.world;
  programsApi.configure({ dbModule: built.dbModule });
  permissionsApi.configure({
    now: Date.now,
    // An interactive session (no `agentRole`) — `approvalPark` is true, so a genuine `ask` really
    // parks (a headless worker would not).
    findLiveSessionByAnyId: (id) => (String(id) === LANE ? { id: LANE, cwd: '/tmp', title: 'lane' } : null),
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => { world.parks += 1; return 'ask'; },
    recordSessionDiagnostic: (id, kind, payload) => world.diagnostics.push(payload),
    approvalAgent, // the REAL cascade — never stubbed
    dbModule: built.dbModule,
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
  });
});

after(() => {
  if (savedDbCache) require.cache[dbPath] = savedDbCache;
  else delete require.cache[dbPath];
});

test('the incident command shapes pass the real cascade — decidedBy program-owner-grant, no park', async () => {
  // The bare covered push (`git push <url> <sha>:refs/heads/master`).
  world.latestSha = SHA_A;
  const bare = await drivePush(`git push ${REMOTE} ${SHA_A}:${REF}`);
  assert.equal(bare.out.permissionDecision, 'allow', JSON.stringify(bare.out));
  assert.equal(decidedBy(bare), 'program-owner-grant');
  assert.equal(bare.parks, 0, 'no lane.approval enqueued for a covered pure push');

  // A push whose benign remainder alone runs the real cascade and allows.
  world.latestSha = SHA_B;
  const echoed = await drivePush(`git push ${REMOTE} ${SHA_B}:${REF} 2>&1; echo EXIT $?`);
  assert.equal(echoed.out.permissionDecision, 'allow', JSON.stringify(echoed.out));
  assert.equal(decidedBy(echoed), 'program-owner-grant');
  assert.equal(echoed.parks, 0, 'no lane.approval enqueued for a covered push with a benign remainder');

  // A push whose remainder is read-only (a tail and an ls-remote).
  world.latestSha = SHA_C;
  const chained = await drivePush(`git push ${REMOTE} ${SHA_C}:${REF} 2>&1 | tail -2; git ls-remote ${REMOTE} ${REF};`);
  assert.equal(chained.out.permissionDecision, 'allow', JSON.stringify(chained.out));
  assert.equal(decidedBy(chained), 'program-owner-grant');
  assert.equal(chained.parks, 0, 'no lane.approval enqueued for a covered push chained with read-only clauses');

  // The standing grant really was spent — one use per covered push, never more.
  assert.equal(world.consumes, 3, 'exactly one standing use per covered push');

  // The anti-goal: the whole command is NEVER allowed when only the push is covered. `; rm -rf ~/x`
  // is judged on its own and its verdict stands (a park, not the covered allow).
  world.latestSha = SHA_A;
  const dangerous = await drivePush(`git push ${REMOTE} ${SHA_A}:${REF} ; rm -rf ~/x`);
  assert.equal(dangerous.out.permissionDecision, 'ask', JSON.stringify(dangerous.out));
  assert.notEqual(decidedBy(dangerous), 'program-owner-grant');
  assert.ok(dangerous.parks >= 1, 'the dangerous remainder still parks');
});

test('without a grant the same push is denied by the guard, and the cascade is never reached', async () => {
  const saved = world.grants;
  world.grants = [];
  try {
    world.latestSha = SHA_A;
    const res = await drivePush(`git push ${REMOTE} ${SHA_A}:${REF}`);
    assert.equal(res.out.permissionDecision, 'deny', JSON.stringify(res.out));
    assert.match(res.out.permissionDecisionReason, /^Owner grant required: no_matching_owner_grant\./);
    assert.equal(res.parks, 0);
    assert.equal(decidedBy(res), 'program-push-guard', 'the guard owns this denial — the cascade never ran');
  } finally {
    world.grants = saved;
  }
});

// A lint guard: this file must reach the REAL decision, never a stub.
test('the approval agent is the real module (decideApproval is not stubbed)', () => {
  assert.equal(typeof approvalAgent.decideApproval, 'function');
  assert.equal(typeof pushGuard.commandWithoutPushes, 'function');
  assert.ok(path.isAbsolute(dbPath));
});
