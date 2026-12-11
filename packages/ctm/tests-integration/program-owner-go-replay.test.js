'use strict';

// @test-inputs: ../lib/api/programs.js ../lib/api/permissions.js ../lib/storage/program-store.js ../lib/api/programs/
//   ../lib/migrations/v64-program-store.js ../lib/program/report.js ../lib/program/grants.js
//   ../lib/program/push-guard.js ../lib/program/membership.js ../lib/program/store-read.js
//   ../lib/program/transcript-recent.js ../lib/conversation-store-v2.js ../lib/remote-relay-store.js
//   ../lib/remote-submission-read-query.js ../lib/approval-hook.js ../lib/claude-approval-hook-route.js
//   ../lib/runtime-goal-api.js ../lib/env-flags.js ../../../tools/git-test-env.js

// The failure replay, end to end through the production
// wiring.
//
// THE SCENARIO. The owner gave a single go-ahead line in the EM session (the phrase used in this
// file is synthetic, never the owner's real words). The lanes had already reported READY pushes, so
// CTM could bind the go to what it had already recorded and treat that as a standing
// permission — except three production seams were missing: the
// READY report's push target was never persisted, the MCP client never forwarded `push`/`standing`,
// and the PreToolUse guard never passed the READY set or a consume seam. Production therefore stayed
// FAIL-CLOSED: every lane push was refused `no_matching_owner_grant`, the EM had to ask the owner
// again for every sha, and the owner had to keep clicking.
//
// WHAT THIS FILE PROVES. One scripted replay against the REAL modules on a temp program database —
// the report route, the program store, the grant route with the PRODUCTION owner-words evidence
// reader, and the PreToolUse hook (`permissionsApi.handleApprovalHook` → the real
// `programGuardDeny`/`decidePush`/`gitResolver`) — over real git repositories:
//
//   1. two lanes report READY pushes (report route → program_reports.push_json → listReadyPushTargets);
//   2. the EM transcript holds the owner's human row AFTER both reports;
//   3. the EM asks for two exact grants (the quote names NO sha — only the READY set binds it) and
//      one standing grant → all three reach `active` with the binding recorded;
//   4. both lanes' pushes PASS the guard (the exact grants cover them — the standing grant is NOT
//      spent while an exact grant matches);
//   5. a third READY push an hour later passes on the STANDING grant with no new owner words and
//      consumes exactly one use, recording {sha, report_id};
//   6. a push of a sha with no READY report is DENIED (standing_grant_needs_ready_report);
//   7. a force push is DENIED (force_or_bulk_push_needs_owner) — never grantable.
//
// Tier: integration. Real git children, a real file-backed program DB, the real HTTP-route handlers,
// the real approval-hook resolver. No server, no port, no `require('../db')`.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const approvalHook = require('../lib/approval-hook');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const permissionsApi = require('../lib/api/permissions');
const programsApi = require('../lib/api/programs');
const pushGuard = require('../lib/program/push-guard');
const { listReadyPushTargets } = require('../lib/program/report');

const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { createProgramStore } = require('../lib/storage/program-store');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const EM = 'sess-em';
const LANE_A = 'sess-lane-a';
const LANE_B = 'sess-lane-b';
const TOKEN = 'program-owner-go-replay-token';
const REMOTE_URL = 'https://github.com/acme/prog.git';
const REF = 'refs/heads/main';
// The example grant's owner words — a synthetic phrase, never the owner's real words. No sha, no
// remote, no ref — the ONLY thing that can bind it to a target is the READY set.
const OWNER_QUOTE = 'proceed with the push when ready';
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Program Replay Test',
  GIT_AUTHOR_EMAIL: 'program-replay@example.com',
  GIT_COMMITTER_NAME: 'Program Replay Test',
  GIT_COMMITTER_EMAIL: 'program-replay@example.com',
};
// The four flags the replay depends on, all default-ON in source; set explicitly so an inherited
// shell env can never turn the feature under test off.
const FLAG_NAMES = ['CTM_SUPER_AGENT', 'CTM_PROGRAM_GRANTS', 'CTM_PROGRAM_GO_BINDING', 'CTM_PROGRAM_STANDING_GRANTS'];

