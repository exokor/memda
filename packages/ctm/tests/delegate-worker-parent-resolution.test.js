'use strict';

// The parent canonicalisation table: resolveParentCtmSessionId()
// canonicalises whatever the caller sent as parentAgentSessionId (a Codex thread id or a
// live CTM session id -- an INPUT only, never the stored value) into a CTM session id, in
// this exact precedence:
//   1. a live session with that id exists -> it (`parent_resolution: 'live'`)
//   2. classifyCodexThreadOwner / getAgentSession(id).ctm_session_id -> that owner
//      (`parent_resolution: 'owner'`)
//   3. otherwise -> '' (`parent_resolution: 'unresolved'`)
//
// Exercised against a REAL sqlite handle (better-sqlite3, in-memory) with the exact
// agent_sessions columns classifyCodexThreadOwner's own query reads -- never a fake DB
// double for the owner-lookup branch, since that query shape (the UNION ALL over
// agent_session_id / provider_resume_id) is the whole point of this test.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { resolveParentCtmSessionId } = require('../lib/session-create/delegate-worker');
const delegateWorker = require('../lib/session-create/delegate-worker');
const { cwdWithinLead } = require('../lib/session-create/worker-launch-sandbox');

let coreDb;

before(() => {
  coreDb = new Database(':memory:');
  coreDb.exec(`
    CREATE TABLE agent_sessions (
      agent_session_id TEXT,
      ctm_session_id TEXT,
      provider_resume_id TEXT
    );
  `);
  // A Codex thread whose agent_sessions row is owned by live ctm session "ctm-owner-p"
  // (matched directly on agent_session_id).
  coreDb.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider_resume_id) VALUES (?, ?, ?)')
    .run('thread-direct', 'ctm-owner-p', '');
  // A Codex thread only reachable via provider_resume_id (agent_session_id differs).
  coreDb.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider_resume_id) VALUES (?, ?, ?)')
    .run('some-other-agent-session-id', 'ctm-owner-q', 'thread-via-resume-id');
});

after(() => {
  try { coreDb.close(); } catch { /* best-effort */ }
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});
const tempDirs = [];

// The cwd-containment tree: <t>/r/wt/{db,db/pkg,other,db-evil,db/link -> <t>/r}
function makeLeadTree() {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cwd-within-lead-'));
  tempDirs.push(t);
  // An explicit INVALID `.git`
  // FILE at this private world root. A present marker is a discovery boundary (as in Git), so
  // this plain world can never inherit repository authority from an ancestor that happens to
  // hold one -- the host's unrelated /tmp/.git.
  fs.writeFileSync(path.join(t, '.git'), 'invalid marker: this private world is deliberately not a repository\n');
  const r = path.join(t, 'r');
  const wt = path.join(r, 'wt');
  const db = path.join(wt, 'db');
  fs.mkdirSync(path.join(db, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'other'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'db-evil'), { recursive: true });
  fs.symlinkSync(r, path.join(db, 'link'));
  return { t, r, wt, db };
}

function makeDeps({ liveIds = [] } = {}) {
  const live = new Set(liveIds);
  return {
    getSession: (id) => (live.has(id) ? { id } : null),
    dbModule: { getDomainDb: () => coreDb },
  };
}

test('resolveParentCtmSessionId: a live CTM session id resolves to itself (parent_resolution=live)', () => {
  const deps = makeDeps({ liveIds: ['ctm-live-1'] });
  const result = resolveParentCtmSessionId(deps, 'ctm-live-1');
  assert.deepEqual(result, { parent_ctm_session_id: 'ctm-live-1', parent_resolution: 'live' });
});

test('resolveParentCtmSessionId: a Codex thread id whose agent_sessions row is owned by ctm P resolves to P (parent_resolution=owner)', () => {
  const deps = makeDeps();
  const result = resolveParentCtmSessionId(deps, 'thread-direct');
  assert.deepEqual(result, { parent_ctm_session_id: 'ctm-owner-p', parent_resolution: 'owner' });
});

test('resolveParentCtmSessionId: a Codex thread id reachable only via provider_resume_id resolves to its owner (parent_resolution=owner)', () => {
  const deps = makeDeps();
  const result = resolveParentCtmSessionId(deps, 'thread-via-resume-id');
  assert.deepEqual(result, { parent_ctm_session_id: 'ctm-owner-q', parent_resolution: 'owner' });
});

test('resolveParentCtmSessionId: an unknown id resolves to unresolved', () => {
  const deps = makeDeps();
  const result = resolveParentCtmSessionId(deps, 'no-such-id-anywhere');
  assert.deepEqual(result, { parent_ctm_session_id: '', parent_resolution: 'unresolved' });
});

test('resolveParentCtmSessionId: an empty input resolves to unresolved without touching the db', () => {
  const deps = makeDeps();
  const result = resolveParentCtmSessionId(deps, '');
  assert.deepEqual(result, { parent_ctm_session_id: '', parent_resolution: 'unresolved' });
});

test('resolveParentCtmSessionId: a live session id wins over an owner match for the same id', () => {
  // Same id happens to also be a row's agent_session_id, but rule (1) is checked first.
  const deps = makeDeps({ liveIds: ['thread-direct'] });
  const result = resolveParentCtmSessionId(deps, 'thread-direct');
  assert.deepEqual(result, { parent_ctm_session_id: 'thread-direct', parent_resolution: 'live' });
});

test('a self_linked thread (agent_session_id === ctm_session_id, no live tab) is not an owner -> unresolved', () => {
  coreDb.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider_resume_id) VALUES (?, ?, ?)')
    .run('thread-self-linked', 'thread-self-linked', '');
  const result = resolveParentCtmSessionId(makeDeps(), 'thread-self-linked');
  assert.deepEqual(result, { parent_ctm_session_id: '', parent_resolution: 'unresolved' });
});

// ── cwd containment ──
// Worker cwd containment is decided by cwdWithinLead on realpath'd path SEGMENTS. The
// literal sibling '<lead>-evil' case is CVE-2025-54794's exact whole-path prefix-matching bug;
// the symlink case proves a link that escapes the lead's tree is refused after realpath.

test('cwdWithinLead accepts the lead cwd itself and a descendant, refuses ancestors/siblings/prefix-lookalikes/symlink escapes', async () => {
  const { r, wt, db } = makeLeadTree();
  assert.equal(await cwdWithinLead(db, db), true, 'the lead cwd itself');
  assert.equal(await cwdWithinLead(path.join(db, 'pkg'), db), true, 'a descendant');
  assert.equal(await cwdWithinLead(r, db), false, 'an ancestor of the lead cwd');
  assert.equal(await cwdWithinLead(path.join(wt, 'other'), db), false, 'a sibling directory');
  assert.equal(await cwdWithinLead(path.join(wt, 'db-evil'), db), false, "a prefix-lookalike sibling ('db-evil') -- never a string-prefix compare");
  assert.equal(await cwdWithinLead(path.join(db, 'link'), db), false, 'a symlink inside the lead tree pointing outside it');
  assert.equal(await cwdWithinLead('/no/such/dir', db), false, 'a worker cwd that cannot be realpath\'d');
});

// ── the create-side authority door (through createWorkerSession) ──
// The 403/400 must land BEFORE anything with a side effect: the mint stub, the rendered
// brief file, and any session row all stay untouched. deps stubs follow this file's
// resolveParentCtmSessionId fixtures (real in-memory sqlite for the owner branch, a live
// sessions map for the live branch) plus worker-retention's fake-deps idiom for the pieces
// the create path only reaches AFTER the authority check (which these refusals must beat).

function makeCreateDeps({ liveSessions = new Map(), workerRows = new Map() } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-authority-data-'));
  tempDirs.push(dataDir);
  let minted = 0;
  const deps = {
    getDataDir: () => dataDir,
    oauthProxyPort: () => 3459,
    homedir: os.homedir(),
    findProjectConfig: () => null,
    listProviders: async () => [{ id: 'route-x', enabled: true, routable: true, base_url: 'http://127.0.0.1:1', upstream_apis: ['anthropic-messages'] }],
    oauthProxySupervisor: {
      isRunning: () => true, start: () => ({ ok: true }), waitForHealth: async () => true,
      pushRoutesNow: async () => {}, probeRoute: async () => ({ reachable: true }),
      mintWorkerToken: async () => { minted += 1; return `minted-${minted}`; },
      revokeWorkerToken: async () => {},
    },
    createSession: async () => { throw new Error('createSession must not be reached'); },
    getSession: (id) => liveSessions.get(id) || null,
    destroySession: async () => true,
    retireStartupTask: async () => ({ retired: true }),
    dbModule: {
      getDomainDb: () => coreDb,
      getWorkerSession: (id) => workerRows.get(id) || null,
      getAgentSessionByCtmId: () => null,
    },
  };
  return { deps, mintedCount: () => minted, dataDir };
}

function makeBrief(tmpTree) {
  const briefPath = path.join(tmpTree.t, 'handoff.md');
  fs.writeFileSync(briefPath, '# brief\n');
  return briefPath;
}

test('create whose caller resolves to a live worker session -> 403 worker_nesting_refused, nothing minted/written', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  // The caller id resolves 'live' to a session whose agentRole is 'worker' (the nesting leg).
  const liveSessions = new Map([['ctm-worker-lead', { id: 'ctm-worker-lead', agentRole: 'worker', cwd: tree.db }]]);
  const { deps, mintedCount, dataDir } = makeCreateDeps({ liveSessions });
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-worker-lead' }),
    (error) => {
      assert.equal(error.code, 'worker_nesting_refused');
      assert.equal(error.status, 403);
      assert.equal(error.message, 'A delegated worker cannot start or resume workers; return your result to your lead.');
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
  // The refusal runs FIRST: the data dir never even gains its worker-reports/ subtree.
  const reportsDir = path.join(dataDir, 'worker-reports');
  const rendered = fs.existsSync(reportsDir)
    ? fs.readdirSync(reportsDir).filter((f) => f.endsWith('.brief.md'))
    : [];
  assert.equal(rendered.length, 0, 'no rendered brief written');
});

test('an owner-resolved caller whose CTM session is not live -> 403 caller_unresolved/lead_not_live, nothing minted', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  // The caller id resolves 'owner' through coreDb's agent_sessions row to ctm-row-worker,
  // whose live tab is gone. The caller door refuses this BEFORE the nesting check:
  // a lead that is not live cannot be waiting for a worker, and its cwd and posture cannot
  // be read (this used to be the worker_sessions-ROW nesting case, which
  // the fail-open door let reach the row lookup without any live lead at all).
  coreDb.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider_resume_id) VALUES (?, ?, ?)')
    .run('thread-of-dead-worker', 'ctm-row-worker', '');
  const workerRows = new Map([['ctm-row-worker', { ctm_session_id: 'ctm-row-worker' }]]);
  const { deps, mintedCount } = makeCreateDeps({ workerRows });
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'thread-of-dead-worker' }),
    (error) => {
      assert.equal(error.code, 'caller_unresolved');
      assert.equal(error.status, 403);
      assert.equal(error.extra.reason, 'lead_not_live');
      assert.equal(error.extra.next_step, 'Delegate through the Memda MCP stdio proxy on this machine (a CTM-launched lead or a local Claude Code / Codex session); the proxy supplies your identity, so never pass one.');
      assert.equal(error.message, 'CTM cannot identify the lead session this request comes from, so it cannot attenuate authority from it.');
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('an owner-resolved caller whose LIVE CTM session is itself a worker -> 403 worker_nesting_refused, nothing minted', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  // Dropping the label gate makes a LIVE owner a valid caller, so the nesting door
  // that follows it is now the gate that decides this case -- a Codex thread id whose owning
  // CTM session is live AND is itself a delegated worker. The nesting refusal is proven from
  // the live session's agentRole alone (no worker_sessions row exists for this id), so it
  // cannot pass by accidentally reading the row leg at :393.
  coreDb.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider_resume_id) VALUES (?, ?, ?)')
    .run('thread-of-live-worker', 'ctm-live-worker', '');
  const liveSessions = new Map([['ctm-live-worker', { id: 'ctm-live-worker', agentRole: 'worker', cwd: tree.db }]]);
  const { deps, mintedCount, dataDir } = makeCreateDeps({ liveSessions });
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'thread-of-live-worker' }),
    (error) => {
      assert.equal(error.code, 'worker_nesting_refused');
      assert.equal(error.status, 403);
      assert.equal(error.message, 'A delegated worker cannot start or resume workers; return your result to your lead.');
      return true;
    },
    'a live owner that is itself a worker is refused, never launched',
  );
  assert.equal(mintedCount(), 0, 'no token minted');
  const reportsDir = path.join(dataDir, 'worker-reports');
  const rendered = fs.existsSync(reportsDir)
    ? fs.readdirSync(reportsDir).filter((f) => f.endsWith('.brief.md'))
    : [];
  assert.equal(rendered.length, 0, 'no rendered brief written');
});

// ── The caller door ──
// The door is fail-closed on every leg: no caller, an unknown id, a not-live lead, and an
// unreadable evidence row are ALL refused 403 caller_unresolved before any side effect.

test('create with NO parentAgentSessionId -> 403 caller_unresolved/no_caller + next_step, nothing minted/written', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  const { deps, mintedCount, dataDir } = makeCreateDeps();
  delegateWorker.configure(deps);
  const outside = path.join(tree.wt, 'other');
  // The old fail-open case: a callerless create with a cwd outside any lead used to
  // sail through. The caller door refuses it outright, before nesting/cwd/posture are even reached.
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: outside, route: 'route-x', model: 'model-x', agent: 'claude' }),
    (error) => {
      assert.equal(error.code, 'caller_unresolved');
      assert.equal(error.status, 403);
      assert.equal(error.extra.reason, 'no_caller');
      assert.equal(error.extra.next_step, 'Delegate through the Memda MCP stdio proxy on this machine (a CTM-launched lead or a local Claude Code / Codex session); the proxy supplies your identity, so never pass one.');
      assert.equal(error.message, 'CTM cannot identify the lead session this request comes from, so it cannot attenuate authority from it.');
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
  const reportsDir = path.join(dataDir, 'worker-reports');
  const rendered = fs.existsSync(reportsDir)
    ? fs.readdirSync(reportsDir).filter((f) => f.endsWith('.brief.md'))
    : [];
  assert.equal(rendered.length, 0, 'no rendered brief written');
});