// --- fixtures --------------------------------------------------------------------------------------

// A fixture `git` call: the repo-local identity plus the sanitized env, so a leaked GIT_DIR from an
// ambient git invocation can never reach the fixture repo.
function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: {
      ...sanitizedGitEnv({ ...process.env, ...IDENTITY }),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', IDENTITY.GIT_AUTHOR_NAME]);
  git(dir, ['config', 'user.email', IDENTITY.GIT_AUTHOR_EMAIL]);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['remote', 'add', 'origin', REMOTE_URL]);
}

/** One commit, returning its full sha — the value a lane declares READY. */
function commit(dir, name, text) {
  fs.writeFileSync(path.join(dir, name), text);
  git(dir, ['add', name]);
  git(dir, ['commit', '-m', `add ${name}`]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

function jsonReq(payload, { bearer = null, sessionId = null } = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  if (bearer) req.headers.authorization = `Bearer ${bearer}`;
  if (sessionId) req.headers['x-ctm-session-id'] = sessionId;
  return req;
}

// The db module the two API modules are configured with: the program tables live on the temp
// program DB, the conversation store on its own handle, exactly as db.js routes `dbFor(<table>)`.
// `ctm_remote_submissions` resolves to the conversation handle — the table is absent there, which is
// the reader's own honest "no submissions" (`no such table` → []) rather than a swallowed failure.
function makeDbModule({ programDb, convDb, seen }) {
  const store = createProgramStore({ getCoreDb: () => programDb, flushWal: () => {} });
  return {
    dbFor(tableName) {
      const name = String(tableName || '');
      if (name === 'programs' || name.startsWith('program_')) return programDb;
      if (name === 'conversation_text_items_v2' || name === 'ctm_remote_submissions') return convDb;
      return null;
    },
    getDomainDb: () => programDb,
    programStoreMutate: (op, args) => store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
    addApprovalDecision: async (row) => { seen.ledger.push(row); return 1; },
  };
}

function seedProgram(dbModule) {
  const at = new Date().toISOString();
  const programId = dbModule.programStoreMutate('programCreate', {
    slug: 'replay-program', title: 'Owner Go Replay', emCtmSessionId: EM,
    charterJson: JSON.stringify({ goal_md: 'ship the owner go to the lanes', repos: [{ root: '/tmp/replay' }] }),
    createdAt: at,
  }).id;
  const laneA = dbModule.programStoreMutate('programLaneCreate', {
    programId, slug: 'lane-a', title: 'Lane A', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: LANE_A, machineId: 'box-1', harness: 'claude-code', createdAt: at,
  }).ticket_id;
  const laneB = dbModule.programStoreMutate('programLaneCreate', {
    programId, slug: 'lane-b', title: 'Lane B', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId: LANE_B, machineId: 'box-1', harness: 'claude-code', createdAt: at,
  }).ticket_id;
  dbModule.programStoreMutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', joinedAt: at });
  dbModule.programStoreMutate('programMemberUpsert', { ctmSessionId: LANE_A, programId, role: 'tl', ticketId: laneA, joinedAt: at });
  dbModule.programStoreMutate('programMemberUpsert', { ctmSessionId: LANE_B, programId, role: 'tl', ticketId: laneB, joinedAt: at });
  return { programId, laneA, laneB };
}

// --- the world -------------------------------------------------------------------------------------

const seen = { ledger: [], diagnostics: [], decideApproval: 0, park: 0 };
let world = null;

function buildWorld() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'program-owner-go-replay-'));
  const repoA = path.join(tmpRoot, 'repo-a');
  const repoB = path.join(tmpRoot, 'repo-b');
  initRepo(repoA);
  initRepo(repoB);
  const shaA = commit(repoA, 'a.txt', 'lane A\n');
  const shaB = commit(repoB, 'b.txt', 'lane B\n');

  const programDb = new Database(path.join(tmpRoot, 'program.db'));
  const convDb = new Database(path.join(tmpRoot, 'conversation.db'));
  ensureConversationStoreV2(convDb);

  const dbModule = makeDbModule({ programDb, convDb, seen });
  programsApi.configure({ dbModule });
  permissionsApi.configure({
    now: Date.now,
    // The lane sessions are live; nothing else about the session matters to the guard.
    findLiveSessionByAnyId: (id) => (String(id).startsWith('sess-lane-') ? { id: String(id), cwd: '', title: '', agentRole: 'worker' } : null),
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => { seen.park += 1; return 'allow'; },
    recordSessionDiagnostic: (id, kind, payload) => seen.diagnostics.push({ id, kind, payload }),
    approvalAgent: {
      decideApproval: async () => { seen.decideApproval += 1; return { decision: 'allow', decidedBy: 'auto', reason: 'auto' }; },
    },
    dbModule,
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
  });

  const { programId, laneA, laneB } = seedProgram(dbModule);
  return { tmpRoot, repoA, repoB, shaA, shaB, programDb, convDb, dbModule, programId, laneA, laneB };
}