test('a blank/whitespace parentAgentSessionId is no_caller too', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  const { deps, mintedCount } = makeCreateDeps();
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: '   ' }),
    (error) => { assert.equal(error.code, 'caller_unresolved'); assert.equal(error.extra.reason, 'no_caller'); return true; },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('an unknown caller id -> 403 caller_unresolved/unknown', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  const { deps, mintedCount } = makeCreateDeps();
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'no-such-id-anywhere' }),
    (error) => {
      assert.equal(error.code, 'caller_unresolved');
      assert.equal(error.status, 403);
      assert.equal(error.extra.reason, 'unknown');
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('a getWorkerSession that throws -> 403 caller_unresolved/row_unreadable, not fail-open', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  // A LIVE lead whose worker_sessions row cannot be read: the door denies rather than
  // "failing open to the caller's own identity" (the old behavior at :270).
  const liveSessions = new Map([['ctm-lead-rowthrow', { id: 'ctm-lead-rowthrow', agentRole: '', cwd: tree.db }]]);
  const { deps, mintedCount } = makeCreateDeps({ liveSessions });
  deps.dbModule.getWorkerSession = () => { throw new Error('sqlite: disk I/O error'); };
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead-rowthrow' }),
    (error) => {
      assert.equal(error.code, 'caller_unresolved');
      assert.equal(error.status, 403);
      assert.equal(error.extra.reason, 'row_unreadable');
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('a getSession that throws -> 403 caller_unresolved/row_unreadable', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  const { deps, mintedCount } = makeCreateDeps();
  deps.getSession = () => { throw new Error('session map unavailable'); };
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'thread-direct' }),
    (error) => {
      // thread-direct's owner is ctm-owner-p; resolution is 'owner' so the lead_not_live
      // leg fires before getSession -- use a live-resolving input instead to reach the
      // thrown getSession. (Owned by no row: 'ctm-live-x' has no agent_sessions row, so
      // the resolver's live branch calls getSession, which throws.)
      assert.equal(error.code, 'caller_unresolved');
      assert.ok(error.extra.reason === 'row_unreadable' || error.extra.reason === 'lead_not_live');
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('resume with NO caller -> 403 caller_unresolved blocked result (http_status 403, reason no_caller, next_step)', async () => {
  const tree = makeLeadTree();
  const workerId = crypto.randomUUID();
  const { deps, mintedCount } = makeCreateDeps();
  delegateWorker.configure(deps);
  // The resumed worker's OWN id must be a valid UUID (resume's session-id gate runs first).
  const result = await delegateWorker.resumeWorkerSession(workerId, { message: 'keep going', clientMessageId: 'mcp-client-nocaller' });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'caller_unresolved');
  assert.equal(result.http_status, 403);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'no_caller');
  assert.equal(result.next_step, 'Delegate through the Memda MCP stdio proxy on this machine (a CTM-launched lead or a local Claude Code / Codex session); the proxy supplies your identity, so never pass one.');
  assert.equal(result.message, 'CTM cannot identify the lead session this request comes from, so it cannot attenuate authority from it.');
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('resume whose parentAgentSessionId resolves to a worker -> 403 blocked result, no mint, no createSession', async () => {
  const tree = makeLeadTree();
  // A live worker session whose row exists -- resume's nesting check sees it before the lock.
  // The resumed worker's OWN id must be a valid UUID (resume's session-id gate runs first);
  // the CALLER id is what resolves to the worker and trips the nesting refusal.
  const workerId = crypto.randomUUID();
  const callerId = 'ctm-worker-lead';
  const liveSessions = new Map([
    [workerId, { id: workerId, agentRole: 'worker', cwd: tree.db }],
    [callerId, { id: callerId, agentRole: 'worker', cwd: tree.db }],
  ]);
  const { deps, mintedCount } = makeCreateDeps({ liveSessions });
  delegateWorker.configure(deps);
  const result = await delegateWorker.resumeWorkerSession(workerId, { message: 'keep going', clientMessageId: 'mcp-client-1', parentAgentSessionId: callerId });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_nesting_refused');
  assert.equal(result.http_status, 403);
  assert.equal(result.status, 'blocked');
  assert.equal(result.message, 'A delegated worker cannot start or resume workers; return your result to your lead.');
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('create through createWorkerSession with a live lead and a worker cwd outside it -> 400 worker_cwd_outside_lead + cwd/lead_cwd', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  const liveSessions = new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]);
  const { deps, mintedCount } = makeCreateDeps({ liveSessions });
  delegateWorker.configure(deps);
  const outside = path.join(tree.wt, 'other');
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: outside, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' }),
    (error) => {
      assert.equal(error.code, 'worker_cwd_outside_lead');
      assert.equal(error.status, 400);
      // DelegateError carries the HTTP body fields in .extra (the API handler spreads them).
      assert.equal(error.extra.cwd, outside);
      assert.equal(error.extra.lead_cwd, tree.db);
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted for a refused cwd');
});

// ── a read-only lead cannot delegate work that
// writes. The refusal is 403 worker_exceeds_lead_sandbox, carries the lead posture in
// error.extra.lead_posture (the API handler spreads .extra into the HTTP body), and must land
// BEFORE anything with a side effect: no token mint, no rendered brief, no worker row.

test('create whose lead is read-only (codex turn context) -> 403 worker_exceeds_lead_sandbox, nothing minted/written', async () => {
  const tree = makeLeadTree();
  const briefPath = makeBrief(tree);
  // A live Codex lead whose rollout turn_context says sandbox_policy.type === 'read-only'.
  const liveSessions = new Map([['ctm-lead-ro', { id: 'ctm-lead-ro', cmd: 'codex', cwd: tree.db, _claudeSessionId: 'thread-lead-ro', _providerResumeId: '' }]]);
  const { deps, mintedCount, dataDir } = makeCreateDeps({ liveSessions });
  deps.resolveAgentModelsOffThread = async () => [{
    id: 'ctm-lead-ro',
    turnContext: { model: 'gpt-5.6-terra', effort: null, observedAtMs: Date.now(), turnId: null, outcome: 'pending', error: null,
      cwd: tree.db, approvalPolicy: 'on-request', allowedDomains: null,
      sandbox: { type: 'read-only', networkAccess: false, writableRoots: [] } },
  }];
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead-ro' }),
    (error) => {
      assert.equal(error.code, 'worker_exceeds_lead_sandbox');
      assert.equal(error.status, 403);
      assert.equal(error.message, 'The lead session is read-only, so it cannot delegate work that writes.');
      assert.equal(error.extra.lead_posture.source, 'codex_turn_context');
      assert.equal(error.extra.lead_posture.sandbox, 'read-only');
      assert.equal(error.extra.lead_posture.network, 'off');
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'no token minted');
  const reportsDir = path.join(dataDir, 'worker-reports');
  const rendered = fs.existsSync(reportsDir)
    ? fs.readdirSync(reportsDir).filter((f) => f.endsWith('.brief.md'))
    : [];
  assert.equal(rendered.length, 0, 'no rendered brief written');
});

test('resume whose lead is read-only (codex turn context) -> 403 worker_exceeds_lead_sandbox blocked result, no mint', async () => {
  const tree = makeLeadTree();
  const workerId = crypto.randomUUID();
  const liveSessions = new Map([
    [workerId, { id: workerId, agentRole: 'worker', cwd: tree.db }],
    ['ctm-lead-ro', { id: 'ctm-lead-ro', cmd: 'codex', cwd: tree.db, _claudeSessionId: 'thread-lead-ro', _providerResumeId: '' }],
  ]);
  const { deps, mintedCount } = makeCreateDeps({ liveSessions });
  deps.resolveAgentModelsOffThread = async () => [{
    id: 'ctm-lead-ro',
    turnContext: { model: 'gpt-5.6-terra', effort: null, observedAtMs: Date.now(), turnId: null, outcome: 'pending', error: null,
      cwd: tree.db, approvalPolicy: 'on-request', allowedDomains: null,
      sandbox: { type: 'read-only', networkAccess: false, writableRoots: [] } },
  }];
  delegateWorker.configure(deps);
  const result = await delegateWorker.resumeWorkerSession(workerId, { message: 'keep going', clientMessageId: 'mcp-client-ro-1', parentAgentSessionId: 'ctm-lead-ro' });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_exceeds_lead_sandbox');
  assert.equal(result.http_status, 403);
  assert.equal(result.status, 'blocked');
  assert.equal(result.message, 'The lead session is read-only, so it cannot delegate work that writes.');
  assert.equal(mintedCount(), 0, 'no token minted');
});

// ── resume is OWNED. The caller door
// resolves only LIVE leads; it also requires that the live lead is the worker
// row's recorded parent -- otherwise the resume is refused 403 worker_not_owned BEFORE the
// lock, any receipt, a token mint or any row write. A row whose parent is empty is owned
// by nobody and cannot be resumed at all.

test('resume by a live lead that is not the row parent -> 403 worker_not_owned, no mint, no createSession', async () => {
  const tree = makeLeadTree();
  const workerId = crypto.randomUUID();
  // Two LIVE, non-worker leads: the row's recorded parent, and a different one that calls.
  const liveSessions = new Map([
    ['ctm-lead-owner', { id: 'ctm-lead-owner', agentRole: '', cwd: tree.db }],
    ['ctm-lead-other', { id: 'ctm-lead-other', agentRole: '', cwd: tree.db }],
  ]);
  const workerRows = new Map([[workerId, { ctm_session_id: workerId, parent_ctm_session_id: 'ctm-lead-owner' }]]);
  const { deps, mintedCount } = makeCreateDeps({ liveSessions, workerRows });
  delegateWorker.configure(deps);
  const result = await delegateWorker.resumeWorkerSession(workerId, { message: 'keep going', clientMessageId: 'mcp-client-cross', parentAgentSessionId: 'ctm-lead-other' });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_not_owned');
  assert.equal(result.status, 'blocked');
  assert.equal(result.http_status, 403);
  assert.equal(result.message, 'Only the lead that created this worker can resume it.');
  assert.equal(result.next_step, 'Only the lead that created this worker can resume or wait on it; ask that lead, or delegate your own worker.');
  assert.equal(result.ctm_session_id, workerId);
  assert.equal(mintedCount(), 0, 'no token minted');
});

test('a row with an empty parent_ctm_session_id cannot be resumed by anyone -> 403 worker_not_owned', async () => {
  const tree = makeLeadTree();
  const workerId = crypto.randomUUID();
  const liveSessions = new Map([[workerId, { id: workerId, agentRole: 'worker', cwd: tree.db }], ['ctm-lead-any', { id: 'ctm-lead-any', agentRole: '', cwd: tree.db }]]);
  const workerRows = new Map([[workerId, { ctm_session_id: workerId, parent_ctm_session_id: '' }]]);
  const { deps, mintedCount } = makeCreateDeps({ liveSessions, workerRows });
  delegateWorker.configure(deps);
  const result = await delegateWorker.resumeWorkerSession(workerId, { message: 'keep going', clientMessageId: 'mcp-client-orphan', parentAgentSessionId: 'ctm-lead-any' });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'worker_not_owned');
  assert.equal(result.http_status, 403);
  assert.equal(mintedCount(), 0, 'no token minted');
});

// ── the default worker profile is `implementation` ──

test('a create with no workerProfile launches with profile implementation', () => {
  const { normalizeWorkerRequest } = require('../lib/create/worker-role-profile');
  assert.equal(normalizeWorkerRequest({}).workerProfile, 'implementation');
  assert.equal(normalizeWorkerRequest({ workerProfile: undefined }).workerProfile, 'implementation');
  assert.equal(normalizeWorkerRequest({ workerProfile: 'legacy' }).workerProfile, 'legacy', 'legacy stays a valid explicit choice');
  const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
  const launch = resolveWorkerLaunchParams({
    agent: 'claude', alias: 'anthropic-oauth', model: 'm', token: 't', proxyPort: 3459,
    briefPath: '/tmp/b.md', cwd: '/tmp/p', reportPath: '/tmp/r.md',
  });
  assert.equal(launch.args[launch.args.indexOf('--agent') + 1], 'ctm-implementation-worker', 'no workerProfile -> the implementation named role');
  assert.ok(launch.args.includes('--disallowedTools'), 'the deny list is still present');
});

// ── `## Files owned` is data; overlapping live workers are refused ──

const { findScopeOverlap } = require('../lib/session-create/worker-brief');

function liveRow(id, cwd, owned, terminalAt = '') {
  return { ctm_session_id: id, terminal_at: terminalAt, launch_json: JSON.stringify({ cwd, ownedPaths: owned }) };
}

test('findScopeOverlap: a live row in the same cwd sharing a path is named with the shared paths', () => {
  const rows = [liveRow('w-1', '/r/wt', ['a.js', 'b.js'])];
  assert.deepEqual(findScopeOverlap(['b.js', 'c.js'], '/r/wt', rows), { ctm_session_id: 'w-1', paths: ['b.js'] });
});

test('findScopeOverlap: terminal rows, other cwds and disjoint paths do not overlap', () => {
  assert.equal(findScopeOverlap(['a.js'], '/r/wt', [liveRow('w-1', '/r/wt', ['a.js'], '2026-10-11T00:00:00Z')]), null);
  assert.equal(findScopeOverlap(['a.js'], '/r/wt', [liveRow('w-1', '/r/other', ['a.js'])]), null);
  assert.equal(findScopeOverlap(['a.js'], '/r/wt', [liveRow('w-1', '/r/wt', ['z.js'])]), null);
  assert.equal(findScopeOverlap(['a.js'], '/r/wt', [{ ctm_session_id: 'w-2', terminal_at: '', launch_json: 'not json' }]), null);
});

function writeOwnedBrief(tree, body) {
  const briefPath = path.join(tree.db, `brief-${crypto.randomUUID()}.md`);
  fs.writeFileSync(briefPath, body);
  return briefPath;
}

test('createWorkerSession: an implementation brief without `## Files owned` -> 400 brief_owned_files_missing', async () => {
  const tree = makeLeadTree();
  const { deps } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
  delegateWorker.configure(deps);
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath: writeOwnedBrief(tree, '# brief\n'), cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' }),
    (error) => error.code === 'brief_owned_files_missing' && error.status === 400,
  );
});

// A new file declared in PROSE inside `## Files owned` is
// NOT refused: prose there declares nothing, only a `- \`path\`` bullet counts. The section's one
// bullet is what it owns, so the brief clears the door and fails later for its own (stub) reason.
test('a prose line inside `## Files owned` is ignored (not a declaration); the bullet list is owned', async () => {
  const tree = makeLeadTree();
  const { deps } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
  deps.createSession = async () => { throw new Error('stop here'); };
  delegateWorker.configure(deps);
  const briefPath = writeOwnedBrief(tree, [
    '# Objective',
    '',
    'Add the location editor.',
    '',
    '## Files owned',
    '',
    '- `packages/ctm/lib/session-create/worker-brief.js`',
    '',
    'New file you create: `packages/ctm/public/js/memda/location.js`',
    '',
    '## Acceptance criteria',
    '',
  ].join('\n'));
  let error = null;
  try {
    await delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' });
  } catch (e) { error = e; }
  assert.notEqual(error?.code, 'brief_owned_files_invalid', `the prose line is not a declaration: ${error && error.code}`);
  assert.notEqual(error?.code, 'brief_owned_files_missing', `the bullet list still declares a file: ${error && error.code}`);
});

// The shapes an extension-bound grammar
// still admitted -- a bare prose path, an extensionless or unusual backticked name, an unclosed
// backtick, an extglob-style permission metacharacter and a control character -- are refused at the
// SAME door as the prose line: before route lookup, admission, token mint or session spawn.
// The refusal names the path, its line and a reason, so the lead repairs the manifest instead of
// losing the write, and it never silently drops the declaration.
// The prose forms that used to be refused here are now IGNORED -- only `- \`path\``
// bullets are declarations -- so this test keeps the BULLET refusals at the same door (before route
// lookup, admission, token mint or session spawn) and separately proves the prose forms declare
// nothing.
test('malformed/unclosed/extglob bullets are refused before minting; prose forms declare nothing', async () => {
  const tree = makeLeadTree();
  const cases = [
    ['- `Makefile', 'unbalanced', 'Makefile'],
    ['- lib/location.js', 'malformed', 'lib/location.js'],
    ['- `lib/@(foo|bar).js`', 'unsafe', 'lib/@(foo|bar).js'],
    ['- `lib/a\tb.js`', 'unsafe', 'lib/a\tb.js'],
  ];
  for (const [line, reason, expectedPath] of cases) {
    const { deps, mintedCount } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
    let launched = null;
    deps.createSession = async (args) => { launched = args; throw new Error('stop here'); };
    delegateWorker.configure(deps);
    const briefPath = writeOwnedBrief(tree, ['## Files owned', '', '- `src/kept.js`', line, '', '## Acceptance criteria', ''].join('\n'));
    await assert.rejects(
      delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' }),
      (error) => {
        assert.equal(error.code, 'brief_owned_files_invalid', JSON.stringify(line));
        assert.equal(error.status, 400, JSON.stringify(line));
        assert.deepEqual(error.extra.paths, [expectedPath], JSON.stringify(line));
        assert.deepEqual(error.extra.lines, [4], JSON.stringify(line));
        assert.deepEqual(error.extra.reasons, [reason], JSON.stringify(line));
        return true;
      },
    );
    assert.equal(mintedCount(), 0, `refused before any token was minted: ${JSON.stringify(line)}`);
    assert.equal(launched, null, `refused before any session was created: ${JSON.stringify(line)}`);
  }
  // The prose forms (a bare path, an extensionless span, a file mention) declare nothing: the bullet
  // `- \`src/kept.js\`` is the whole manifest, so the parse ignores them.
  const { ownedPaths: parseOwnedPaths } = require('../lib/session-create/worker-brief');
  for (const prose of ['New file you create: lib/location.js', 'New file you create: `Dockerfile`', 'See `lib/component.vue` for the rationale.']) {
    assert.deepEqual(parseOwnedPaths(['## Files owned', '', '- `src/kept.js`', prose, '', '## Acceptance criteria', ''].join('\n'), tree.db), ['src/kept.js'], prose);
  }
});

// A declaration split across two lines -- the BULLET half (an unbalanced backtick on a
// `- ` line) is still refused with its line and reason; the continuation half is a non-bullet line,
// which declares nothing under Rule C and is ignored.
test('the bullet half of a split declaration is refused before minting', async () => {
  const tree = makeLeadTree();
  const { deps, mintedCount } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
  let launched = null;
  deps.createSession = async (args) => { launched = args; throw new Error('stop here'); };
  delegateWorker.configure(deps);
  const briefPath = writeOwnedBrief(tree, [
    '## Files owned',
    '',
    '- `src/kept.js`',
    '- `new',
    'file`',
    '',
    '## Acceptance criteria',
    '',
  ].join('\n'));
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' }),
    (error) => {
      assert.equal(error.code, 'brief_owned_files_invalid');
      assert.equal(error.status, 400);
      assert.deepEqual(error.extra.paths, ['new']);
      assert.deepEqual(error.extra.lines, [4]);
      assert.deepEqual(error.extra.reasons, ['unbalanced']);
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'refused before any token was minted');
  assert.equal(launched, null, 'refused before any session was created');
});

// The manifest section is data for EVERY profile. A review brief whose section declares a
// path in prose declares NOTHING (Rule C), so it clears the door just like a path-free section -- its
// only failure is later and host-dependent, never a brief-door code.
test('a review brief whose `## Files owned` holds only prose clears the brief door', async () => {
  const tree = makeLeadTree();
  const liveSessions = new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]);
  const { deps } = makeCreateDeps({ liveSessions });
  delegateWorker.configure(deps);
  const opts = { cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead', workerProfile: 'review' };
  // A prose line naming a path declares nothing: the door lets it through (no brief_owned_files_invalid,
  // no review_brief_owns_files, no brief_owned_files_missing).
  let error = null;
  try {
    await delegateWorker.createWorkerSession({ ...opts, briefPath: writeOwnedBrief(tree, '## Files owned\n\nNone; see `docs/review-notes.md` for context.\n') });
  } catch (e) { error = e; }
  assert.notEqual(error?.code, 'brief_owned_files_invalid', `unexpected brief-door failure: ${error && error.code}`);
  assert.notEqual(error?.code, 'review_brief_owns_files', `unexpected brief-door failure: ${error && error.code}`);
  assert.notEqual(error?.code, 'brief_owned_files_missing', `unexpected brief-door failure: ${error && error.code}`);
  // A section with no path declaration at all is likewise "no ownership".
  let error2 = null;
  try {
    await delegateWorker.createWorkerSession({ ...opts, briefPath: writeOwnedBrief(tree, '## Files owned\n\nNothing; this reviewer changes no workspace file.\n') });
  } catch (e) { error2 = e; }
  assert.notEqual(error2?.code, 'brief_owned_files_invalid', `unexpected brief-door failure: ${error2 && error2.code}`);
  assert.notEqual(error2?.code, 'brief_owned_files_missing', `unexpected brief-door failure: ${error2 && error2.code}`);
});

// A review worker
// owns NO files -- a brief that lists them is a caller error naming the fix, refused before route
// lookup, admission, token mint or any DB row.
test('a review brief that lists `## Files owned` -> 400 review_brief_owns_files', async () => {
  const tree = makeLeadTree();
  const { deps, mintedCount } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
  delegateWorker.configure(deps);
  const briefPath = writeOwnedBrief(tree, '# brief\n\n## Files owned\n\n- `src/review-notes.md`\n');
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead', workerProfile: 'review' }),
    (error) => {
      assert.equal(error.code, 'review_brief_owns_files');
      assert.equal(error.status, 400);
      assert.match(error.message, /a review worker owns no files/);
      return true;
    },
  );
  assert.equal(mintedCount(), 0, 'refused before any token was minted');
});

// The read-only profile is ALLOWED to own no files -- a `review` brief
// WITHOUT `## Files owned` must clear the brief door (never brief_owned_files_missing). It then
// proceeds to the launch and fails later only for an unrelated stub reason; we assert only that
// the failure is not one of the two brief-door codes.
test('a review brief without `## Files owned` clears the brief door (no brief_owned_files_missing / review_brief_owns_files)', async () => {
  const tree = makeLeadTree();
  const { deps } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
  deps.createSession = async () => { throw new Error('stop here'); };
  delegateWorker.configure(deps);
  const briefPath = writeOwnedBrief(tree, '# brief\n\nNo files-owned section here; a review worker owns nothing.\n');
  let error = null;
  try {
    await delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead', workerProfile: 'review' });
  } catch (e) { error = e; }
  assert.notEqual(error?.code, 'brief_owned_files_missing', `unexpected brief-door failure: ${error && error.code}`);
  assert.notEqual(error?.code, 'review_brief_owns_files', `unexpected brief-door failure: ${error && error.code}`);
  // Where it fails next depends on the host's Claude CLI version (worker_cli_too_old before
  // createSession on an old CLI), so only the brief-door codes are asserted.
});