// --- the three seams under test --------------------------------------------------------------------

/** Seam 1: the report route (runtime bearer), the same door a lane's MCP tool calls. */
async function reportReady(sessionId, push, summary, { bodySessionId } = {}) {
  const res = responseRecorder();
  await programsApi._handlers().handlePostReport(
    jsonReq({ ctm_session_id: bodySessionId, state: 'ready', summary, push }, { bearer: TOKEN, sessionId }),
    res,
  );
  return { status: res.status, body: JSON.parse(res.body || '{}') };
}

/** Seam 2: the EM's grant route, carrying the example owner grant. */
async function requestGrant(fields) {
  const res = responseRecorder();
  await programsApi._handlers().handlePostGrantRequest(
    jsonReq({ ...fields }, { bearer: TOKEN, sessionId: EM }),
    res,
    world.programId,
  );
  return { status: res.status, body: JSON.parse(res.body || '{}') };
}

/** The grantee's own SubjectAccessReview — the row (and its attestation) as the lane sees it. */
async function checkGrant(grantId, callerSessionId, target) {
  const res = responseRecorder();
  const url = new URL('http://localhost/api/programs/grants/x/check');
  url.searchParams.set('action', 'git_push');
  url.searchParams.set('target', JSON.stringify(target));
  await programsApi._handlers().handleGetGrantCheck(
    { headers: { authorization: `Bearer ${TOKEN}`, 'x-ctm-session-id': callerSessionId } },
    res,
    grantId,
    url,
  );
  return JSON.parse(res.body || '{}');
}

async function consumeGrant(grantId, callerSessionId) {
  const res = responseRecorder();
  await programsApi._handlers().handlePostGrantConsume(
    jsonReq({ result: { pushed: true } }, { bearer: TOKEN, sessionId: callerSessionId }),
    res,
    grantId,
  );
  return { status: res.status, body: JSON.parse(res.body || '{}') };
}