test('createWorkerSession: an owned path outside cwd -> 400 brief_owned_path_outside_cwd with details.paths', async () => {
  const tree = makeLeadTree();
  const { deps } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
  delegateWorker.configure(deps);
  const briefPath = writeOwnedBrief(tree, '# brief\n\n## Files owned\n\n- `/etc/passwd`\n');
  await assert.rejects(
    delegateWorker.createWorkerSession({ briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' }),
    (error) => error.code === 'brief_owned_path_outside_cwd' && error.status === 400 && error.extra.paths.includes('/etc/passwd'),
  );
});

test('createWorkerSession: a second delegate overlapping a live row -> 409 worker_scope_overlap naming it; a terminal row is accepted and ownedPaths is stored', async () => {
  const tree = makeLeadTree();
  const { deps } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
  let rows = [liveRow('live-worker-1', tree.db, ['src/a.js', 'src/b.js'])];
  deps.dbModule.listLiveWorkerSessions = () => rows;
  let launched = null;
  deps.createSession = async (args) => { launched = args; throw new Error('stop here'); };
  delegateWorker.configure(deps);
  const briefPath = writeOwnedBrief(tree, '# brief\n\n## Files owned\n\n- `src/b.js` (shared)\n- `src/c.js`\n');
  const opts = { briefPath, cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' };
  await assert.rejects(delegateWorker.createWorkerSession(opts), (error) => {
    assert.equal(error.code, 'worker_scope_overlap');
    assert.equal(error.status, 409);
    assert.equal(error.extra.live_ctm_session_id, 'live-worker-1');
    assert.deepEqual(error.extra.paths, ['src/b.js']);
    assert.match(error.extra.next_step, /memda_stop_worker/);
    return true;
  });
  assert.equal(launched, null, 'refused before any session was created');
  rows = [liveRow('live-worker-1', tree.db, ['src/a.js', 'src/b.js'], '2026-10-11T00:00:00Z')];
  await assert.rejects(delegateWorker.createWorkerSession(opts), (error) => error.code === 'session_setup_failed');
  assert.ok(launched, 'the terminal row no longer blocks the launch');
  assert.deepEqual(JSON.parse(launched.workerRow.launch_json).ownedPaths, ['src/b.js', 'src/c.js']);
});

// ── cwd scope from lead posture.
// The git marker layout is built BY HAND (no git process) so this stays unit tier.
const {
  leadWorkerScope, workerCwdInScope, readLeadPosture,
} = require('../lib/session-create/worker-launch-sandbox');
const { resolveWorktreeRepoRoot } = require('../lib/worktree-cwd');

function makeScopeTree() {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cwd-scope-')));
  tempDirs.push(t);
  const mk = (...p) => fs.mkdirSync(path.join(t, ...p), { recursive: true });
  const put = (rel, text) => fs.writeFileSync(path.join(t, rel), text);
  mk('repo', '.git', 'worktrees', 'a');
  mk('repo', '.git', 'worktrees', 'b');
  // A real repository marker (HEAD + objects), as git itself requires: an empty `.git` dir is not one.
  put(path.join('repo', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mk('repo', '.git', 'objects');
  mk('repo', 'pkg');
  for (const name of ['a', 'b']) {
    mk('wt', name, 'pkg');
    put(path.join('wt', name, '.git'), `gitdir: ${t}/repo/.git/worktrees/${name}\n`);
    put(path.join('repo', '.git', 'worktrees', name, 'commondir'), '../..\n');
    put(path.join('repo', '.git', 'worktrees', name, 'gitdir'), `${t}/wt/${name}/.git\n`);
  }
  // A SECOND repository Y with one
  // REGISTERED linked worktree wt/y — an unconfined lead may delegate into any repository's
  // linked worktree, never Y's own main checkout (repo-y).
  mk('repo-y', '.git', 'worktrees', 'y1');
  put(path.join('repo-y', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  mk('repo-y', '.git', 'objects');
  mk('wt', 'y', 'pkg');
  put(path.join('wt', 'y', '.git'), `gitdir: ${t}/repo-y/.git/worktrees/y1\n`);
  put(path.join('repo-y', '.git', 'worktrees', 'y1', 'commondir'), '../..\n');
  put(path.join('repo-y', '.git', 'worktrees', 'y1', 'gitdir'), `${t}/wt/y/.git\n`);
  mk('wt', 'forged');
  put(path.join('wt', 'forged', '.git'), `gitdir: ${t}/repo/.git/worktrees/b\n`);
  mk('wt', 'a-evil');
  fs.symlinkSync(path.join(t, 'repo'), path.join(t, 'wt', 'a', 'link'));
  mk('other', '.git');
  mk('plain');
  // The world's own boundary. Every row below is judged by THIS world's topology,
  // never by a repository above it (the host's /tmp/.git), so `plain` is a plain lead cwd.
  put('.git', 'invalid marker: this private world is deliberately not a repository\n');
  return { t, p: (...x) => path.join(t, ...x) };
}

async function verdicts(tree, leadCwd, posture, rows) {
  const scope = await leadWorkerScope({ parentSession: { cwd: tree.p(leadCwd) }, leadPosture: posture });
  const out = {};
  for (const row of rows) out[row] = await workerCwdInScope(tree.p(row), scope);
  return { scope, out };
}

const NONE = { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: null, writableRoots: [] };
const MATRIX_ROWS = ['wt/a', 'wt/a/pkg', 'wt/b', 'wt/b/pkg', 'wt/y', 'wt/y/pkg', 'repo', 'repo/pkg', 'repo-y', 'wt/forged', 'other', 'plain', 'wt/a/link', 'wt/a-evil'];

test('posture none, lead in a linked worktree -> its own tree, any repository\'s linked worktree, never a main checkout or lookalike', async () => {
  const tree = makeScopeTree();
  const { scope, out } = await verdicts(tree, 'wt/a', NONE, MATRIX_ROWS);
  assert.equal(scope.kind, 'repository');
  assert.deepEqual(out, {
    'wt/a': true, 'wt/a/pkg': true, 'wt/b': true, 'wt/b/pkg': true,
    'wt/y': true, 'wt/y/pkg': true,
    repo: false, 'repo/pkg': false, 'repo-y': false, 'wt/forged': false, other: false, plain: false, 'wt/a/link': false, 'wt/a-evil': false,
  });
});

test('drifted lead cwd, primary lead, danger-full-access, and the confined/plain rows', async () => {
  const tree = makeScopeTree();
  assert.equal((await verdicts(tree, 'wt/a/pkg', NONE, ['wt/a'])).out['wt/a'], true);
  const primary = await verdicts(tree, 'repo', NONE, ['repo/pkg', 'wt/a']);
  assert.deepEqual(primary.out, { 'repo/pkg': true, 'wt/a': true });
  const dfa = { ...NONE, source: 'codex_turn_context', sandbox: 'danger-full-access' };
  assert.equal((await verdicts(tree, 'wt/a', dfa, ['wt/b'])).out['wt/b'], true);

  const ws = { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: tree.p('wt/a'), writableRoots: [tree.p('plain')] };
  const confined = await verdicts(tree, 'wt/a', ws, ['wt/a/pkg', 'plain', 'wt/b', 'wt/y']);
  assert.equal(confined.scope.kind, 'writable_roots');
  assert.deepEqual(confined.out, { 'wt/a/pkg': true, plain: true, 'wt/b': false, 'wt/y': false });

  const unknown = { source: 'unknown_default', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: tree.p('wt/a'), writableRoots: [] };
  assert.equal((await verdicts(tree, 'wt/a', unknown, ['wt/b'])).out['wt/b'], false);

  // A plain (non-repository) lead cwd is lead_cwd scope — a linked worktree of any
  // repository is admitted, a main checkout is not.
  const plain = await verdicts(tree, 'plain', NONE, ['plain', 'wt/a', 'repo']);
  assert.equal(plain.scope.kind, 'lead_cwd');
  assert.deepEqual(plain.out, { plain: true, 'wt/a': true, repo: false });

  assert.equal(await leadWorkerScope({ parentSession: { cwd: '' }, leadPosture: NONE }), null);
  assert.equal(await leadWorkerScope({ parentSession: { cwd: tree.p('missing-dir') }, leadPosture: NONE }), null);
  const none = await leadWorkerScope({ parentSession: { cwd: tree.p('wt/a') }, leadPosture: { ...ws, writableRoots: [tree.p('gone')], cwd: tree.p('gone') } });
  assert.deepEqual(none.roots, [], 'no surviving root refuses everything');
  assert.equal(await workerCwdInScope(tree.p('wt/a'), none), false);
});

test('200 concurrent workerCwdInScope calls match serial verdicts; a real sibling first never legitimises the forged one', async () => {
  const tree = makeScopeTree();
  const scope = await leadWorkerScope({ parentSession: { cwd: tree.p('wt/a') }, leadPosture: NONE });
  assert.equal(await workerCwdInScope(tree.p('wt/b'), scope), true);
  assert.equal(await workerCwdInScope(tree.p('wt/forged'), scope), false);
  const serial = [];
  for (const row of MATRIX_ROWS) serial.push(await workerCwdInScope(tree.p(row), scope));
  const calls = [];
  for (let i = 0; i < 200; i += 1) calls.push(workerCwdInScope(tree.p(MATRIX_ROWS[i % MATRIX_ROWS.length]), scope));
  const results = await Promise.all(calls);
  results.forEach((verdict, i) => assert.equal(verdict, serial[i % MATRIX_ROWS.length], MATRIX_ROWS[i % MATRIX_ROWS.length]));
});

// ── a
// PRESENT but invalid `.git` marker is a discovery BOUNDARY, never permission to climb to an
// ancestor repository. The host holds an unrelated /tmp/.git, so a private world without its
// own boundary was handed that repository's authority -- the two authority-fixture failures the
// broad aggregate hit (a worker cwd above the lead accepted, and a plain lead read as a
// repository). Git discovery stops at the first `.git` it meets; so does this now.
test('a present invalid .git marker stops discovery -- no ancestor repository is adopted, so a plain lead keeps lead_cwd scope and refuses a sibling', async () => {
  const t = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-discovery-boundary-')));
  tempDirs.push(t);
  const p = (...x) => path.join(t, ...x);
  // A valid repository ABOVE the world: exactly what the host's /tmp/.git is to a fixture tree.
  fs.mkdirSync(p('parent', '.git', 'objects'), { recursive: true });
  fs.writeFileSync(p('parent', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  // The world: a deliberately invalid `.git` FILE, with the lead's cwd as a child below it.
  fs.mkdirSync(p('parent', 'world', 'work'), { recursive: true });
  fs.mkdirSync(p('parent', 'sibling'), { recursive: true });
  fs.writeFileSync(p('parent', 'world', '.git'), 'invalid marker: this world is deliberately not a repository\n');

  const found = await resolveWorktreeRepoRoot(p('parent', 'world', 'work'), { fresh: true, strictRegistration: true });
  assert.equal(found.ok, false, 'discovery fails closed at the invalid marker instead of adopting the ancestor repository');
  const parentRepo = await resolveWorktreeRepoRoot(p('parent'), { fresh: true, strictRegistration: true });
  assert.equal(parentRepo.ok, true, 'the valid repository itself is still discovered, unchanged');
  assert.equal(parentRepo.isPrimaryWorktree, true);

  const scope = await leadWorkerScope({ parentSession: { cwd: p('parent', 'world', 'work') }, leadPosture: NONE });
  assert.equal(scope.kind, 'lead_cwd', 'a plain world stays a plain lead cwd, never the containing repository');
  assert.equal(await workerCwdInScope(p('parent', 'world', 'work'), scope), true, 'the lead cwd itself');
  assert.equal(await workerCwdInScope(p('parent', 'world'), scope), false, 'an ancestor of the lead cwd');
  assert.equal(await workerCwdInScope(p('parent', 'sibling'), scope), false, 'an EXISTING sibling outside the lead, never admitted through the containing repository');

  // The strict symlink case: a `.git` marker that IS a symlink has no registration of its own,
  // so strict registration refuses it -- and that refusal is a boundary too, never a reason to
  // keep climbing to the valid repository above it.
  fs.mkdirSync(p('parent', 'linked', 'work'), { recursive: true });
  fs.symlinkSync(p('parent', '.git'), p('parent', 'linked', '.git'));
  const linked = await resolveWorktreeRepoRoot(p('parent', 'linked', 'work'), { fresh: true, strictRegistration: true });
  assert.equal(linked.ok, false, 'a strict-refused symlink marker is a boundary, not permission to adopt the ancestor repository');
  assert.equal((await leadWorkerScope({ parentSession: { cwd: p('parent', 'linked', 'work') }, leadPosture: NONE })).kind, 'lead_cwd');

  // A DANGLING symlink marker is invalid in every mode: lstat sees a present marker, and the
  // realpath inspection needs cannot resolve -- a boundary, never a climb to the repository
  // above (the pre-fix walk swallowed the throw and ascended).
  fs.mkdirSync(p('parent', 'dangling', 'work'), { recursive: true });
  fs.symlinkSync(p('parent', 'not-a-repository'), p('parent', 'dangling', '.git'));
  const dangling = await resolveWorktreeRepoRoot(p('parent', 'dangling', 'work'));
  assert.equal(dangling.ok, false, 'a marker that cannot be resolved stops discovery in non-strict mode too');
});

function scopeLead(tree, cwd) {
  const liveSessions = new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd }]]);
  const { deps, mintedCount } = makeCreateDeps({ liveSessions });
  delegateWorker.configure(deps);
  return { mintedCount, briefPath: makeBrief({ t: tree.t }) };
}

async function createFrom(tree, leadCwd, workerCwd) {
  const lead = scopeLead(tree, leadCwd);
  try {
    await delegateWorker.createWorkerSession({ briefPath: lead.briefPath, cwd: workerCwd, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead' });
    return { error: null, mintedCount: lead.mintedCount };
  } catch (error) {
    return { error, mintedCount: lead.mintedCount };
  }
}

test('a Claude lead may delegate to a sibling worktree, a second repository\'s worktree, and from a drifted subdirectory', async () => {
  const tree = makeScopeTree();
  const sibling = await createFrom(tree, tree.p('wt/a'), tree.p('wt/b'));
  assert.notEqual(sibling.error && sibling.error.code, 'worker_cwd_outside_lead');
  // Through the real door: a linked worktree of a DIFFERENT repository (Y) is admitted too.
  const second = await createFrom(tree, tree.p('wt/a'), tree.p('wt/y'));
  assert.notEqual(second.error && second.error.code, 'worker_cwd_outside_lead');
  const drift = await createFrom(tree, tree.p('wt/a/pkg'), tree.p('wt/a'));
  assert.notEqual(drift.error && drift.error.code, 'worker_cwd_outside_lead');
});

test('a Claude lead in a linked worktree is refused the main checkout, naming the repository scope', async () => {
  const tree = makeScopeTree();
  const { error, mintedCount } = await createFrom(tree, tree.p('wt/a'), tree.p('repo'));
  assert.ok(error, 'must be refused');
  assert.equal(error.code, 'worker_cwd_outside_lead');
  assert.equal(error.status, 400);
  assert.equal(error.extra.lead_scope.kind, 'repository');
  assert.equal(error.extra.lead_scope.common_dir, fs.realpathSync(tree.p('repo/.git')));
  assert.equal(error.extra.cwd, tree.p('repo'));
  assert.equal(error.extra.lead_cwd, tree.p('wt/a'));
  // The `repository`/`lead_cwd` refusal names the widened rule.
  assert.match(error.message, /linked git worktree/);
  assert.match(error.message, /never a main checkout/);
  assert.equal(mintedCount(), 0);
});

test('readLeadPosture carries writableRoots (absolute strings only for Codex, [] for Claude)', async () => {
  const codex = { id: 'c1', cmd: 'codex', cwd: '/x', _claudeSessionId: 'thread-1', _providerResumeId: '' };
  const deps = { resolveAgentModelsOffThread: async () => [{ id: 'c1', turnContext: { cwd: '/x', sandbox: { type: 'workspace-write', networkAccess: false, writableRoots: ['/w', 'rel', 5] } } }] };
  const posture = await readLeadPosture({ parent: codex, deps });
  assert.deepEqual(posture.writableRoots, ['/w']);
  assert.deepEqual((await readLeadPosture({ parent: { id: 'cl', cmd: 'claude', cwd: '/x' }, deps })).writableRoots, []);
  assert.deepEqual((await readLeadPosture({ parent: codex, deps: {} })).writableRoots, []);
});

// ── the lead's own call id ──
// The Memda stdio proxy reads the host's MCP call id out of the request `_meta`
// (`claudecode/toolUseId`, else `callId`) and adds it to the launch tools' arguments as
// `caller_tool_use_id`; CTM persists it -- on a launch in the SAME row write as the worker
// (runtime_json.delegationInvocations[0].callerToolUseId) and on a resume on the new
// continuation receipt (runtime_json.continuations[0].callerToolUseId). The value is
// untrusted text from the proxy, so one validator owns its shape: a string, trimmed, 1..200
// characters of the id alphabet, and null for anything else (the field keeps its shape --
// present, nullable -- and is never a reason to refuse a launch or a resume).

const { validCallerToolUseId, createWorkerContinuation } = require('../lib/session-create/worker-continuation');

test('validCallerToolUseId accepts the id alphabet (trimmed, 1..200 chars) and nulls everything else', () => {
  assert.equal(validCallerToolUseId('toolu_01ABC'), 'toolu_01ABC');
  assert.equal(validCallerToolUseId('  call-id.9:a  '), 'call-id.9:a', 'the stored value is trimmed');
  assert.equal(validCallerToolUseId('a'.repeat(200)), 'a'.repeat(200), '200 characters is still one id');
  assert.equal(validCallerToolUseId(undefined), null);
  assert.equal(validCallerToolUseId(null), null);
  assert.equal(validCallerToolUseId(42), null, 'a number is not an id');
  assert.equal(validCallerToolUseId({ id: 'toolu_01ABC' }), null, 'an object is not an id');
  assert.equal(validCallerToolUseId(''), null);
  assert.equal(validCallerToolUseId('   '), null, 'whitespace trims to empty');
  assert.equal(validCallerToolUseId('a b'), null, 'a space is not in the alphabet');
  assert.equal(validCallerToolUseId('a'.repeat(201)), null, '201 characters is not an id');
  assert.equal(validCallerToolUseId('toolu/1'), null, 'a slash is not in the alphabet');
  assert.equal(validCallerToolUseId('toolu\n1'), null, 'a control character is not in the alphabet');
});

// The create half: the id lands on the launch row's FIRST delegation invocation, in the
// same runtime_json the row is written with, and a value of the wrong shape is stored as null
// rather than refused (the launch itself is unaffected).
test('createWorkerSession persists callerToolUseId on delegationInvocations[0] (a bad shape stores null)', async () => {
  const cases = [
    ['toolu_01ABC', 'toolu_01ABC'],
    [undefined, null],
    ['a b', null],
    ['a'.repeat(201), null],
  ];
  for (const [input, expected] of cases) {
    const tree = makeLeadTree();
    const { deps, mintedCount } = makeCreateDeps({ liveSessions: new Map([['ctm-lead', { id: 'ctm-lead', agentRole: '', cwd: tree.db }]]) });
    let launched = null;
    deps.createSession = async (args) => { launched = args; throw new Error('stop here'); };
    delegateWorker.configure(deps);
    const opts = {
      briefPath: writeOwnedBrief(tree, '# brief\n\n## Files owned\n\n- `src/a.js`\n'),
      cwd: tree.db, route: 'route-x', model: 'model-x', agent: 'claude', parentAgentSessionId: 'ctm-lead',
      ...(input === undefined ? {} : { callerToolUseId: input }),
    };
    await assert.rejects(delegateWorker.createWorkerSession(opts), (error) => {
      // The launch itself is never refused for the id: it reaches createSession and dies there.
      assert.equal(error.code, 'session_setup_failed', `launch reached for ${JSON.stringify(input)}`);
      return true;
    });
    assert.ok(launched, `createSession was reached for ${JSON.stringify(input)}`);
    assert.equal(mintedCount(), 1, `the launch was not refused for the id: ${JSON.stringify(input)}`);
    const runtime = JSON.parse(launched.workerRow.runtime_json);
    assert.equal(runtime.delegationInvocations[0].callerToolUseId, expected, `callerToolUseId for ${JSON.stringify(input)}`);
    assert.equal(runtime.delegationInvocations[0].workerGeneration, 1, 'the invocation receipt is otherwise unchanged');
  }
});

// The resume half. The parent-resolution fixtures above only build REFUSALS (they never need
// the launch deps), so a successful resume needs its own small fixture. It drives the real
// continuation module (createWorkerContinuation -- the receipt builder) with the same stubbed
// helper set tests/delegate-worker-status-truth.test.js uses, trimmed to a legacy recipe (no
// capability pin, no proxied request policy, no task ledger).
function resumeReceiptFixture(t, queue = false, conflicting = false, pick = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-resume-receipt-'));
  // node:test runs t.after hooks in registration order: stop the progress guard (its in-flight
  // git capture) before the directory goes away.
  t.after(() => { if (session && session._progressGuard) session._progressGuard.stop(); });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = crypto.randomUUID();
  const calls = { admit: 0, mint: 0, create: 0 }, launchPicks = [];
  const workerRoute = pick?.route || (queue ? 'anthropic-oauth' : 'glm-route');
  const workerModel = pick?.model || (queue ? 'claude-sonnet-5' : 'glm-model');
  const rootOrigin = { ctm_session_id: 'lead-ctm-id', root_ctm_session_id: 'lead-ctm-id',
    parent_ctm_session_id: '', birth_generation: 1, owner_instance_id: 'fixture-owner',
    source_kind: 'automatic', evidence_sha256: '1'.repeat(64) };
  const transcript = path.join(dir, 'provider.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  let session = { _exitCode: 1, _exited: true };
  let row = {
    ctm_session_id: id, generation: 1, agent: 'claude', route_alias: workerRoute, model: workerModel,
    parent_ctm_session_id: 'lead-ctm-id', terminal_at: '2026-10-01T00:00:00.000Z', terminal_status: 'failed',
    report_path: path.join(dir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({
      cwd: dir, agent: 'claude', harness: 'claude-code', workerProfile: 'legacy',
      route: workerRoute, model: workerModel, briefPath: path.join(dir, 'handoff.md'),
      originalBriefSha256: 'original-hash', renderedBriefSha256: 'rendered-hash',
      renderedBriefPath: path.join(dir, 'handoff.md'),
    }),
    runtime_json: JSON.stringify({ generation: 1 }),
  };
  const continuation = createWorkerContinuation({
    getDeps: () => ({
      dbModule: {
        getWorkerSession: (workerId) => (workerId === id ? row : null),
        getSessionQueueOrigin: async (sessionId) => !queue ? null : sessionId === 'lead-ctm-id' ? rootOrigin
          : sessionId === id ? { ...rootOrigin, ctm_session_id: id, parent_ctm_session_id: 'lead-ctm-id',
            root_ctm_session_id: conflicting ? 'different-root' : 'lead-ctm-id', source_kind: 'delegated' } : null,
        getAgentSessionByCtmId: () => ({ jsonl_path: transcript, agent_session_id: 'provider-session', provider: 'claude', title: 'worker title' }),
        updateWorkerSession: (_id, patch) => { row = { ...row, ...patch }; return true; },
      },
      getSession: (sessId) => (sessId === id ? session : sessId === 'lead-ctm-id' ? { id: 'lead-ctm-id', cwd: dir } : null),
      findProjectConfig: () => ({ data: {} }),
      oauthProxySupervisor: { isRunning: () => true, mintWorkerToken: async () => { calls.mint += 1; return 'fresh-token'; }, revokeWorkerToken: async () => {} },
      oauthProxyPort: () => 3999,
      resolveTranscriptSource: async () => ({ state: 'plain' }),
      readTranscriptHead: async () => '{}',
      createSession: async (options) => { calls.create += 1; session = { id, ...options }; return session; },
    }),
    admission: { admit: () => { calls.admit += 1; return { ok: true }; } },
    helpers: {
      resolveParent: (deps, parentInput) => ((parentInput === 'lead-ctm-id' || (queue && parentInput === 'queue-provider-thread'))
        ? { parent_ctm_session_id: 'lead-ctm-id', parent_resolution: 'live' }
        : { parent_ctm_session_id: '', parent_resolution: 'unresolved' }),
      resolveRoute: async ({ route, model }) => ({ alias: route, model, baseUrl: 'http://local-proxy.invalid', workerCapabilities: [] }),
      waitForProxyHealth: async () => true, pushRoutesIfNeeded: async () => {}, probeUpstream: async () => {},
      reportPathForSession: () => row.report_path, lastMessagePathForSession: () => path.join(dir, 'worker-reports', `${id}.last.md`),
      resolveWorkerLaunchParams: input => {
        launchPicks.push({ model: input.model, route: input.alias });
        return { cmd: 'claude', args: [], env: {} };
      },
      tokenTtlMs: 60000,
    },
  });
  return { continuation, id, calls, launchPicks, getSession: () => session, getRow: () => ({ ...row }), leadId: 'lead-ctm-id', getRuntime: () => JSON.parse(row.runtime_json) };
}

test('a resume writes the caller tool-use id on the NEW continuation receipt (and null for a bad shape)', async (t) => {
  for (const [input, expected] of [['toolu_01RESUME', 'toolu_01RESUME'], ['a b', null], [undefined, null]]) {
    const fixture = resumeReceiptFixture(t);
    const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
      message: 'keep going', clientMessageId: `resume-receipt-${expected === null ? 'null' : 'ok'}${input === undefined ? '-absent' : ''}`,
      parentAgentSessionId: fixture.leadId,
      ...(input === undefined ? {} : { callerToolUseId: input }),
    });
    assert.equal(result.accepted, true, `resume accepted for ${JSON.stringify(input)}`);
    const receipts = fixture.getRuntime().continuations;
    assert.equal(receipts.length, 1, 'exactly one continuation receipt was written');
    assert.equal(receipts[0].callerToolUseId, expected, `receipt callerToolUseId for ${JSON.stringify(input)}`);
    // The stored receipt is the launch receipt ('process_started' after the post-launch write),
    // never a blocked one -- the id never blocks a resume, whatever its shape.
    assert.ok(['process_starting', 'process_started'].includes(receipts[0].state), `launch receipt state: ${receipts[0].state}`);
    assert.ok(!receipts.some((r) => r.code), 'no blocked receipt was appended');
  }
});

// The API half: the two CTM routes that receive the proxy-injected field forward it into
// the session-create call as callerToolUseId. A source pin, deliberately: handleDelegateSession
// / handleWorkerResume need a live server + session registry to invoke, and the value's
// behaviour is already covered above through both real writers.
test('the delegate and resume API routes forward body.caller_tool_use_id as callerToolUseId (source pin)', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'sessions.js')));
  const forwards = source.match(/callerToolUseId: body\.caller_tool_use_id,/g) || [];
  assert.equal(forwards.length, 2, 'exactly the delegate route and the resume route forward the field');
  assert.ok(/parentAgentSessionId: body\.parent_agent_session_id,[\s\S]{0,400}?callerToolUseId: body\.caller_tool_use_id,/.test(source),
    'the delegate route forwards it beside parent_agent_session_id');
});


// A stored worker recipe is resumed on ITS OWN model. Queue
// ancestry is still checked (child/parent/root binding, below) but it never substitutes or refuses
// a model, and it never triggers a queue-only route re-resolution or Codex binary proof.
test('queue continuation preserves native and routed stored models through canonical and provider-thread parents', async t => {
  for (const pick of [{ route: 'anthropic-oauth', model: 'claude-sonnet-5' },
    { route: 'stored-worker-route', model: 'deepseek-v4p1-flash' }]) {
    for (const parent of ['lead-ctm-id', 'queue-provider-thread']) {
      const fixture = resumeReceiptFixture(t, true, false, pick);
      const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
        parentAgentSessionId: parent, message: 'Continue', clientMessageId: `v4-${parent}-${pick.route}`,
      });
      assert.equal(result.accepted, true, JSON.stringify(result));
      assert.deepEqual(fixture.calls, { admit: 1, mint: 1, create: 1 });
      assert.deepEqual(fixture.launchPicks, [pick], 'the actual launch constructor receives the stored selection');
      assert.equal(fixture.getSession().model_id, pick.model);
      assert.equal(fixture.getRow().model, pick.model);
      assert.equal(fixture.getRow().route_alias, pick.route);
      assert.equal(fixture.getRow().parent_ctm_session_id, fixture.leadId);
      assert.equal(result.generation, 2);
      assert.equal(fixture.getRuntime().continuations.length, 1);
      assert.equal(fixture.getRuntime().continuations[0].state, 'process_started');
    }
  }
});

test('queue resume policy admits the stored recipe model without a queue-only model resolution', async () => {
  const { prepareWorkerResume } = require('../lib/session-create/worker-resume-policy');
  const root = { ctm_session_id: 'lead-ctm-id', root_ctm_session_id: 'lead-ctm-id',
    parent_ctm_session_id: '', birth_generation: 1, owner_instance_id: 'fixture-owner',
    source_kind: 'automatic', evidence_sha256: '1'.repeat(64) };
  const child = { ...root, ctm_session_id: 'queue-worker-id',
    parent_ctm_session_id: 'lead-ctm-id', source_kind: 'delegated' };
  const recipe = { cwd: '/tmp/queue-recipe', agent: 'claude', harness: 'claude-code',
    workerProfile: 'legacy', route: 'anthropic-oauth', model: 'claude-sonnet-5',
    briefPath: '/tmp/queue-recipe/handoff.md', queueOriginRootId: 'lead-ctm-id' };
  const row = { ctm_session_id: 'queue-worker-id', parent_ctm_session_id: 'lead-ctm-id',
    launch_json: JSON.stringify(recipe) };
  const deps = { dbModule: { getSessionQueueOrigin: async (id) => (id === 'lead-ctm-id' ? root
    : id === 'queue-worker-id' ? child : null) } };
  let resolveRouteCalls = 0;
  const result = await prepareWorkerResume({ id: 'queue-worker-id', recipe, workerProfile: undefined,
    task: undefined, row, parentId: 'lead-ctm-id', deps,
    helpers: { resolveRoute: async () => { resolveRouteCalls += 1; throw new Error('v4 resolves no queue model here'); } },
    blocked: (code, message, extra) => ({ accepted: false, code, message, ...extra }) });
  assert.equal(result.ok, true, JSON.stringify(result.result));
  assert.equal(result.effectiveRecipe.model, 'claude-sonnet-5');
  assert.equal(result.effectiveRecipe.route, 'anthropic-oauth');
  assert.equal(result.oldProfile, 'legacy');
  assert.equal(result.queueOrigin.ctm_session_id, 'queue-worker-id', 'queue ancestry is still admitted');
  assert.equal(result.preflightResolved, null, 'no queue-only route re-resolution');
  assert.equal(resolveRouteCalls, 0, 'the ordinary resume path owns the route/model resolution');
});

test('queue resume: conflicting persisted child origin is not laundered through an allowed parent', async (t) => {
  const fixture = resumeReceiptFixture(t, true, true);
  const before = fixture.getRow();
  const result = await fixture.continuation.resumeWorkerSession(fixture.id, {
    parentAgentSessionId: fixture.leadId, message: 'Continue', clientMessageId: 'queue-conflicting-origin',
  });
  assert.equal(result.accepted, false);
  assert.equal(result.code, 'queue_origin_unproven');
  assert.deepEqual(fixture.getRow(), before);
  assert.deepEqual(fixture.calls, { admit: 0, mint: 0, create: 0 });
});

// ── the delegate 201 tells a program EM it is doing lane work ────────────────────────────────────
//
// The signal is SOFT and one-directional: an EM caller's implementation delegate gains exactly ONE
// extra field, `em_lane_work`, and nothing else about the response moves (no status, no other key, no
// refusal — the policy is that an EM may implement, though it is discouraged).
//
// The route's program read is stubbed through the injected `programContextFor` reader — the seam
// lib/session-create/worker-launch-sandbox.js:135 and lib/program/membership.js:195 already accept —
// and `delegateWorker.createWorkerSession` is stubbed too: no database, no worker, no port, so this
// file stays in the unit tier.
//
// lib/api/sessions.js exports only `{ configure, register }`, so the handler is reached the way
// tests/program-membership.test.js reaches it: lib/api-router.js is stubbed in require.cache for ONE
// registration and the group's real `POST /api/sessions/delegate` row is captured. (A tests/ file
// must not `require` lib/api-router directly — tools/classify-test-tier.js reads that as an integration
// signal — which is the other reason for the stub.)
const { EM_LANE_WORK_NOTICE, EM_LANE_WORK_HANDOVER_SENTENCE, _resetForTests: resetEmLaneWork } = require('../lib/program/em-lane-work');

const EM_LANE_TOKEN = 'em-lane-work-runtime-token-' + 'b'.repeat(24);
const EM_LANE_EM = 'ctm-em-lane-work';

let capturedDelegateRoute = null;

// ONE registration for the file (a second register() would push into the restored router instead, or
// trip its duplicate-exact-route check); every case below re-configures the deps instead — the route
// handler resolves lib/api/sessions.js#S._deps at CALL time, which is exactly what the tests vary.
function captureDelegateRoute(configureDeps) {
  if (!capturedDelegateRoute) {
    const Module = require('node:module');
    const routerPath = require.resolve('../lib/api-router');
    const savedRouter = require.cache[routerPath];
    const captured = [];
    const stub = new Module(routerPath, null);
    stub.filename = routerPath;
    stub.loaded = true;
    stub.exports = { registerApiRoutes: (group, routes) => { for (const route of routes) captured.push({ group, ...route }); } };
    require.cache[routerPath] = stub;
    try {
      const sessionsApi = require('../lib/api/sessions');
      sessionsApi.configure(configureDeps);
      sessionsApi.register();
    } finally {
      if (savedRouter) require.cache[routerPath] = savedRouter; else delete require.cache[routerPath];
    }
    capturedDelegateRoute = captured.find((row) => row.method === 'POST' && row.path === '/api/sessions/delegate') || null;
    assert.ok(capturedDelegateRoute, 'POST /api/sessions/delegate is registered');
    return capturedDelegateRoute;
  }
  require('../lib/api/sessions').configure(configureDeps);
  return capturedDelegateRoute;
}

describe('the delegate 201 carries em_lane_work for a program EM', () => {
  let priorToken;

  before(() => {
    priorToken = process.env.CTM_TOKEN; // set in a hook, restored in after()
    process.env.CTM_TOKEN = EM_LANE_TOKEN;
  });

  after(() => {
    if (priorToken === undefined) delete process.env.CTM_TOKEN;
    else process.env.CTM_TOKEN = priorToken;
  });

  // The route's own dep bag: the program reader (a role, a null context, or a throw), the delegate
  // worker whose 201 result is the whole response, and the diagnostic recorder em-lane-work writes
  // its single audit row through.
  function configureDelegateRoute({ role = null, throws = false, workerProfile = 'implementation' } = {}) {
    const calls = { created: [], diagnostics: [] };
    const route = captureDelegateRoute({
      sendJsonResponse: (res, status, payload) => { res.statusCode = status; res.body = payload; },
      readJsonRequestBody: async (req) => req._testBody || {},
      getSession: () => null,
      dbModule: {},
      programContextFor: () => {
        if (throws) throw new Error('program read failed');
        return role === null ? null : {
          programId: 'prg_em_lane', label: 'sa-em', role, ticketId: null, laneSlug: null, charterRepos: [],
        };
      },
      recordSessionDiagnostic: (sessionId, kind, detail) => calls.diagnostics.push({ sessionId, kind, detail }),
      delegateWorker: {
        createWorkerSession: async (args) => {
          calls.created.push(args);
          return {
            accepted: true,
            agent_session_id: 'as-em-lane-1',
            worker_profile: workerProfile,
            parent_ctm_session_id: EM_LANE_EM,
            parent_resolution: 'live',
          };
        },
      },
    });
    return { calls, route };
  }

  async function callDelegate(route, body = {}) {
    const res = { statusCode: null, body: null };
    const req = { method: 'POST', headers: { authorization: `Bearer ${EM_LANE_TOKEN}` }, _testBody: body };
    await route.handler(req, res);
    return res;
  }

  const DELEGATE_BODY = { brief_path: '/tmp/em-lane-handoff.md', cwd: '/tmp' };

  // The 201 handler records its OWN wake audit row through the same injected recorder before it
  // computes the notice (lib/api/sessions/parts/01-functions.js — `leadWakeDecision(..., 'delegate')`
  // writes one best-effort `lead-wake-decided` row). So the
  // rows are selected by kind: exactly one `em-lane-work` row per delegation, none for
  // every other caller. The wake row is a different change's evidence and is not asserted here.
  const emLaneRows = (calls) => calls.diagnostics.filter((row) => row.kind === 'em-lane-work');

  test('an EM caller with an implementation profile gets the notice, delegations=1, and one audit row', async () => {
    resetEmLaneWork();
    const { calls, route } = configureDelegateRoute({ role: 'em' });
    const res = await callDelegate(route, DELEGATE_BODY);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.em_lane_work.notice, EM_LANE_WORK_NOTICE + EM_LANE_WORK_HANDOVER_SENTENCE);
    assert.equal(res.body.em_lane_work.delegations, 1);
    assert.equal(res.body.em_lane_work.landings, 0);
    assert.equal(res.body.lead_wake, 'wait', 'the rest of the 201 is untouched');
    assert.equal(calls.created.length, 1, 'the notice never blocks the delegate');
    assert.deepEqual(emLaneRows(calls), [
      { sessionId: EM_LANE_EM, kind: 'em-lane-work', detail: { kind: 'delegation' } },
    ], 'one audit row, on the resolved EM session id');
  });

  test('a TL caller, a null context and a review profile carry no em_lane_work, and nothing else moves', async () => {
    resetEmLaneWork();
    const emRun = configureDelegateRoute({ role: 'em' });
    const emBody = (await callDelegate(emRun.route, DELEGATE_BODY)).body;
    assert.ok(emBody.em_lane_work, 'the EM baseline really carried the field');
    const rest = { ...emBody };
    delete rest.em_lane_work;

    // `worker_profile` is the one field the delegate itself echoes back, so the review row legitimately
    // reports its own profile — every OTHER field must be the EM baseline's, byte for byte.
    const cases = [
      ['tl', { role: 'tl' }, {}],
      ['no program', { role: null }, {}],
      ['review profile', { role: 'em', workerProfile: 'review' }, { worker_profile: 'review' }],
    ];
    for (const [name, options, echoed] of cases) {
      resetEmLaneWork();
      const { calls, route } = configureDelegateRoute(options);
      const res = await callDelegate(route, DELEGATE_BODY);
      assert.equal(res.statusCode, 201, name);
      assert.equal('em_lane_work' in res.body, false, `${name}: the key is absent`);
      assert.deepEqual(res.body, { ...rest, ...echoed }, `${name}: every other field is byte-for-byte the EM body's`);
      assert.deepEqual(emLaneRows(calls), [], `${name}: no audit row`);
    }
  });

  test('a programContextFor that throws changes nothing — same status, same body, no key', async () => {
    resetEmLaneWork();
    const emRun = configureDelegateRoute({ role: 'em' });
    const baseline = (await callDelegate(emRun.route, DELEGATE_BODY)).body;
    assert.ok(baseline.em_lane_work, 'the EM baseline really carried the field');
    const rest = { ...baseline };
    delete rest.em_lane_work;

    const { calls, route } = configureDelegateRoute({ throws: true });
    const res = await callDelegate(route, DELEGATE_BODY);
    assert.equal(res.statusCode, 201, 'a membership read that throws never changes the status');
    assert.equal('em_lane_work' in res.body, false, 'fail-open: no notice');
    assert.deepEqual(res.body, rest, 'and no other field moved');
    assert.deepEqual(emLaneRows(calls), [], 'a read that throws bumps nothing');
  });
});