/** Seam 3: the Claude PreToolUse hook, through the REAL route resolver and the REAL program guard. */
async function driveHook(laneSessionId, cwd, toolName, command) {
  seen.ledger.length = 0;
  seen.diagnostics.length = 0;
  seen.decideApproval = 0;
  seen.park = 0;
  const res = responseRecorder();
  const payload = JSON.stringify({
    session_id: laneSessionId,
    cwd,
    tool_name: toolName,
    tool_input: { command },
    permission_mode: 'default',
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
  return { body: JSON.parse(res.body || '{}'), seen: { ...seen, ledger: [...seen.ledger], diagnostics: [...seen.diagnostics] } };
}

function drivePush(laneSessionId, cwd, command) {
  return driveHook(laneSessionId, cwd, 'Bash', command);
}

function hookDecision(response) {
  return (response.body && response.body.hookSpecificOutput) || {};
}

function grantRow(id) {
  return world.programDb.prepare('SELECT * FROM program_grants WHERE id = ?').get(String(id)) || null;
}

function latestReport(ticketId) {
  return world.programDb.prepare('SELECT * FROM program_reports WHERE ticket_id = ? ORDER BY id DESC LIMIT 1').get(ticketId);
}

function ownerRowCount() {
  return world.convDb.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id = ?').get(EM).n;
}

// --- the replay ------------------------------------------------------------------------------------

before(() => {
  world = buildWorld();
  // The runtime bearer and the four feature flags live for this file only, put back exactly as
  // they were found (never a module-top-level write).
  world.savedEnv = {};
  for (const key of ['CTM_TOKEN', ...FLAG_NAMES]) {
    world.savedEnv[key] = process.env[key];
  }
  process.env.CTM_TOKEN = TOKEN;
  for (const key of FLAG_NAMES) process.env[key] = '1';
});

after(() => {
  for (const [key, value] of Object.entries((world && world.savedEnv) || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (!world) return;
  world.programDb.close();
  world.convDb.close();
  fs.rmSync(world.tmpRoot, { recursive: true, force: true });
});

test('the owner\'s one go word reaches both lanes and keeps reaching them', async () => {
  assert.equal(/[0-9a-f]{7,40}/.test(OWNER_QUOTE), false, 'the owner\'s words name no sha — only the READY set can bind them');

  // --- 1. two lanes report READY pushes (report route → store → listReadyPushTargets) ------------
  // The MCP caller is header-only; the legacy body-only caller remains supported.
  const reportA = await reportReady(LANE_A, { remote_url: REMOTE_URL, ref: REF, sha: world.shaA }, 'branch ready to push');
  assert.equal(reportA.status, 200, JSON.stringify(reportA.body));
  assert.equal(reportA.body.ok, true);
  assert.equal(reportA.body.ticket_id, world.laneA);
  const reportB = await reportReady(null, { remote_url: REMOTE_URL, ref: REF, sha: world.shaB }, 'branch ready to push', { bodySessionId: LANE_B });
  assert.equal(reportB.status, 200, JSON.stringify(reportB.body));
  assert.equal(reportB.body.ok, true);
  assert.equal(reportB.body.ticket_id, world.laneB);

  // The persisted column round-trips through the ONE reader the guard uses.
  const readyA = listReadyPushTargets(world.programDb, world.programId, { laneSessionId: LANE_A });
  assert.equal(readyA.length, 1);
  assert.equal(readyA[0].sha, world.shaA);
  assert.equal(readyA[0].ref, REF);
  assert.equal(readyA[0].lane_session_id, LANE_A);
  const readyB = listReadyPushTargets(world.programDb, world.programId, { laneSessionId: LANE_B });
  assert.equal(readyB.length, 1);
  assert.equal(readyB[0].sha, world.shaB);
  assert.equal(readyB[0].lane_session_id, LANE_B);
  const rowA = latestReport(world.laneA);
  const rowB = latestReport(world.laneB);
  assert.equal(rowA.ctm_session_id, LANE_A);
  assert.equal(rowB.ctm_session_id, LANE_B);
  assert.equal(rowA.push_json, JSON.stringify({ remote_url: REMOTE_URL, ref: REF, sha: world.shaA }));
  assert.equal(rowB.push_json, JSON.stringify({ remote_url: REMOTE_URL, ref: REF, sha: world.shaB }));

  // --- 2. the owner speaks, AFTER both reports -----------------------------------------------
  const ownerAtMs = Math.max(Date.parse(rowA.at), Date.parse(rowB.at)) + 1000;
  world.convDb.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms)
      VALUES (?, ?, ?, 'user_prompt', ?, ?, 'human', 'claude', ?)`).run(
    'em-owner-go-1', EM, 'turn-owner-go-1', OWNER_QUOTE, Buffer.alloc(32, 7), ownerAtMs,
  );
  world.convDb.prepare(`INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES (?, 'em-owner-go-1', 'p-owner-go-1', 1)`).run(EM);
  assert.equal(ownerRowCount(), 1, 'exactly one owner row holds the go');

  // --- 3. the EM asks for two exact grants and one standing grant ------------------------------
  const g1 = await requestGrant({
    grantee_session_id: LANE_A, action: 'git_push',
    target: { remote_url: REMOTE_URL, ref: REF, sha: world.shaA }, quote: OWNER_QUOTE,
  });
  assert.equal(g1.status, 200, JSON.stringify(g1.body));
  assert.equal(g1.body.state, 'active', 'binds the go to lane A\'s READY report');
  const g2 = await requestGrant({
    grantee_session_id: LANE_B, action: 'git_push',
    target: { remote_url: REMOTE_URL, ref: REF, sha: world.shaB }, quote: OWNER_QUOTE,
  });
  assert.equal(g2.body.state, 'active', 'binds the go to lane B\'s READY report');
  const g3 = await requestGrant({
    action: 'git_push', target: { remote_url: REMOTE_URL, ref: REF, standing: true },
    quote: OWNER_QUOTE, standing: true,
  });
  assert.equal(g3.status, 200, JSON.stringify(g3.body));
  assert.equal(g3.body.state, 'active', 'a standing go needs no further check-in');

  // The two exact grants recorded WHICH READY report the go hung off; the standing one
  // recorded the binding and carries no sha.
  const checkA = await checkGrant(g1.body.id, LANE_A, { remote_url: REMOTE_URL, ref: REF, sha: world.shaA });
  assert.equal(checkA.valid, true);
  assert.equal(checkA.attestation.bound, 'ready_report');
  assert.equal(checkA.attestation.report_id, rowA.id);
  const checkB = await checkGrant(g2.body.id, LANE_B, { remote_url: REMOTE_URL, ref: REF, sha: world.shaB });
  assert.equal(checkB.attestation.bound, 'ready_report');
  assert.equal(checkB.attestation.report_id, rowB.id);
  const checkStanding = await checkGrant(g3.body.id, LANE_A, { remote_url: REMOTE_URL, ref: REF, standing: true });
  assert.equal(checkStanding.valid, true);
  assert.equal(checkStanding.attestation.bound, 'standing');
  assert.equal(grantRow(g3.body.id).grantee_session_id, `program:${world.programId}`, 'the standing grantee is the PROGRAM');

  // --- 4. both lanes' pushes pass the guard ---------------------------------------------------
  const pushA = await drivePush(LANE_A, world.repoA, 'git push origin main');
  assert.equal(hookDecision(pushA).permissionDecision, 'allow', JSON.stringify(pushA.body));
  assert.equal(pushA.seen.decideApproval, 0, 'a covered push asks nobody');
  assert.equal(pushA.seen.diagnostics.at(-1).payload.decidedBy, 'program-owner-grant', 'the owner grant covers the push');
  assert.equal(pushA.seen.park, 0);

  const pushB = await drivePush(LANE_B, world.repoB, 'git push origin main');
  assert.equal(hookDecision(pushB).permissionDecision, 'allow', JSON.stringify(pushB.body));

  // The exact grants covered both pushes, so the standing grant is UNTOUCHED — a standing go is only
  // spent when it is the one doing the work.
  assert.equal(Number(grantRow(g3.body.id).consumed_uses), 0, 'an exact grant wins; the standing grant is not spent');
  // The lane spends its own exact grant after a successful push.
  const consumed = await consumeGrant(g1.body.id, LANE_A);
  assert.equal(consumed.status, 200);
  assert.equal(consumed.body.consumed_uses, 1);
  assert.equal(grantRow(g1.body.id).state, 'consumed');

  // --- 6. a push of a sha with no READY report is denied --------------------------------------
  // The same remote + ref the standing grant covers, but a commit lane B never declared READY.
  git(world.repoB, ['checkout', '-q', 'main']);
  fs.writeFileSync(path.join(world.repoB, 'b2.txt'), 'never reported\n');
  git(world.repoB, ['add', 'b2.txt']);
  git(world.repoB, ['commit', '-m', 'never reported']);
  const shaUnreported = git(world.repoB, ['rev-parse', 'HEAD']).trim();
  assert.notEqual(shaUnreported, world.shaB);
  const deniedNoReport = await drivePush(LANE_B, world.repoB, 'git push origin main');
  assert.equal(hookDecision(deniedNoReport).permissionDecision, 'deny', JSON.stringify(deniedNoReport.body));
  assert.equal(deniedNoReport.seen.ledger[0].reasonCode, pushGuard.REASON.NO_READY_REPORT);
  assert.equal(
    hookDecision(deniedNoReport).permissionDecisionReason,
    pushGuard.denyMessage(pushGuard.REASON.NO_READY_REPORT),
  );
  assert.equal(Number(grantRow(g3.body.id).consumed_uses), 0, 'a refused push never spends a use');

  // --- 7. a force push is never grantable -----------------------------------------------------
  const deniedForce = await drivePush(LANE_B, world.repoB, 'git push --force origin main');
  assert.equal(hookDecision(deniedForce).permissionDecision, 'deny', JSON.stringify(deniedForce.body));
  assert.equal(deniedForce.seen.ledger[0].reasonCode, pushGuard.REASON.FORCE_OR_BULK);
  assert.equal(hookDecision(deniedForce).permissionDecisionReason, pushGuard.FORCE_DENY_TEXT);

  // --- 5. a third READY push, an hour later, on the standing grant with no new owner words -----
  const shaLater = (() => {
    fs.writeFileSync(path.join(world.repoA, 'a2.txt'), 'later work\n');
    git(world.repoA, ['add', 'a2.txt']);
    git(world.repoA, ['commit', '-m', 'later work']);
    return git(world.repoA, ['rev-parse', 'HEAD']).trim();
  })();
  // A conflicting body names another real TL: the canonical header must still update only lane A.
  const reportLater = await reportReady(LANE_A, { remote_url: REMOTE_URL, ref: REF, sha: shaLater }, 'next commit ready', { bodySessionId: LANE_B });
  assert.equal(reportLater.status, 200, JSON.stringify(reportLater.body));
  assert.equal(reportLater.body.ticket_id, world.laneA);
  const rowLater = latestReport(world.laneA);
  assert.equal(rowLater.ctm_session_id, LANE_A);
  assert.equal(rowLater.push_json, JSON.stringify({ remote_url: REMOTE_URL, ref: REF, sha: shaLater }));
  assert.equal(latestReport(world.laneB).id, rowB.id, 'the conflicting body must not append a report to lane B');
  assert.equal(listReadyPushTargets(world.programDb, world.programId, { laneSessionId: LANE_A })[0].sha, shaLater);
  assert.equal(listReadyPushTargets(world.programDb, world.programId, { laneSessionId: LANE_B })[0].sha, world.shaB);
  // "an hour later": the report's clock is moved forward, never awaited — the push below is
  // covered by the SAME owner words, with no second owner row and no new grant.
  world.programDb.prepare('UPDATE program_reports SET at = ? WHERE id = ?')
    .run(new Date(Date.parse(rowLater.at) + 60 * 60 * 1000).toISOString(), rowLater.id);
  const ownerRowsBefore = ownerRowCount();

  const pushLater = await drivePush(LANE_A, world.repoA, 'git push origin main');
  assert.equal(hookDecision(pushLater).permissionDecision, 'allow', JSON.stringify(pushLater.body));
  assert.equal(ownerRowCount(), ownerRowsBefore, 'no new owner words were needed');
  assert.equal(ownerRowsBefore, 1, 'the owner spoke exactly once');

  const standingRow = grantRow(g3.body.id);
  assert.equal(Number(standingRow.consumed_uses), 1, 'exactly one use spent');
  assert.equal(standingRow.state, 'active', 'a 20-use standing grant survives its first use');
  assert.deepEqual(JSON.parse(standingRow.result_json), { sha: shaLater, report_id: rowLater.id });

  // --- the anti-goal: no denial ever asks the OWNER to confirm in a LANE session ---------------
  // A denial routes the LANE to its EM. The owner may be named only to FORBID the
  // lane from going to them ("never ask the owner to confirm in this session") or to say the EM
  // carries it to the owner ("your EM brings it to the owner" — lib/program/push-guard.js
  // #FORCE_DENY_TEXT, and the `memda_program_report` suffix threads for a program lane) — never
  // as a directive to ask the owner here. An un-negated "ask the owner" with no EM session in it is
  // the anti-goal.
  for (const denial of [deniedNoReport, deniedForce]) {
    const reason = String(hookDecision(denial).permissionDecisionReason || '');
    for (const mention of reason.matchAll(/ask the owner/gi)) {
      const preceding = reason.slice(Math.max(0, mention.index - 6), mention.index);
      const following = reason.slice(mention.index, mention.index + 40);
      assert.ok(
        /never\s+$/i.test(preceding) || /in the EM session/i.test(following),
        `the lane is never sent to the owner in its own session: ${reason}`,
      );
    }
  }
  assert.match(
    String(hookDecision(deniedNoReport).permissionDecisionReason),
    /never ask the owner to confirm in this session/,
    'a denial routes the lane to the EM, never to the owner in the lane session',
  );
});

// --- a push that runs on another machine ------------------------------------------------------------
//
// A push that runs on ANOTHER machine (today only `mcp__memda__hub_exec`) is judged from its own
// literal text: a URL remote, a 40-hex sha source and an explicit ref. The scenario ran
// `cd /srv/project && git push origin <sha>:refs/heads/main` on a second box; the guard resolved `origin` in the
// lane's OWN local repo (a project clone), matched a project standing grant and refused
// `standing_grant_needs_ready_report` even though a ready report for the tools remote was present.

// The trap grant already EXISTED when the lane pushed (g_0123456789abcdef), so it
// is inserted directly in its active standing shape rather than requested through the owner-words door.
function insertStandingGrant(remoteUrl, { id, expiresAt = '2099-01-01T00:00:00.000Z', maxUses = 20 } = {}) {
  return world.dbModule.programStoreMutate('programGrantCreate', {
    id,
    programId: world.programId,
    granteeSessionId: `program:${world.programId}`,
    requestedBy: EM,
    action: 'git_push',
    target: { remote_url: remoteUrl, ref: REF, standing: true },
    quote: OWNER_QUOTE,
    state: 'active',
    expiresAt,
    maxUses,
  }).id;
}

test('a push that runs on another machine is judged from its literal text', async () => {
  // A fresh world: these grants/ready-reports are their own, never a spent state.
  const previousWorld = world;
  world = buildWorld();
  try {
    const toolsUrl = 'git@github.com:ExampleOrg/tools.git';
    const memdaOssUrl = 'git@github.com:ExampleOrg/memda-oss.git';

    // The lane's LOCAL cwd: a repo whose `origin` is the local-project URL — the mis-resolution the
    // scenario showed (the guard read THIS origin for a push that actually ran on box B).
    const localCwd = path.join(world.tmpRoot, 'lane-local-project');
    initRepo(localCwd);
    git(localCwd, ['remote', 'set-url', 'origin', memdaOssUrl]);
    const shaS = commit(localCwd, 's.txt', 'the push\n');

    // A READY report naming the tools remote + sha (the guard's standing path needs THIS lane's report),
    // and two active standing grants for the program: the tools one the push needs and the memda-oss one
    // the incident wrongly matched.
    assert.equal((await reportReady(LANE_A, { remote_url: toolsUrl, ref: REF, sha: shaS }, 'tools ready to push')).status, 200);
    const gTools = insertStandingGrant(toolsUrl, { id: 'g_tools_1' });
    const gOss = insertStandingGrant(memdaOssUrl, { id: 'g_oss_1' });

    // The literal URL + sha + ref is allowed, and spends exactly ONE use of the TOOLS grant.
    const allow = await driveHook(LANE_A, localCwd, 'mcp__memda__hub_exec',
      `cd /srv/project && git push ${toolsUrl} ${shaS}:${REF} 2>&1 | tail -3`);
    assert.equal(hookDecision(allow).permissionDecision, 'allow', JSON.stringify(allow.body));
    assert.equal(Number(grantRow(gTools).consumed_uses), 1, 'the tools grant is spent once');
    assert.equal(Number(grantRow(gOss).consumed_uses), 0, 'the memda-oss grant is untouched');

    // A bare `origin` is refused with the NEW reason, never the older
    // `standing_grant_needs_ready_report`, and no grant is spent.
    const deny = await driveHook(LANE_A, localCwd, 'mcp__memda__hub_exec', `cd /srv/project && git push origin ${shaS}:${REF}`);
    assert.equal(hookDecision(deny).permissionDecision, 'deny', JSON.stringify(deny.body));
    assert.equal(deny.seen.ledger[0].reasonCode, pushGuard.REASON.REMOTE_NEEDS_LITERAL);
    assert.notEqual(deny.seen.ledger[0].reasonCode, pushGuard.REASON.NO_READY_REPORT);
    assert.equal(Number(grantRow(gOss).consumed_uses), 0, 'a refused push spends no use');

    // The literal form still denies for every reason grant matching already produces.
    const otherSha = 'f'.repeat(40);
    const noReport = await driveHook(LANE_A, localCwd, 'mcp__memda__hub_exec', `git push ${toolsUrl} ${otherSha}:${REF}`);
    assert.equal(noReport.seen.ledger[0].reasonCode, pushGuard.REASON.NO_READY_REPORT, 'no report for this sha');
    const otherRef = await driveHook(LANE_A, localCwd, 'mcp__memda__hub_exec', `git push ${toolsUrl} ${shaS}:refs/heads/release`);
    assert.equal(otherRef.seen.ledger[0].reasonCode, pushGuard.REASON.NO_MATCHING_GRANT, 'another ref');
    const noGrantUrl = 'git@github.com:ExampleOrg/nothing.git';
    const noGrant = await driveHook(LANE_A, localCwd, 'mcp__memda__hub_exec', `git push ${noGrantUrl} ${shaS}:${REF}`);
    assert.equal(noGrant.seen.ledger[0].reasonCode, pushGuard.REASON.NO_MATCHING_GRANT, 'another remote, no grant');
    insertStandingGrant(noGrantUrl, { id: 'g_expired_1', expiresAt: '2000-01-01T00:00:00.000Z' });
    const expired = await driveHook(LANE_A, localCwd, 'mcp__memda__hub_exec', `git push ${noGrantUrl} ${shaS}:${REF}`);
    assert.equal(expired.seen.ledger[0].reasonCode, pushGuard.REASON.NO_MATCHING_GRANT, 'expired standing grant');
  } finally {
    if (previousWorld && previousWorld !== world) {
      previousWorld.programDb.close();
      previousWorld.convDb.close();
      fs.rmSync(previousWorld.tmpRoot, { recursive: true, force: true });
    }
  }
});