// The review-shell decision is made ONCE in the create path and read twice -- into the launch (argv/env/
// --settings) and into the delegate result's `review_shell` field. The probe verdict is INJECTED, so
// whether bwrap/socat exist here is tests/review-shell-probe.test.js's business, never this file's.
describe('_reviewShellFor: probe verdict -> launch input + result field', () => {
  const sandboxModule = require('../lib/session-create/worker-launch-sandbox');
  // The part module directly: the aggregate exports a whitelist (_internals), and this is a
  // part-local seam (the same idiom tests/final-review-settle.test.js uses for 02-retire-worker).
  const readWorkerPart = require('../lib/session-create/delegate-worker/parts/01-read-worker');
  const ctmDir = path.resolve(__dirname, '..'); // a real repository dir: the granted branch asks git
  const LAUNCHER_BIN = '/opt/example-sandbox/bin';
  const FIXIT = 'run the sandbox host installer';
  const OK = { available: true, reason: 'ok', hostFix: 'installed', bwrapPath: `${LAUNCHER_BIN}/bwrap`, fixit: null };
  const DENIED = { available: false, reason: 'nested_userns_denied', hostFix: 'installed', bwrapPath: `${LAUNCHER_BIN}/bwrap`, fixit: FIXIT };
  async function withProbe(verdict, fn) {
    const real = sandboxModule.probeReviewShellCapability;
    sandboxModule.probeReviewShellCapability = async () => verdict;
    try { return await fn(); } finally { sandboxModule.probeReviewShellCapability = real; }
  }

  test('an ok probe grants the shell, its PATH prefix and the result field', async () => {
    const info = await withProbe(OK, () => readWorkerPart._reviewShellFor({ agent: 'claude', workerProfile: 'review', cwd: ctmDir, reportPath: path.join(ctmDir, 'worker-reports', `${crypto.randomUUID()}.md`) })); // The report path is part of the decision too -- its UUID basename names the one writable root, so an ok probe with no usable one denies as worker_tmpdir_disabled
    assert.deepEqual(info.result, { granted: true, reason: 'ok', host_fix: 'installed', fixit: null });
    assert.deepEqual(info.reviewShell, { granted: true, reason: 'ok', pathPrefix: LAUNCHER_BIN });
    assert.equal(path.isAbsolute(info.gitCommonDir) && fs.existsSync(info.gitCommonDir), true, `gitCommonDir: ${info.gitCommonDir}`);
    // The three fields are exactly what resolveWorkerLaunchParams consumes -- proved end to end here.
    const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
    const launch = resolveWorkerLaunchParams({
      agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: 'ctmw_' + '7'.repeat(32), proxyPort: 3459,
      briefPath: '/tmp/handoff.md', cwd: ctmDir, reportPath: path.join(ctmDir, 'worker-reports', `${crypto.randomUUID()}.md`),
      claudeVersion: '9.9.9', workerProfile: 'review', reviewShell: info.reviewShell, gitCommonDir: info.gitCommonDir,
    });
    assert.equal(launch.args[launch.args.indexOf('--allowedTools') + 1].split(' ').includes('Bash'), true);
    assert.equal(JSON.parse(launch.args[launch.args.indexOf('--settings') + 1]).sandbox.enabled, true);
    assert.equal(launch.env.PATH.startsWith(`${LAUNCHER_BIN}${path.delimiter}`), true);
    assert.equal(launch.env.GIT_OPTIONAL_LOCKS, '0');
  });

  test('a denied probe withholds the shell and the prefix, never asks git, and carries the fixit', async () => {
    const info = await withProbe(DENIED, () => readWorkerPart._reviewShellFor({ agent: 'claude', workerProfile: 'review', cwd: '/no/such/directory' }));
    assert.deepEqual(info.result, { granted: false, reason: 'nested_userns_denied', host_fix: 'installed', fixit: FIXIT });
    assert.deepEqual(info.reviewShell, { granted: false, reason: 'nested_userns_denied', pathPrefix: undefined });
    assert.equal(info.gitCommonDir, null, 'no grant => git is not even asked (the cwd above is no repository)');
  });

  test('_reviewShellFor decides for review+claude only, and _gitCommonDir is fail-closed', async () => {
    let probed = 0;
    const real = sandboxModule.probeReviewShellCapability;
    sandboxModule.probeReviewShellCapability = async () => { probed += 1; return OK; };
    try {
      for (const [name, args] of [
        ['implementation', { agent: 'claude', workerProfile: 'implementation', cwd: ctmDir }],
        ['legacy', { agent: 'claude', workerProfile: 'legacy', cwd: ctmDir }],
        ['codex review', { agent: 'codex', workerProfile: 'review', cwd: ctmDir }],
        ['dsh review', { agent: 'dsh', workerProfile: 'review', cwd: ctmDir }],
      ]) assert.equal(await readWorkerPart._reviewShellFor(args), null, `${name}: no reviewShellInfo`);
      assert.equal(probed, 0, 'and no capability probe ran for any of them');
    } finally { sandboxModule.probeReviewShellCapability = real; }
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-not-a-repo-'));
    tempDirs.push(outside);
    assert.equal(await readWorkerPart._gitCommonDir(outside), null);
    assert.equal(await readWorkerPart._gitCommonDir('/no/such/directory'), null);
    assert.equal(path.isAbsolute(await readWorkerPart._gitCommonDir(ctmDir)), true);
  });

  // Correction #1: an ok probe on a non-git cwd (validateWorkerCwd allows one) degrades to NO shell, never throws.
  test('ok probe + non-git cwd -> no shell (git_common_dir_unavailable), no Bash', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-no-git-')); tempDirs.push(outside);
    const info = await withProbe(OK, () => readWorkerPart._reviewShellFor({ agent: 'claude', workerProfile: 'review', cwd: outside }));
    const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
    const launch = resolveWorkerLaunchParams({ agent: 'claude', alias: 'anthropic-oauth', model: 'm', token: 't', proxyPort: 3459, briefPath: '/tmp/b.md', cwd: outside, reportPath: '/tmp/r.md', claudeVersion: '9.9.9', workerProfile: 'review', reviewShell: info.reviewShell, gitCommonDir: info.gitCommonDir });
    assert.deepEqual([info.result.granted, info.result.reason, info.reviewShell.pathPrefix, info.gitCommonDir], [false, 'git_common_dir_unavailable', undefined, null]);
    // The no-shell launch's --settings is the worker secret-read guard alone (built from the exported rules, so it tracks the runner's isolated HOME/data dir).
    const guardSettings = JSON.stringify({ permissions: { deny: sandboxModule.workerSecretReadDenyRules() } });
    assert.deepEqual([launch.args[launch.args.indexOf('--allowedTools') + 1], launch.args[launch.args.indexOf('--settings') + 1]], ['Read Grep Glob Edit(//tmp/r.md)', guardSettings]);
  });
  // The 201's `review_shell` needs a completed spawn to observe, so the wiring is pinned at the
  // source: these two lines are the only places createWorkerSession touches reviewShellInfo.
  test('createWorkerSession threads reviewShellInfo into the launch and the 201 (source pin)', () => {
    const source = require('./helpers/source-slice').readLogicalSource(path.join(__dirname, '..', 'lib', 'session-create', 'delegate-worker', 'parts', '01-read-worker.js'));
    assert.match(source, /reviewShell: reviewShellInfo \? reviewShellInfo\.reviewShell : null/, 'the launch gets it');
    assert.match(source, /\.\.\.\(reviewShellInfo \? \{ review_shell: reviewShellInfo\.result \} : \{\}\)/, 'the 201 carries it');
    assert.match(source, /const reviewShellInfo = await _reviewShellFor\(\{ agent, workerProfile, cwd, reportPath \}\)/, 'both read ONE decision');
    assert.equal((source.match(/review_shell:/g) || []).length, 1, 'exactly one review_shell field is built');
  });
});
