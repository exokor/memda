'use strict';

// @test-inputs: ../lib/program/lane-approvals.js ../lib/program/lane-decision-doors.js ../lib/program/program-ops.js ../lib/program/staffing.js ../lib/storage/program-store.js ../lib/**/*.js ../lib/program/lane-hub-asks.js ../lib/api/hub-bridge.js ../lib/api/programs/parts/02-handle-post.js ../lib/api/programs/state.js ../lib/program/board.js ../lib/program/membership.js ../lib/program/store-read.js ../lib/migrations/v64-program-store.js ../lib/api/programs/parts/lane-hub-access.js ../lib/program/owner-words-match.js ../lib/owner-asks-decide.js

// Moved back out of tests/program-ops.test.js (where it had been folded in for the test-file-count
// ceiling) when the fleet convergence merge took that file over its 1500-line limit. Unchanged
// tests; the only edit is that OPEN_DBS and its test.after hook are this file's own.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { laneApproval } = require('../lib/program/program-ops');
const { ProgramError } = require('../lib/program/staffing');
const {
  laneOfSession, approvalTier, routeLaneApproval, codexApprovalDelivery, readLaneApproval,
  pendingLaneApproval, clearLaneApproval, installLaneEventRouter, LANE_APPROVAL_EM_TIMEOUT_MS,
} = require('../lib/program/lane-approvals');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// Tier: unit. In-memory better-sqlite3 through the real program store; the EM timer is INJECTED, so a
// test advances a fake clock instead of sleeping. process.env is only touched inside a test
// body with a try/finally restore. OPEN_DBS and its test.after hook are the file-level ones above.

describe('lane approvals', () => {
  const AT = '2026-11-12T02:00:00.000Z';

  function openWorld({ ctmSessionId = 'sess-tl' } = {}) {
    const db = new Database(':memory:');
    OPEN_DBS.push(db);
    const store = createProgramStore({ getCoreDb: () => db });
    const mutate = (op, args) => store.mutate(op, args);
    const programId = store.mutate('programCreate', {
      slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{}', createdAt: AT,
    }).id;
    const ticketId = store.mutate('programLaneCreate', {
      programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
      ctmSessionId, createdAt: AT,
    }).ticket_id;
    store.mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: AT });
    store.mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: AT });
    return { db, store, mutate, programId, ticketId, tl: ctmSessionId, em: 'sess-em' };
  }

  function captureRouter() {
    const events = [];
    return { events, router: { enqueue: async (event) => { events.push(event); return events.length; } } };
  }

  // --- the tier table -------------------------------------------------------------------------

  describe('approvalTier', () => {
    const lane = { ticketId: 't1', programId: 'p1', slug: 'lane-one', emSessionId: 'sess-em' };

    test('every owner reason code and risk class is owner-tier', () => {
      for (const reasonCode of ['verifier_real_world_harm', 'protected_path_write']) {
        assert.equal(approvalTier({ verdict: { decision: 'ask', reasonCode }, lane }), 'owner', reasonCode);
      }
      for (const cls of ['destructive', 'credential_exposure', 'network_egress_external']) {
        assert.equal(approvalTier({ verdict: { decision: 'ask', cls }, lane }), 'owner', cls);
        assert.equal(approvalTier({ verdict: { decision: 'ask', cls: [cls] }, lane }), 'owner', cls);
      }
    });

    test('any other lane ask is EM-tier; a non-ask is auto', () => {
      assert.equal(approvalTier({ verdict: { decision: 'ask', reasonCode: 'verifier_off_goal' }, lane }), 'em');
      assert.equal(approvalTier({ verdict: { decision: 'allow', reasonCode: 'verifier_off_goal' }, lane }), 'auto');
      assert.equal(approvalTier({ verdict: { decision: 'ask' }, lane: null }), 'auto');
    });

    test('flag 0 ⇒ an ask is owner-tier (today, no EM decider)', () => {
      const prev = process.env.CTM_PROGRAM_TL_DECISIONS;
      process.env.CTM_PROGRAM_TL_DECISIONS = '0';
      try {
        assert.equal(approvalTier({ verdict: { decision: 'ask', reasonCode: 'verifier_off_goal' }, lane }), 'owner');
      } finally {
        if (prev === undefined) delete process.env.CTM_PROGRAM_TL_DECISIONS; else process.env.CTM_PROGRAM_TL_DECISIONS = prev;
      }
    });
  });

  // --- laneOfSession --------------------------------------------------------------------------

  describe('laneOfSession', () => {
    test('a role-tl member resolves to its lane; an EM and a stranger do not', () => {
      const w = openWorld();
      const lane = laneOfSession(w.tl, { db: w.db });
      assert.equal(lane.ticketId, w.ticketId);
      assert.equal(lane.slug, 'lane-one');
      assert.equal(lane.emSessionId, 'sess-em');
      assert.equal(laneOfSession(w.em, { db: w.db }), null);
      assert.equal(laneOfSession('stranger', { db: w.db }), null);
    });
  });

  // --- routing + timeout ------------------------------------------------------------------

  describe('routeLaneApproval', () => {
    test('an EM-tier ask enqueues ONE lane.approval to the EM and the board reads tier em', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const out = routeLaneApproval({
        session: { id: w.tl },
        approvalId: 'hook:abc',
        verdict: { decision: 'ask', reasonCode: 'verifier_off_goal', reason: 'off goal' },
        command: 'rm -rf build',
        provider: 'claude',
        deps: {
          db: w.db, router: cap.router, setTimer: () => ({ unref() {} }),
          lane: laneOfSession(w.tl, { db: w.db }),
        },
      });
      assert.equal(out.tier, 'em');
      assert.equal(out.routed, true);
      await new Promise((r) => setImmediate(r));
      assert.equal(cap.events.length, 1);
      const event = cap.events[0];
      assert.equal(event.kind, 'lane.approval');
      assert.equal(event.target, 'sess-em');
      assert.equal(event.payload.approval_id, 'hook:abc');
      assert.equal(event.payload.ticket_id, w.ticketId);
      assert.equal(event.payload.slug, 'lane-one');
      assert.equal(event.payload.command, 'rm -rf build');
      assert.equal(event.payload.provider, 'claude');
      const board = readLaneApproval(w.ticketId, Date.now());
      assert.equal(board.tier, 'em');
      assert.equal(board.approval_id, 'hook:abc');
      clearLaneApproval('hook:abc');
    });

    test('after the timeout the owner path fires and the EM is sent NOTHING', async () => {
      const w = openWorld();
      const cap = captureRouter();
      let onTimeoutArgs = null;
      let fire;
      routeLaneApproval({
        session: { id: w.tl },
        approvalId: 'hook:late',
        verdict: { decision: 'ask', reasonCode: 'verifier_off_goal' },
        command: 'make build',
        provider: 'claude',
        deps: {
          db: w.db, router: cap.router,
          setTimer: (fn) => { fire = fn; return { unref() {} }; },
          lane: laneOfSession(w.tl, { db: w.db }),
          onTimeout: (info) => { onTimeoutArgs = info; },
        },
      });
      assert.equal(typeof fire, 'function');
      assert.equal(LANE_APPROVAL_EM_TIMEOUT_MS, 600000);
      fire();
      await new Promise((r) => setImmediate(r));
      assert.ok(onTimeoutArgs, 'the owner escalation must run');
      assert.equal(onTimeoutArgs.approvalId, 'hook:late');
      assert.equal(readLaneApproval(w.ticketId, Date.now()), null);
      // The fall-through is the owner's business now — no FYI line to the EM (it can do nothing
      // about a decision that has already left it, and the line woke it for a turn).
      const emMessages = cap.events.filter((e) => e.kind === 'lane.message' && e.target === 'sess-em');
      assert.equal(emMessages.length, 0, 'the EM is sent no lane.message on the timeout path');
      assert.deepEqual(cap.events.filter((e) => e.kind === 'lane.message'), []);
    });

    test('an owner-tier ask goes straight to the owner (no lane.approval, EM sent nothing)', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const out = routeLaneApproval({
        session: { id: w.tl },
        approvalId: 'hook:harm',
        verdict: { decision: 'ask', reasonCode: 'verifier_real_world_harm' },
        provider: 'claude',
        deps: { db: w.db, router: cap.router, lane: laneOfSession(w.tl, { db: w.db }) },
      });
      assert.equal(out.tier, 'owner');
      assert.equal(out.routed, false);
      await new Promise((r) => setImmediate(r));
      assert.equal(cap.events.filter((e) => e.kind === 'lane.approval').length, 0);
      const emMessages = cap.events.filter((e) => e.kind === 'lane.message' && e.target === 'sess-em');
      assert.equal(emMessages.length, 0, 'an owner-tier approval sends the EM no lane.message');
      assert.equal(readLaneApproval(w.ticketId, Date.now()).tier, 'owner');
      assert.equal(clearLaneApproval('hook:harm').ticketId, w.ticketId);
    });
  });

  // --- the EM's answer door -------------------------------------------------------------------

  describe('laneApproval', () => {
    function park(w, router, approvalId = 'hook:acc') {
      return routeLaneApproval({
        session: { id: w.tl },
        approvalId,
        verdict: { decision: 'ask', reasonCode: 'verifier_off_goal' },
        command: 'git commit -m x',
        provider: 'claude',
        deps: { db: w.db, router, setTimer: () => ({ unref() {} }), lane: laneOfSession(w.tl, { db: w.db }) },
      });
    }

    async function throwCode(fn) {
      try { await fn(); return null; } catch (error) { return error instanceof ProgramError ? error.code : (error.message || String(error)); }
    }

    test('an EM allow is delivered through the park callback; a TL/stranger is not_em', async () => {
      const w = openWorld();
      const cap = captureRouter();
      let delivered = null;
      // Re-park through the registry with a delivery callback (the Claude park's `_resolveHookApproval`).
      routeLaneApproval({
        session: { id: w.tl },
        approvalId: 'hook:acc',
        verdict: { decision: 'ask', reasonCode: 'verifier_off_goal' },
        provider: 'claude',
        deliver: (decision, opts) => { delivered = { decision, opts }; return true; },
        deps: { db: w.db, router: cap.router, setTimer: () => ({ unref() {} }), lane: laneOfSession(w.tl, { db: w.db }) },
      });
      assert.equal(await throwCode(() => laneApproval({ callerSessionId: w.tl, ticketId: w.ticketId, approvalId: 'hook:acc', decision: 'allow' }, { db: w.db, router: cap.router })), 'not_em');
      assert.equal(await throwCode(() => laneApproval({ callerSessionId: 'stranger', ticketId: w.ticketId, approvalId: 'hook:acc', decision: 'allow' }, { db: w.db, router: cap.router })), 'not_em');
      assert.ok(pendingLaneApproval('hook:acc'), 'refusals leave the approval pending');
      const out = await laneApproval({ callerSessionId: w.em, ticketId: w.ticketId, approvalId: 'hook:acc', decision: 'allow' }, { db: w.db, router: cap.router });
      assert.equal(out.ok, true);
      assert.equal(out.delivered, true);
      assert.deepEqual(delivered, { decision: 'allow', opts: { source: 'em', note: '', decidedBy: 'em' } });
      assert.equal(pendingLaneApproval('hook:acc'), null);
    });

    test('a stale/unknown approval is approval_not_pending; another lane is approval_not_in_lane', async () => {
      const w = openWorld();
      const cap = captureRouter();
      park(w, cap.router, 'hook:one');
      assert.equal(await throwCode(() => laneApproval({ callerSessionId: w.em, ticketId: w.ticketId, approvalId: 'hook:other', decision: 'allow' }, { db: w.db, router: cap.router })), 'approval_not_pending');
      clearLaneApproval('hook:one');
      assert.equal(await throwCode(() => laneApproval({ callerSessionId: w.em, ticketId: w.ticketId, approvalId: 'hook:one', decision: 'allow' }, { db: w.db, router: cap.router })), 'approval_not_pending');
    });

    test('a deny passes the EM\'s note to the lane as one lane.message', async () => {
      const w = openWorld();
      const cap = captureRouter();
      routeLaneApproval({
        session: { id: w.tl }, approvalId: 'hook:deny',
        verdict: { decision: 'ask', reasonCode: 'verifier_off_goal' }, provider: 'claude',
        deliver: () => true,
        deps: { db: w.db, router: cap.router, setTimer: () => ({ unref() {} }), lane: laneOfSession(w.tl, { db: w.db }) },
      });
      const out = await laneApproval({ callerSessionId: w.em, ticketId: w.ticketId, approvalId: 'hook:deny', decision: 'deny', note: 'not in scope' }, { db: w.db, router: cap.router });
      assert.ok(out.event_id, 'the deny carries the lane.message event id');
      const message = cap.events.find((e) => e.kind === 'lane.message');
      assert.match(message.payload.text, /not in scope/);
      assert.equal(message.target, w.tl);
    });
  });

  // --- the Codex ask path (server/approvals.js's escalated shadow approval) -------------------
  //
  // The Codex half of the same decision: the shadow approver parks with `decision: 'escalated'` and the
  // owner's click on that card is `humanApprovalResolver.resolveHumanApproval` — so the EM's answer is
  // wired through `codexApprovalDelivery`, this module's wrapper around that exact call (source 'em').

  describe('Codex escalation', () => {
    const ID = 'shadow:sess-tl:abc';
    const escalated = {
      decision: 'escalated', reasonCode: 'verifier_off_goal', reason: 'out of scope', command: 'git commit -m x',
    };

    // The owner's resolver, stubbed at its public shape (lib/human-approval-resolver.js): one call, the
    // session, the approval id, the decision and the source. No server, no child process.
    function resolverSpy() {
      const calls = [];
      return {
        calls,
        resolver: {
          resolveHumanApproval: async ({ sessionId, approvalId, decision, source }) => {
            calls.push({ sessionId, approvalId, decision, source });
            return { ok: true, state: 'resolved', decision };
          },
        },
      };
    }

    // The one call server/approvals.js makes at its escalation branch, with its real arguments.
    function codexPark(w, router, { verdict = escalated, deps = {}, resolverSlot } = {}) {
      return routeLaneApproval({
        session: { id: w.tl },
        approvalId: ID,
        verdict,
        provider: 'codex',
        command: verdict.command || '',
        deliver: codexApprovalDelivery({ resolver: resolverSlot.resolver, sessionId: w.tl, approvalId: ID }),
        deps: { db: w.db, router, setTimer: () => ({ unref() {} }), ...deps },
      });
    }

    test('an escalated Codex ask is EM-tier — one lane.approval, the owner card stays unraised', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const spy = resolverSpy();
      let ownerCard = 0;
      const out = codexPark(w, cap.router, { resolverSlot: spy, deps: { onTimeout: () => { ownerCard += 1; } } });
      // server/approvals.js raises its card only when the tier is not 'em' — this is that condition.
      if (out.tier !== 'em') ownerCard += 1;
      assert.equal(out.tier, 'em');
      assert.equal(out.routed, true);
      assert.equal(ownerCard, 0, 'no owner card while the EM has the window');
      await new Promise((r) => setImmediate(r));
      const sent = cap.events.filter((e) => e.kind === 'lane.approval');
      assert.equal(sent.length, 1, 'exactly one lane.approval event');
      assert.equal(sent[0].target, 'sess-em');
      assert.equal(sent[0].payload.approval_id, ID);
      assert.equal(sent[0].payload.provider, 'codex');
      assert.equal(sent[0].payload.command, 'git commit -m x');
      const board = readLaneApproval(w.ticketId, Date.now());
      assert.equal(board.tier, 'em');
      assert.equal(board.approval_id, ID);
      clearLaneApproval(ID);
    });

    test('an EM allow and deny are delivered through the owner-card resolver with source em', async () => {
      for (const decision of ['allow', 'deny']) {
        const w = openWorld();
        const cap = captureRouter();
        const spy = resolverSpy();
        codexPark(w, cap.router, { resolverSlot: spy });
        const out = await laneApproval(
          { callerSessionId: w.em, ticketId: w.ticketId, approvalId: ID, decision, note: 'in scope' },
          { db: w.db, router: cap.router },
        );
        assert.equal(out.ok, true, decision);
        assert.equal(out.delivered, true, decision);
        assert.deepEqual(spy.calls, [{ sessionId: w.tl, approvalId: ID, decision, source: 'em' }], decision);
        assert.equal(pendingLaneApproval(ID), null, 'the board entry is cleared by the answer');
        assert.equal(readLaneApproval(w.ticketId, Date.now()), null, decision);
      }
    });

    test('a non-resolving resolver reports delivered false and the entry is gone either way', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const spy = resolverSpy();
      spy.resolver.resolveHumanApproval = async () => ({ ok: false, state: 'already_resolved' });
      codexPark(w, cap.router, { resolverSlot: spy });
      const out = await laneApproval({ callerSessionId: w.em, ticketId: w.ticketId, approvalId: ID, decision: 'allow' }, { db: w.db, router: cap.router });
      assert.equal(out.ok, true);
      assert.equal(out.delivered, false);
      assert.equal(readLaneApproval(w.ticketId, Date.now()), null);
    });

    test('after 600 000 ms the owner path fires and the EM is sent NOTHING', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const spy = resolverSpy();
      let fire = null;
      let escalatedToOwner = null;
      const out = codexPark(w, cap.router, {
        resolverSlot: spy,
        deps: { setTimer: (fn) => { fire = fn; return { unref() {} }; }, onTimeout: (info) => { escalatedToOwner = info; } },
      });
      assert.equal(out.tier, 'em');
      assert.equal(typeof fire, 'function');
      assert.equal(LANE_APPROVAL_EM_TIMEOUT_MS, 600000);
      assert.equal(spy.calls.length, 0, 'nothing was delivered to the lane before the window lapsed');
      fire();
      await new Promise((r) => setImmediate(r));
      assert.ok(escalatedToOwner, 'the owner card path runs on expiry');
      assert.equal(escalatedToOwner.approvalId, ID);
      assert.equal(readLaneApproval(w.ticketId, Date.now()), null);
      const emMessages = cap.events.filter((e) => e.kind === 'lane.message' && e.target === 'sess-em');
      assert.equal(emMessages.length, 0, 'the EM is sent no lane.message on the timeout path');
    });

    test('an owner-tier Codex escalation skips the EM, and its chip drops with the owner\'s card', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const spy = resolverSpy();
      let cardLive = true; // server/approvals.js's probe: the owner's attention frame still names this id
      const out = codexPark(w, cap.router, {
        resolverSlot: spy,
        // credential exposure is on the fixed owner list, so it never reaches the EM — and the runtime
        // approval's own reason never changes that.
        verdict: { ...escalated, cls: 'credential_exposure' },
        deps: { probe: () => cardLive },
      });
      assert.equal(out.tier, 'owner');
      assert.equal(out.routed, false);
      await new Promise((r) => setImmediate(r));
      assert.equal(cap.events.filter((e) => e.kind === 'lane.approval').length, 0, 'no lane.approval for the EM');
      assert.equal(
        cap.events.filter((e) => e.kind === 'lane.message' && e.target === 'sess-em').length, 0,
        'an owner-tier approval sends the EM no lane.message',
      );
      assert.equal(readLaneApproval(w.ticketId, Date.now()).tier, 'owner');
      cardLive = false; // the owner answered: the attention frame is cleared
      assert.equal(readLaneApproval(w.ticketId, Date.now()), null, 'the chip never outlives the card');
      assert.equal(pendingLaneApproval(ID), null);
    });

    test('flag 0 ⇒ an escalated Codex ask is owner-tier (today, no EM decider)', async () => {
      const prev = process.env.CTM_PROGRAM_TL_DECISIONS;
      process.env.CTM_PROGRAM_TL_DECISIONS = '0';
      try {
        const w = openWorld();
        const cap = captureRouter();
        const spy = resolverSpy();
        const out = codexPark(w, cap.router, { resolverSlot: spy });
        assert.equal(out.tier, 'owner');
        assert.equal(out.routed, false);
        await new Promise((r) => setImmediate(r));
        assert.equal(cap.events.filter((e) => e.kind === 'lane.approval').length, 0);
        clearLaneApproval(ID);
      } finally {
        if (prev === undefined) delete process.env.CTM_PROGRAM_TL_DECISIONS; else process.env.CTM_PROGRAM_TL_DECISIONS = prev;
      }
    });
  });

  // --- the PRODUCTION wiring — the boot installs ONE router, the Claude park reads it --------
  //
  // The regression this pins (found in review; re-verified): server/parts/30-wait-state.js
  // `_parkHookApproval` read `S._deps.eventRouter`, and NOTHING in server scope defines `S._deps` — that
  // table belongs to lib/api/programs/state.js, a DIFFERENT object from the generated server/state.js. So
  // a Claude lane's EM-tier park enqueued no `lane.approval` in production and the EM never heard of it;
  // every test above passes only because it injects a router by hand.
  //
  // Here both production pieces run for real: the boot's own installer
  // (lib/program/lane-approvals.js#installLaneEventRouter — the single call server/init/08.js makes) over
  // the SHARED server state (server/state.js, the object the park reads), and the park itself
  // (`_parkHookApproval`) with the store-backed write path
  // (`programStoreMutate('programEventEnqueue', …)`) landing a real `program_events` row.
  //
  // The bare split part loads with an EMPTY `S` (server/state.js is Object.create(null)), so the
  // collaborators the park touches are stubbed below and the keys are dropped again afterwards (the same
  // convention as tests/lifecycle-wake-refusal.test.js).

  describe('the Claude park reaches the EM through the boot-installed router', () => {
    const S = require('../server/state');
    const waitState = require('../server/parts/30-wait-state');

    const TOUCHED = [
      'dbModule', '_hookApprovalPark', '_hookParkDecisionRow', 'HOOK_PARK_DEADLINE_MS', 'approvalAgent',
      'approvalHook', 'escalationGroupKeyForRow', 'runtimeApprovals', '_sessionDiagnosticCoalescer',
      '_laneEventRouter',
    ];
    test.after(() => { for (const key of TOUCHED) delete S[key]; }); // leave the shared object as empty as we found it

    // Production's db-module shape: the write goes through `programStoreMutate`, the readers resolve
    // their core handle through dbFor()/getDomainDb() — never a raw `db` require
    // (lib/api/programs/parts/02-handle-post.js#coreHandle). `S.dbModule` is exactly this shape
    // (server/init/01.js: db-owner-client), and it is what BOTH ask sites hand in as `deps.db`.
    function installHost(w) {
      S.dbModule = {
        addApprovalDecision: async () => 1,
        programStoreMutate: (op, args) => w.mutate(op, args),
        dbFor: () => w.db,
        getDomainDb: () => w.db,
      };
      S._hookApprovalPark = { park: () => new Promise(() => {}) }; // the park's pending door: never settles here
      S._hookParkDecisionRow = new Map();
      S.HOOK_PARK_DEADLINE_MS = 590_000;
      S.approvalAgent = { escalationCommandParts: () => ({ title: 'run the deploy' }) };
      S.approvalHook = {
        escalationRecordFromPark: () => ({ commandSummary: 'run the deploy', commandSignature: 'sig', fullContext: 'ctx', toolName: 'Bash' }),
      };
      S.escalationGroupKeyForRow = () => 'grp';
      S.runtimeApprovals = { recordRuntimeApprovalRequested: () => {} };
      S._sessionDiagnosticCoalescer = { record: () => true }; // wsOutbound.recordSessionDiagnostic's window
    }

    test('an EM-tier Claude park enqueues exactly one lane.approval, and the EM keeps the window', async () => {
      const w = openWorld();
      installHost(w);
      // THE BOOT LINE (server/init/08.js): one store-backed router, installed on the shared state.
      installLaneEventRouter(S);
      assert.equal(typeof S._laneEventRouter.enqueue, 'function', 'the boot installed one store-backed router');

      const session = { id: w.tl };
      const parked = waitState._parkHookApproval(
        session,
        { command: 'git push origin main', toolName: 'Bash' },
        { decision: 'ask', reasonCode: 'verifier_off_goal', reason: 'outside the lane scope' },
        'run the deploy',
      );
      parked.catch(() => {}); // the owner-card fallback's own collaborators are out of scope: only the EM leg is asserted
      await new Promise((resolve) => setImmediate(resolve));

      const rows = w.db.prepare('SELECT * FROM program_events ORDER BY id ASC').all();
      assert.equal(rows.length, 1, 'a Claude lane park reaches the EM in production — exactly one event');
      assert.equal(rows[0].kind, 'lane.approval');
      assert.equal(rows[0].target_ctm_session_id, 'sess-em');
      const payload = JSON.parse(rows[0].payload_json);
      assert.match(payload.approval_id, /^hook:hookapproval-/);
      assert.equal(payload.ticket_id, w.ticketId);
      assert.equal(payload.provider, 'claude');
      assert.equal(payload.command, 'git push origin main');
      // The EM-decidable chip is up in the same breath as the event.
      const chip = readLaneApproval(w.ticketId, Date.now());
      assert.equal(chip.tier, 'em');
      assert.equal(chip.approval_id, payload.approval_id);
      clearLaneApproval(payload.approval_id);
      assert.equal(readLaneApproval(w.ticketId, Date.now()), null);
    });

    test('an owner-tier Claude park enqueues no lane.approval (the fixed owner list still wins)', async () => {
      const w = openWorld();
      installHost(w);
      installLaneEventRouter(S);
      const parked = waitState._parkHookApproval(
        { id: w.tl },
        { command: 'rm -rf /', toolName: 'Bash' },
        { decision: 'ask', reasonCode: 'verifier_real_world_harm', reason: 'harm' },
        'delete everything',
      );
      parked.catch(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(w.db.prepare("SELECT * FROM program_events WHERE kind = 'lane.approval'").all().length, 0);
      // The owner path raises the card itself and sends the EM NOTHING — an owner-tier approval is
      // never the EM's decision, so an FYI line only woke it for a turn it could not use.
      const info = w.db.prepare(
        "SELECT * FROM program_events WHERE kind = 'lane.message' AND target_ctm_session_id = 'sess-em'",
      ).all();
      assert.equal(info.length, 0, 'the EM is sent no lane.message');
      const chip = readLaneApproval(w.ticketId, Date.now());
      assert.equal(chip.tier, 'owner');
      clearLaneApproval(chip.approval_id);
      assert.equal(readLaneApproval(w.ticketId, Date.now()), null);
    });
  });

  // --- ONE park per approval id (the approval storm) ---------------------------------------
  //
  // The failure: the Codex screen-approval path re-evaluates the SAME
  // `runtimeEpisode.approvalId` on every pass (server/approvals.js:566), and each call REPLACED the
  // pending entry and armed a NEW timer — many identical `lane.approval` events in a short window — while
  // the replaced timers bailed out on `pendingByApprovalId.get(approvalId) !== entry`, so the approval
  // never reached the owner either. Now a repeat of the
  // SAME still-pending EM-tier approval is a no-op (its one timer stays armed, only its `deliver` is
  // refreshed); a DIFFERENT approval id on the same lane supersedes exactly as today.

  describe('a repeated approval parks on the EM once', () => {
    const ID = 'shadow:sess-tl:storm';

    // The one call server/approvals.js makes at its escalation branch, with its real arguments.
    function ask(w, { approvalId = ID, router, setTimer, deliver, onTimeout } = {}) {
      return routeLaneApproval({
        session: { id: w.tl },
        approvalId,
        verdict: { decision: 'ask', reasonCode: 'verifier_off_goal', reason: 'off goal' },
        command: 'git commit -m x',
        provider: 'codex',
        deliver,
        deps: { db: w.db, router, setTimer, onTimeout, lane: laneOfSession(w.tl, { db: w.db }) },
      });
    }

    test('50 calls with the same approval id enqueue ONE event and arm ONE timer', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const timers = [];
      const outs = [];
      for (let i = 0; i < 50; i += 1) {
        outs.push(ask(w, { router: cap.router, setTimer: (fn) => { timers.push(fn); return { unref() {} }; } }));
      }
      await new Promise((r) => setImmediate(r));
      assert.equal(cap.events.filter((e) => e.kind === 'lane.approval').length, 1, 'exactly one lane.approval event');
      assert.equal(timers.length, 1, 'exactly one EM timer armed');
      assert.equal(outs[0].tier, 'em');
      assert.equal(outs[0].routed, true);
      assert.equal(outs[0].duplicate, undefined, 'the first call is a first park, not a repeat');
      for (const out of outs.slice(1)) {
        assert.equal(out.tier, 'em');
        assert.equal(out.routed, true);
        assert.equal(out.duplicate, true);
      }
      assert.equal(readLaneApproval(w.ticketId, Date.now()).approval_id, ID);
      clearLaneApproval(ID);
    });

    test('repeats leave the ONE armed timer alone — it still escalates to the owner', async () => {
      const w = openWorld();
      const cap = captureRouter();
      let armed = 0;
      let fire = null;
      let timeouts = 0;
      for (let i = 0; i < 5; i += 1) {
        ask(w, {
          router: cap.router,
          setTimer: (fn) => { armed += 1; fire = fn; return { unref() {} }; },
          onTimeout: () => { timeouts += 1; },
        });
      }
      assert.equal(armed, 1, 'repeats arm no second timer');
      assert.equal(typeof fire, 'function');
      fire();
      await new Promise((r) => setImmediate(r));
      assert.equal(timeouts, 1, 'the sole timer escalates to the owner exactly once');
      assert.equal(readLaneApproval(w.ticketId, Date.now()), null);
    });

    test('a DIFFERENT approval id on the same lane still enqueues a second event', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const setTimer = () => ({ unref() {} });
      const first = ask(w, { approvalId: 'shadow:sess-tl:one', router: cap.router, setTimer });
      const second = ask(w, { approvalId: 'shadow:sess-tl:two', router: cap.router, setTimer });
      assert.equal(first.duplicate, undefined);
      assert.equal(second.duplicate, undefined, 'a different id is a new park, not a repeat');
      await new Promise((r) => setImmediate(r));
      const sent = cap.events.filter((e) => e.kind === 'lane.approval');
      assert.equal(sent.length, 2, 'supersede is unchanged: the new id gets its own event');
      assert.deepEqual(sent.map((e) => e.payload.approval_id), ['shadow:sess-tl:one', 'shadow:sess-tl:two']);
      assert.equal(readLaneApproval(w.ticketId, Date.now()).approval_id, 'shadow:sess-tl:two');
      clearLaneApproval('shadow:sess-tl:one');
      clearLaneApproval('shadow:sess-tl:two');
    });

    test('the refreshed deliver is the one the EM\'s answer runs', async () => {
      const w = openWorld();
      const cap = captureRouter();
      const calls = { first: 0, second: 0 };
      const setTimer = () => ({ unref() {} });
      ask(w, { router: cap.router, setTimer, deliver: () => { calls.first += 1; return true; } });
      const repeat = ask(w, { router: cap.router, setTimer, deliver: () => { calls.second += 1; return true; } });
      assert.equal(repeat.duplicate, true);
      const out = await laneApproval({ callerSessionId: w.em, ticketId: w.ticketId, approvalId: ID, decision: 'allow' }, { db: w.db, router: cap.router });
      assert.equal(out.ok, true);
      assert.equal(out.delivered, true);
      assert.deepEqual(calls, { first: 0, second: 1 }, 'the EM\'s answer runs the LAST delivery handed in');
      assert.equal(pendingLaneApproval(ID), null);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Folded from lane-hub-asks.test.js (test-file-count ratchet: a test() in an existing file,
// not a new *.test.js). Wrapped in an IIFE so its module-level bindings cannot collide with
// this file's; the node:test registrations still run at load.
(() => {
// The caller-side lane hub-ask registry, the `/call` observer that feeds it,
// the pending-grants route that shows it to the EM, and the board lane row that names it.
//
//   * a refusal for a TL caller records exactly one row with every field; a second identical
//          refusal keeps ONE row (and re-stamps it);
//   * a non-member caller records nothing;
//   * an ok:true exec on the same lane+machine clears the covered rows; expiry prunes on read;
//   * GET /api/programs/grants/pending answers this EM's program's asks only (another EM: none);
//   * a throwing resolveLane never escapes noteCallResult, and a throwing onCallResult never
//          changes handleCall's response;
//   * CTM_LANE_HUB_ASKS=0 makes laneHubAsksEnabled() false;
//   * a recorded program-lane ask makes handleCall stamp `error.programLane: true`.
//   * meta: 50 refusals from 10 lanes leave exactly 10 rows.
//
// TIER: unit — real in-memory handles and the REAL handlers, injected seams only. No port, no child
// process. The env flag is set inside a test body and restored in `finally`, never at module
// top level.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const {
  createLaneHubAsks, configureLaneHubAsks, getLaneHubAsks, laneHubAsksEnabled,
  resolveLaneForSession, programIdForEmSession, hubAsksForEmSession, LANE_HUB_ASK_TTL_MS,
} = require('../lib/program/lane-hub-asks');
const hubBridgeApi = require('../lib/api/hub-bridge');
const programState = require('../lib/api/programs/state');
const envFlags = require('../lib/env-flags');
const { handleGetPendingGrants } = require('../lib/api/programs/parts/02-handle-post');
const { buildBoard } = require('../lib/program/board');
const { createProgramStore } = require('../lib/storage/program-store');

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const MIN = 60_000;

const LANE = 'lane-session-1';
const LANE_ROW = { programId: 'prog-1', ticketId: 'ticket-1', laneSlug: 'example-lane', laneTitle: 'Example lane' };

/** The refusal body CTM's gate hands back — the fields `_gateRefusal` builds, verbatim. */
function refusal({ pendingId = 'p-1', tier = 'exec', servingMachine = 'example-host-1', servingName = 'example-host', shortRef = '1a2b3c4d', askTitle = 'run commands on example-host', askExpiresAt } = {}) {
  const error = { code: 'hub_grant_required', message: `${tier} on ${servingName} is not granted`, tier, servingMachine, servingName, pendingId, shortRef, askTitle };
  if (askExpiresAt !== undefined) error.askExpiresAt = askExpiresAt;
  return { ok: false, error };
}

function registryFor(resolveLane, now = () => NOW) {
  return createLaneHubAsks({ now, resolveLane });
}

// ---------------------------------------------------------------------------------------------
// One row, every field; a repeat keeps one
// ---------------------------------------------------------------------------------------------

test('a TL refusal records exactly one row with every field; a repeat keeps one', () => {
  const registry = registryFor((id) => (id === LANE ? LANE_ROW : null));
  assert.equal(registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal() }), true);
  const rows = registry.listForProgram('prog-1');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    askId: 'access:p-1',
    pendingId: 'p-1',
    programId: 'prog-1',
    ticketId: 'ticket-1',
    laneSessionId: LANE,
    laneSlug: 'example-lane',
    laneTitle: 'Example lane',
    servingMachine: 'example-host-1',
    servingName: 'example-host',
    tier: 'exec',
    shortRef: '1a2b3c4d',
    askTitle: 'run commands on example-host',
    at: NOW,
    expiresAt: NOW + LANE_HUB_ASK_TTL_MS,
  });
  assert.equal(LANE_HUB_ASK_TTL_MS, 30 * MIN, 'the default TTL is 30 min');

  // A byte-identical repeat REPLACES the same key — still one row.
  assert.equal(registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal() }), true);
  assert.equal(registry.size(), 1);

  // A re-stamped refusal (new pendingId/expiry) replaces in place, still one row.
  const later = NOW + 5 * MIN;
  const registry2 = registryFor((id) => (id === LANE ? LANE_ROW : null), () => later);
  registry2.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal({ pendingId: 'p-2', askExpiresAt: later + 60_000 }) });
  const rows2 = registry2.listForProgram('prog-1');
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0].pendingId, 'p-2');
  assert.equal(rows2[0].askId, 'access:p-2');
  assert.equal(rows2[0].expiresAt, later + 60_000, 'CTM’s own askExpiresAt wins over the default TTL');
});

test('a different tier or serving machine on the same lane is its own row', () => {
  const registry = registryFor((id) => (id === LANE ? LANE_ROW : null));
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal({ pendingId: 'e', tier: 'exec' }) });
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'fs.read', result: refusal({ pendingId: 'r', tier: 'read' }) });
  registry.noteCallResult({ callerSessionId: LANE, machine: 'rack-2', op: 'exec', result: refusal({ pendingId: 's', tier: 'exec', servingMachine: 'rack-2-1', servingName: 'Rack-2' }) });
  assert.equal(registry.size(), 3);
});

// ---------------------------------------------------------------------------------------------
// A non-member records nothing
// ---------------------------------------------------------------------------------------------

test('a non-member caller records nothing (resolveLane null)', () => {
  const registry = registryFor(() => null);
  assert.equal(registry.noteCallResult({ callerSessionId: 'nobody', machine: 'example-host', op: 'exec', result: refusal() }), false);
  assert.equal(registry.size(), 0);
  assert.deepEqual(registry.listForProgram('prog-1'), []);

  // An anonymous refusal (no pendingId) is never an ask either.
  const memberOnly = registryFor((id) => (id === LANE ? LANE_ROW : null));
  const anonymous = { ok: false, error: { code: 'hub_grant_required', tier: 'exec', servingMachine: 'example-host-1', servingName: 'example-host' } };
  assert.equal(memberOnly.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: anonymous }), false);
  assert.equal(memberOnly.size(), 0);
});

// ---------------------------------------------------------------------------------------------
// An ok result clears covered rows; expiry prunes on read
// ---------------------------------------------------------------------------------------------

test('an ok:true exec clears exec AND read rows on the lane+machine; a read clears only read', () => {
  let clock = NOW;
  const registry = registryFor((id) => (id === LANE ? LANE_ROW : null), () => clock);
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal({ pendingId: 'e', tier: 'exec' }) });
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'fs.read', result: refusal({ pendingId: 'r', tier: 'read' }) });
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'mcp.call', result: refusal({ pendingId: 'b', tier: 'browser' }) });
  assert.equal(registry.size(), 3);

  // A successful exec covers exec + read, never browser.
  assert.equal(registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: { ok: true, result: {} } }), false);
  const left = registry.listForProgram('prog-1');
  assert.equal(left.length, 1);
  assert.equal(left[0].tier, 'browser');

  // A read never covers exec.
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'fs.read', result: refusal({ pendingId: 'e2', tier: 'exec' }) });
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'fs.read', result: { ok: true, result: {} } });
  assert.equal(registry.findForLane({ ticketId: 'ticket-1', tier: 'exec' }).pendingId, 'e2', 'a read does not clear an exec row');

  // A browser success clears only the browser row.
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'mcp.call', result: { ok: true, result: {} } });
  assert.equal(registry.size(), 1);
  assert.equal(registry.listForProgram('prog-1')[0].tier, 'exec');

  // An ok result for a DIFFERENT machine clears nothing on this one.
  registry.noteCallResult({ callerSessionId: LANE, machine: 'other-box', op: 'exec', result: { ok: true, result: {} } });
  assert.equal(registry.size(), 1);
  clock = NOW + 1; // keep the row alive for the assertion above
  assert.equal(registry.size(), 1, 'a success on another machine never clears this machine’s row');
});

test('expiry prunes the row on the next read', () => {
  let clock = NOW;
  const registry = registryFor((id) => (id === LANE ? LANE_ROW : null), () => clock);
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal({ askExpiresAt: NOW + MIN }) });
  clock = NOW + MIN; // exactly the expiry — `expiresAt > now` is false, so it is gone
  assert.equal(registry.size(), 0);
  assert.deepEqual(registry.listForProgram('prog-1'), []);
  assert.equal(registry.findForLane({ ticketId: 'ticket-1' }), null);

  // And with no askExpiresAt the default TTL governs.
  let clock2 = NOW;
  const registry2 = registryFor((id) => (id === LANE ? LANE_ROW : null), () => clock2);
  registry2.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal() });
  clock2 = NOW + LANE_HUB_ASK_TTL_MS - 1;
  assert.equal(registry2.size(), 1, 'still open one ms before the TTL');
  clock2 = NOW + LANE_HUB_ASK_TTL_MS;
  assert.equal(registry2.size(), 0, 'gone at the TTL');
});

test('clear(askId) drops one row and reports whether it did; onChange fires on add and clear', () => {
  const changes = [];
  const registry = createLaneHubAsks({ now: () => NOW, resolveLane: (id) => (id === LANE ? LANE_ROW : null), onChange: () => changes.push('change') });
  registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal() });
  assert.equal(changes.length, 1, 'an add notifies');
  assert.equal(registry.clear('access:p-1'), true);
  assert.equal(changes.length, 2, 'a clear notifies');
  assert.equal(registry.clear('access:none'), false);
  assert.equal(changes.length, 2);
});

// ---------------------------------------------------------------------------------------------
// A throwing resolveLane never escapes
// ---------------------------------------------------------------------------------------------

test('a throwing resolveLane does not throw out of noteCallResult', () => {
  const registry = registryFor(() => { throw new Error('store closed'); });
  assert.equal(registry.noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal() }), false);
  assert.equal(registry.size(), 0);
});

// ---------------------------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------------------------

test('CTM_LANE_HUB_ASKS=0 makes laneHubAsksEnabled() false; the source default is on', () => {
  const saved = process.env.CTM_LANE_HUB_ASKS;
  try {
    delete process.env.CTM_LANE_HUB_ASKS;
    assert.equal(laneHubAsksEnabled(), true, 'unset is ON (the source default)');
    process.env.CTM_LANE_HUB_ASKS = '1';
    assert.equal(laneHubAsksEnabled(), true);
    process.env.CTM_LANE_HUB_ASKS = '0';
    assert.equal(laneHubAsksEnabled(), false);
  } finally {
    if (saved === undefined) delete process.env.CTM_LANE_HUB_ASKS; else process.env.CTM_LANE_HUB_ASKS = saved;
  }
});

// ---------------------------------------------------------------------------------------------
// meta — abuse: 50 refusals from 10 lanes leave 10 rows
// ---------------------------------------------------------------------------------------------

test('meta: 50 refusals from 10 lanes leave exactly 10 rows', () => {
  const lanes = Array.from({ length: 10 }, (_, i) => `lane-${i}`);
  const registry = registryFor((id) => (lanes.includes(id) ? { programId: 'prog-1', ticketId: `t-${id}`, laneSlug: id, laneTitle: id } : null));
  for (const lane of lanes) {
    for (let n = 0; n < 5; n += 1) {
      registry.noteCallResult({ callerSessionId: lane, machine: 'example-host', op: 'exec', result: refusal({ pendingId: `${lane}-${n}` }) });
    }
  }
  assert.equal(registry.size(), 10);
  assert.equal(registry.listForProgram('prog-1').length, 10);
});

// ---------------------------------------------------------------------------------------------
// The production resolvers
// ---------------------------------------------------------------------------------------------

function emDb() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE programs (id TEXT PRIMARY KEY, em_ctm_session_id TEXT)');
  db.exec('CREATE TABLE program_members (ctm_session_id TEXT, program_id TEXT, role TEXT, ticket_id TEXT)');
  db.exec('CREATE TABLE program_lanes (ticket_id TEXT PRIMARY KEY, program_id TEXT, slug TEXT, title TEXT, ctm_session_id TEXT)');
  db.prepare('INSERT INTO programs (id, em_ctm_session_id) VALUES (?, ?)').run('prog-1', 'em-1');
  db.prepare('INSERT INTO programs (id, em_ctm_session_id) VALUES (?, ?)').run('prog-2', 'em-2');
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id) VALUES (?, ?, ?, ?)').run('em-1', 'prog-1', 'em', null);
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id) VALUES (?, ?, ?, ?)').run('em-2', 'prog-2', 'em', null);
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id) VALUES (?, ?, ?, ?)').run(LANE, 'prog-1', 'tl', 'ticket-1');
  db.prepare('INSERT INTO program_lanes (ticket_id, program_id, slug, title, ctm_session_id) VALUES (?, ?, ?, ?, ?)')
    .run('ticket-1', 'prog-1', 'example-lane', 'Example lane', LANE);
  return db;
}

test('resolveLaneForSession resolves a program TL, and null for an EM / non-member', () => {
  const db = emDb();
  try {
    const deps = { db };
    assert.deepEqual(resolveLaneForSession(deps, LANE), {
      programId: 'prog-1', ticketId: 'ticket-1', laneSlug: 'example-lane', laneTitle: 'Example lane',
    });
    assert.equal(resolveLaneForSession(deps, 'em-1'), null, 'an EM is not a lane');
    assert.equal(resolveLaneForSession(deps, 'stranger'), null);
    assert.equal(resolveLaneForSession(deps, ''), null);
  } finally {
    db.close();
  }
});

test('programIdForEmSession reads the role-em member row, then programs.em_ctm_session_id', () => {
  const db = emDb();
  try {
    assert.equal(programIdForEmSession(db, 'em-1'), 'prog-1');
    assert.equal(programIdForEmSession(db, 'em-2'), 'prog-2');
    assert.equal(programIdForEmSession(db, LANE), '', 'a TL is not an EM');
    assert.equal(programIdForEmSession(db, 'stranger'), '');
    assert.equal(programIdForEmSession(null, 'em-1'), '', 'no handle is no program');
    // The fallback: an EM session with no member row but a programs row naming it.
    db.prepare('INSERT INTO programs (id, em_ctm_session_id) VALUES (?, ?)').run('prog-3', 'em-3');
    assert.equal(programIdForEmSession(db, 'em-3'), 'prog-3');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// GET /api/programs/grants/pending carries hubAsks for THIS EM only
// ---------------------------------------------------------------------------------------------

// The pending row's caller is the EXISTING Microsoft owner session. The
// old fixture (Sec-Fetch-* metadata alone) is no longer proof of the owner — `ownerAuthOf` refuses it
// `owner_session_required` — so this fixture carries the verified owner-session context the runtime
// attaches (`lib/owner-policy.js` isVerifiedOwner) on its own canonical origin.
const OWNER_ORIGIN = 'https://ctm.example.com';
function ownerSession() {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'os-1',
    ownerGeneration: 0,
    origin: OWNER_ORIGIN,
  };
}

async function callPending(urlQuery, { db, grants }) {
  const savedDeps = programState._deps;
  // `S.boolFlag` is normally bound by lib/api/programs/init/01.js (the split entry) — requiring the
  // part directly skips it, so bind the REAL parser here and restore it after (never left set).
  const savedFlag = programState.boolFlag;
  let captured = null;
  programState.boolFlag = envFlags.boolFlag;
  programState._deps = {
    grants: grants || { listPendingGrants: () => [] },
    dbModule: { dbFor: () => db },
    sendJsonResponse: (res, status, payload) => { captured = { status, payload }; },
  };
  try {
    const req = {
      headers: { origin: OWNER_ORIGIN, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' },
      ctmAuth: ownerSession(),
    };
    await handleGetPendingGrants(req, {}, new URL(`http://localhost/api/programs/grants/pending?${urlQuery}`));
  } finally {
    programState._deps = savedDeps;
    programState.boolFlag = savedFlag;
  }
  return captured;
}

test('the route answers this EM’s program’s hub asks and no other EM’s', async () => {
  const db = emDb();
  try {
    configureLaneHubAsks({ now: () => NOW, resolveLane: (id) => (id === LANE ? LANE_ROW : null) });
    assert.equal(getLaneHubAsks().noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal() }), true);

    const forEm = await callPending('session=em-1', { db });
    assert.equal(forEm.status, 200);
    assert.deepEqual(forEm.payload.grants, []);
    assert.equal(forEm.payload.hubAsks.length, 1);
    assert.equal(forEm.payload.hubAsks[0].askId, 'access:p-1');

    const forOtherEm = await callPending('session=em-2', { db });
    assert.deepEqual(forOtherEm.payload.hubAsks, [], 'another EM’s session is never shown this ask');
  } finally {
    configureLaneHubAsks(null);
    db.close();
  }
});

test('a process that never wired the registry answers hubAsks: [] (the reply from before the registry)', async () => {
  const db = emDb();
  try {
    configureLaneHubAsks(null);
    assert.equal(getLaneHubAsks(), null);
    assert.deepEqual(hubAsksForEmSession(db, 'em-1'), []);
    const out = await callPending('session=em-1', { db });
    assert.deepEqual(out.payload.hubAsks, []);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------------------------
// handleCall observer + programLane stamp
// ---------------------------------------------------------------------------------------------

let apiBody = {};
let apiReply = null;
function sendApiReply(res, statusCode, payload) { apiReply = { statusCode, payload }; }

async function callHub(body, deps) {
  apiBody = body;
  apiReply = null;
  hubBridgeApi.configure({ readJsonRequestBody: () => apiBody, sendJsonResponse: sendApiReply, call: deps.call, onCallResult: deps.onCallResult });
  await hubBridgeApi.handleCall({}, {});
  return apiReply;
}

test('a recorded program-lane ask is stamped error.programLane; the rest of the body is byte-identical', async () => {
  const body = refusal();
  const observed = [];
  const reply = await callHub(
    { callerSessionId: LANE, op: 'exec', args: { command: 'true' }, machine: 'example-host' },
    { call: async () => JSON.parse(JSON.stringify(body)), onCallResult: (a) => { observed.push(a); return true; } },
  );
  assert.equal(reply.statusCode, 200);
  assert.equal(observed.length, 1);
  assert.deepEqual(Object.keys(observed[0]).sort(), ['callerSessionId', 'machine', 'op', 'result']);
  assert.equal(observed[0].callerSessionId, LANE);
  assert.equal(observed[0].machine, 'example-host');
  assert.equal(observed[0].op, 'exec');
  assert.equal(observed[0].result.ok, false);
  assert.equal(reply.payload.error.programLane, true);
  // Everything else is exactly what the board's gate returned.
  const { programLane, ...rest } = reply.payload.error;
  assert.deepEqual(rest, body.error, 'only programLane is added');
  assert.equal(reply.payload.ok, false);

  // onCallResult false (a non-lane caller) adds nothing.
  const plain = await callHub(
    { callerSessionId: 'stranger', op: 'exec', machine: 'example-host' },
    { call: async () => JSON.parse(JSON.stringify(body)), onCallResult: () => false },
  );
  assert.equal('programLane' in plain.payload.error, false);
  assert.deepEqual(plain.payload, body);
});

test('a throwing onCallResult never changes the response (and is REPORTED)', async () => {
  const body = refusal();
  const warnings = [];
  const savedWarn = console.warn;
  console.warn = (msg) => warnings.push(String(msg));
  let reply;
  try {
    reply = await callHub(
      { callerSessionId: LANE, op: 'exec', machine: 'example-host' },
      { call: async () => JSON.parse(JSON.stringify(body)), onCallResult: () => { throw new Error('registry exploded'); } },
    );
  } finally {
    console.warn = savedWarn;
  }
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(reply.payload, body, 'the response is exactly what the bridge returned');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /onCallResult failed: registry exploded/);
});

test('with no observer wired, handleCall is byte-for-byte the reply from before the observer', async () => {
  const body = refusal();
  const reply = await callHub({ callerSessionId: LANE, op: 'exec', machine: 'example-host' }, { call: async () => JSON.parse(JSON.stringify(body)), onCallResult: null });
  assert.deepEqual(reply, { statusCode: 200, payload: body });
});

// ---------------------------------------------------------------------------------------------
// Board lane row: hub_ask
// ---------------------------------------------------------------------------------------------

test('the board lane row carries hub_ask from the registry, and null when there is none', () => {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE IF NOT EXISTS ctm_sessions (id TEXT PRIMARY KEY, title TEXT DEFAULT '', updated_at TEXT DEFAULT (datetime('now')))");
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prog-board';
  store.mutate('programCreate', { id: programId, slug: 'sa-watch', title: 'sa-watch', emCtmSessionId: 'em-board', charter: {}, createdAt: NOW });
  store.mutate('programMemberUpsert', { ctmSessionId: 'em-board', programId, role: 'em', ticketId: null, joinedAt: new Date(NOW).toISOString() });
  store.mutate('programLaneCreate', {
    ticketId: 'ticket-board', programId, slug: 'board-lane', title: 'Board lane', laneClass: 'implementation', whySession: 'multi_wp', ctmSessionId: LANE, createdAt: NOW,
  });

  try {
    configureLaneHubAsks(null);
    const plain = buildBoard(db, programId, {});
    assert.equal(plain.lanes.length, 1);
    assert.equal(plain.lanes[0].hub_ask, null, 'no registry wired → null');

    configureLaneHubAsks({ now: () => NOW, resolveLane: (id) => (id === LANE ? { programId, ticketId: 'ticket-board', laneSlug: 'board-lane', laneTitle: 'Board lane' } : null) });
    getLaneHubAsks().noteCallResult({ callerSessionId: LANE, machine: 'example-host', op: 'exec', result: refusal() });

    const withAsk = buildBoard(db, programId, {});
    assert.deepEqual(withAsk.lanes[0].hub_ask, {
      machine: 'example-host',
      tier: 'exec',
      ref: '1a2b3c4d',
      expires_at: new Date(NOW + LANE_HUB_ASK_TTL_MS).toISOString(),
    });
  } finally {
    configureLaneHubAsks(null);
    db.close();
  }
});

test.after(() => {
  configureLaneHubAsks(null);
  programState._deps = null;
});

})();

// ─────────────────────────────────────────────────────────────────────────────
// Folded from lane-hub-access-door.test.js (test-file-count ratchet: a test() in an existing file,
// not a new *.test.js). Wrapped in an IIFE so its module-level bindings cannot collide with
// this file's; the node:test registrations still run at load.
(() => {
// The EM-ONLY door that decides a lane's hub-access ask on the OWNER's own words. Every acceptance case is driven
// through the real door with a fake registry, a fake evidence reader and a SPY decider — so the cases
// pin the rule (not the wiring) and prove the decider is never reached on a refusal.
//
// Tier: unit. No store, no port, no process, no wall clock (the evidence reader is injected and the
// clock is fixed). The owner-words MATCHER is the real one (lib/program/owner-words-match.js), since
// the reason vocabulary the door relays is exactly its output.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createLaneHubAccessDoor } = require('../lib/api/programs/parts/lane-hub-access');
const { createLaneHubAsks } = require('../lib/program/lane-hub-asks');

const EM = 'em-session-1';
const PROGRAM = 'prog-1';
const NOW = 2_000_000;

// One registered ask, keyed to the lane. `servingMachine` has CTM's own host suffix, so its BASE name
// ("rack-2") is what a whole-word match may fire on (and "rack-2le" must not).
function makeAsk(overrides = {}) {
  return {
    askId: 'access:p-1',
    pendingId: 'p-1',
    programId: PROGRAM,
    ticketId: 'T-1',
    laneSessionId: 'lane-1',
    laneSlug: 'lane-a',
    servingMachine: 'rack-2-1a2b',
    servingName: 'Rack-2',
    tier: 'exec',
    shortRef: '1a2b3c4d',
    at: 1_000_000,
    expiresAt: 9_999_999,
    ...overrides,
  };
}

function makeLane() {
  return { ticketId: 'T-1', programId: PROGRAM, ctmSessionId: 'lane-1', machineId: 'rack-2-1a2b', slug: 'lane-a' };
}

// A door whose only real moving parts are the matcher and the rule under test.
function buildDoor({ ask = makeAsk(), lane = makeLane(), rows = [], submissions = [], isEm = true, decider } = {}) {
  const calls = { decided: [], cleared: [] };
  const door = createLaneHubAccessDoor({
    requireEm: (callerSessionId, programId) => {
      if (!isEm || callerSessionId !== EM || programId !== PROGRAM) {
        throw new Error('not_em');
      }
      return { role: 'em', programId: PROGRAM };
    },
    laneHubAsks: () => ({
      findForLane: () => ask,
      clear: (askId) => { calls.cleared.push(askId); return true; },
    }),
    ownerEvidence: () => ({ transcriptRows: rows, programmaticSubmissions: submissions }),
    decideAttested: async (input) => {
      calls.decided.push(input);
      return (decider || (() => ({ status: 200, payload: { ok: true, state: 'resolved', decision: 'allow' } })))(input);
    },
    getLane: () => lane,
    now: () => NOW,
  }).laneHubAccess;
  return { door, calls };
}

async function run(args) {
  const built = buildDoor(args);
  const res = await built.door({
    callerSessionId: EM, programId: PROGRAM, ticketId: 'T-1', decision: 'allow', quote: 'allow exec on rack-2',
    ...args.args,
  });
  return { res, calls: built.calls };
}

test('a TL (non-EM) caller is refused not_em and the decider is never called', async () => {
  const { door, calls } = buildDoor({ isEm: false });
  const res = await door({ callerSessionId: 'tl-session', programId: PROGRAM, ticketId: 'T-1', decision: 'allow', quote: 'allow exec on rack-2' });
  assert.equal(res.status, 403);
  assert.equal(res.payload.error, 'not_em');
  assert.equal(calls.decided.length, 0, 'the decider must never be reached');
});

test('no owner row carries the quote -> 422 quote_not_in_transcript', async () => {
  // The chat-approval door never answers a bare `quote_not_found`. With no freshness on the evidence the
  // store is treated as fresh, so the miss is named `quote_not_in_transcript` (with its window_start and
  // nearest rows).
  const { res, calls } = await run({ rows: [] });
  assert.equal(res.status, 422);
  assert.equal(res.payload.error, 'owner_words_required');
  assert.equal(res.payload.reason, 'quote_not_in_transcript');
  assert.notEqual(res.payload.reason, 'quote_not_found');
  assert.equal(res.payload.will_recheck, false, 'a fresh store will not change its answer by itself');
  assert.deepEqual(res.payload.detail.nearest_owner_rows, []);
  assert.ok(typeof res.payload.detail.window_start === 'string', JSON.stringify(res.payload.detail));
  assert.equal(calls.decided.length, 0);
});

test('the quote appears only in a non-human row -> 422 not_human', async () => {
  const { res } = await run({ rows: [{ text: 'allow exec on rack-2', at: 1_000_000, provenance: 'agent', row_ref: 'r9' }] });
  assert.equal(res.status, 422);
  assert.equal(res.payload.reason, 'not_human');
});

test('a programmatic submission carried the same words -> 422 programmatic_match', async () => {
  const { res } = await run({
    rows: [{ text: 'allow exec on rack-2', at: 1_000_000, provenance: 'human', row_ref: 'r1' }],
    submissions: [{ text: 'allow exec on rack-2', at: 1_000_000, preview: '', textHash: '' }],
  });
  assert.equal(res.status, 422);
  assert.equal(res.payload.reason, 'programmatic_match');
});

test('the owner row exists but names neither the machine nor the #ref -> 422 target_not_named', async () => {
  const { res, calls } = await run({
    rows: [{ text: 'yes, allow exec on epsilon', at: 1_000_000, provenance: 'human', row_ref: 'r1' }],
    args: { quote: 'allow exec on epsilon' },
  });
  assert.equal(res.status, 422);
  assert.equal(res.payload.reason, 'target_not_named');
  assert.equal(calls.decided.length, 0);
});

test('the quote naming the #shortRef is accepted', async () => {
  const { res, calls } = await run({ rows: [{ text: 'yes, approve #1a2b3c4d', at: 1_000_000, provenance: 'human', row_ref: 'r1' }], args: { quote: 'approve #1a2b3c4d' } });
  assert.equal(res.status, 200);
  assert.equal(calls.decided.length, 1);
});

test('the owner row was said before the ask (minus the echo skew) -> 422 said_before_ask', async () => {
  // ask.at = 1_000_000; a row 200 s earlier is older than ask.at - ECHO_SKEW_MS (120 s).
  const { res, calls } = await run({ rows: [{ text: 'allow exec on rack-2', at: 1_000_000 - 200_000, provenance: 'human', row_ref: 'r1' }] });
  assert.equal(res.status, 422);
  assert.equal(res.payload.reason, 'said_before_ask');
  assert.equal(calls.decided.length, 0);
});

test('a row inside the echo skew (at - 120 s) still counts', async () => {
  const { res, calls } = await run({ rows: [{ text: 'allow exec on rack-2', at: 1_000_000 - 120_000, provenance: 'human', row_ref: 'r1' }] });
  assert.equal(res.status, 200);
  assert.equal(calls.decided.length, 1);
});

test('an "allow" whose quote contains a negation is refused negated', async () => {
  const { res, calls } = await run({ rows: [{ text: 'never allow exec on rack-2', at: 1_000_000, provenance: 'human', row_ref: 'r1' }], args: { quote: 'never allow exec on rack-2' } });
  assert.equal(res.status, 422);
  assert.equal(res.payload.reason, 'negated');
  assert.equal(calls.decided.length, 0);
});

test('a negation does not block a deny', async () => {
  const { res, calls } = await run({ rows: [{ text: "don't allow exec on rack-2", at: 1_000_000, provenance: 'human', row_ref: 'r1' }], args: { quote: "don't allow exec on rack-2", decision: 'deny' } });
  assert.equal(res.status, 200);
  assert.equal(calls.decided.length, 1);
});

test('a valid owner quote decides once with the exact scope, the em-words assert, and clears the row', async () => {
  const { res, calls } = await run({ rows: [{ text: 'yes, allow exec on rack-2', at: 1_500_000, provenance: 'human', row_ref: 'r1' }], args: { quote: 'allow exec on rack-2' } });
  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.deepEqual(res.payload.decided, { machine: 'rack-2-1a2b', id: 'access:p-1', status: 200 });
  assert.equal(res.payload.row_ref, 'r1');
  assert.equal(res.payload.said_at, new Date(1_500_000).toISOString());
  assert.deepEqual(calls.cleared, ['access:p-1']);
  assert.equal(calls.decided.length, 1);
  assert.deepEqual(calls.decided[0], {
    body: { machine: 'rack-2-1a2b', id: 'access:p-1', decision: 'allow', ttlSec: 3600 },
    assert: `em-words:${EM}`,
  });
});

test('ttl_sec defaults to 3600 and is capped at 28800', async () => {
  const big = await run({ rows: [{ text: 'allow exec on rack-2', at: 1_000_000, provenance: 'human', row_ref: 'r1' }], args: { ttlSec: 999_999 } });
  assert.equal(big.calls.decided[0].body.ttlSec, 28800);
  const small = await run({ rows: [{ text: 'allow exec on rack-2', at: 1_000_000, provenance: 'human', row_ref: 'r1' }], args: { ttlSec: 600 } });
  assert.equal(small.calls.decided[0].body.ttlSec, 600);
});

test('the registry row is cleared on ANY 2xx decision (200 and queued 202), and kept on a refusal', async () => {
  const queued = await run({
    rows: [{ text: 'allow exec on rack-2', at: 1_000_000, provenance: 'human', row_ref: 'r1' }],
    decider: () => ({ status: 202, payload: { ok: true, state: 'queued' } }),
  });
  assert.equal(queued.res.status, 202);
  assert.deepEqual(queued.calls.cleared, ['access:p-1']);

  const refused = await run({
    rows: [{ text: 'allow exec on rack-2', at: 1_000_000, provenance: 'human', row_ref: 'r1' }],
    decider: () => ({ status: 409, payload: { ok: false, error: 'already_decided' } }),
  });
  assert.equal(refused.res.status, 409);
  assert.deepEqual(refused.calls.cleared, []);
});

test('no registered ask for the lane -> 409 no_hub_ask', async () => {
  const { door, calls } = buildDoor({ ask: null });
  const res = await door({ callerSessionId: EM, programId: PROGRAM, ticketId: 'T-1', decision: 'allow', quote: 'allow exec on rack-2' });
  assert.equal(res.status, 409);
  assert.equal(res.payload.error, 'no_hub_ask');
  assert.equal(calls.decided.length, 0);
});

test('an ask of another program is not decidable here -> 409 no_hub_ask', async () => {
  const { door, calls } = buildDoor({ ask: makeAsk({ programId: 'prog-OTHER' }) });
  const res = await door({ callerSessionId: EM, programId: PROGRAM, ticketId: 'T-1', decision: 'allow', quote: 'allow exec on rack-2' });
  assert.equal(res.status, 409);
  assert.equal(res.payload.error, 'no_hub_ask');
  assert.equal(calls.decided.length, 0);
});

test('a decision that is neither allow nor deny -> 400 invalid_decision', async () => {
  const { door } = buildDoor();
  const res = await door({ callerSessionId: EM, programId: PROGRAM, ticketId: 'T-1', decision: 'maybe', quote: 'allow exec on rack-2' });
  assert.equal(res.status, 400);
  assert.equal(res.payload.error, 'invalid_decision');
});

// The attested entry (`decideAttested`) has exactly ONE caller — the door — beyond its definition.
// A second caller (a route that decides on the EM's say-so) fails here with the file name.
test('grep pin: decideAttested is called from exactly one non-test lib file (the door)', () => {
  const libDir = path.join(__dirname, '..', 'lib');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.name.endsWith('.js')) continue;
      if (fs.readFileSync(full, 'utf8').includes('decideAttested(')) {
        offenders.push(path.relative(path.join(__dirname, '..'), full));
      }
    }
  };
  walk(libDir);
  const callers = offenders.filter((rel) => rel !== path.join('lib', 'owner-asks-decide.js'));
  assert.deepEqual(callers, [path.join('lib', 'api', 'programs', 'parts', 'lane-hub-access.js')]);
});

// ─── The door against the REAL registry (lib/program/lane-hub-asks.js) ───────────────────────
//
// The door's machine handling is only right if it agrees with the registry it reads. These cases feed a
// REAL refusal through `noteCallResult` (exactly how lib/api/hub-bridge.js hands one in) and a lane
// whose OWN `machineId` is a DIFFERENT machine — the lane CALLS the hub; the ask lives on the SERVING
// machine, so the two must never be conflated (bug-a), and the owner types the DISPLAY name, never the
// gate's instance id (bug-b).

const LANE_SESS = 'lane-session-1';
// The lane's OWN machine (the caller). The ask is on another machine.
const LANE_MACHINE = 'rack-2-1a2b';
// The serving machine's instance id (what the gate reports) and its display name (what the owner types).
const SERVING_MACHINE = 'ctm-Example-Host.local-3456';
const OTHER_MACHINE = 'ctm-Other-Host.local-3456';

/** One real `hub_grant_required` refusal, as lib/api/hub-bridge.js hands it to the registry. */
function refusal({ servingMachine = SERVING_MACHINE, servingName = 'example-host', pendingId = 'p-1', shortRef = '1a2b3c4d', tier = 'exec' } = {}) {
  return {
    ok: false,
    error: {
      code: 'hub_grant_required', servingMachine, servingName, pendingId, shortRef,
      askTitle: `${tier} on ${servingName}`, askExpiresAt: 9_999_999, tier,
    },
  };
}

/** A door over the REAL registry, fed `records` (refusals) and a lane whose machine is NOT the ask's. */
function buildRealDoor({ records = [], rows = [], decider } = {}) {
  const calls = { decided: [] };
  const registry = createLaneHubAsks({
    now: () => NOW,
    resolveLane: (sid) => (sid === LANE_SESS
      ? { programId: PROGRAM, ticketId: 'T-1', laneSlug: 'lane-a', laneTitle: 'Lane A' }
      : null),
  });
  for (const result of records) {
    registry.noteCallResult({ callerSessionId: LANE_SESS, machine: LANE_MACHINE, op: 'exec', result });
  }
  const door = createLaneHubAccessDoor({
    requireEm: (callerSessionId, programId) => {
      if (callerSessionId !== EM || programId !== PROGRAM) throw new Error('not_em');
      return { role: 'em', programId: PROGRAM };
    },
    laneHubAsks: () => registry,
    ownerEvidence: () => ({ transcriptRows: rows, programmaticSubmissions: [] }),
    decideAttested: async (input) => {
      calls.decided.push(input);
      return (decider || (() => ({ status: 200, payload: { ok: true, state: 'resolved' } })))(input);
    },
    // The lane's own machine is the CALLER's — and it is NOT where the ask lives.
    getLane: () => ({ ticketId: 'T-1', programId: PROGRAM, ctmSessionId: LANE_SESS, machineId: LANE_MACHINE, slug: 'lane-a' }),
    now: () => NOW,
  }).laneHubAccess;
  return { door, calls };
}

async function runReal({ records, rows, decider, args } = {}) {
  const built = buildRealDoor({ records, rows, decider });
  const res = await built.door({
    callerSessionId: EM, programId: PROGRAM, ticketId: 'T-1', decision: 'allow', quote: 'approve exec on example-host',
    ...args,
  });
  return { res, calls: built.calls };
}

test('the quote naming the ask\'s DISPLAY name decides on the ask\'s SERVING machine, not the lane\'s', async () => {
  const { res, calls } = await runReal({
    records: [refusal()],
    rows: [{ text: 'approve exec on example-host', at: 1_900_000, provenance: 'human', row_ref: 'r1' }],
    args: { quote: 'approve exec on example-host' },
  });
  assert.equal(res.status, 200);
  assert.equal(calls.decided.length, 1);
  assert.deepEqual(calls.decided[0], {
    body: { machine: SERVING_MACHINE, id: 'access:p-1', decision: 'allow', ttlSec: 3600 },
    assert: `em-words:${EM}`,
  });
});

test('a quote naming the lane\'s OWN machine (not the ask) is target_not_named', async () => {
  const { res, calls } = await runReal({
    records: [refusal()],
    rows: [{ text: 'approve on rack-2', at: 1_900_000, provenance: 'human', row_ref: 'r1' }],
    args: { quote: 'approve on rack-2' },
  });
  assert.equal(res.status, 422);
  assert.equal(res.payload.reason, 'target_not_named');
  assert.equal(calls.decided.length, 0);
});

test('the body machine selects the ask when the lane has asks on two machines', async () => {
  const records = [
    refusal({ servingMachine: SERVING_MACHINE, servingName: 'example-host', pendingId: 'p-1', shortRef: '1a2b3c4d' }),
    refusal({ servingMachine: OTHER_MACHINE, servingName: 'Rack-2', pendingId: 'p-2', shortRef: '9f8e7d6c' }),
  ];
  const rows = [
    { text: 'approve exec on example-host', at: 1_900_000, provenance: 'human', row_ref: 'r1' },
    { text: 'approve on Rack-2', at: 1_900_100, provenance: 'human', row_ref: 'r2' },
  ];
  // machine:'example-host' selects the example-host ask...
  const byName = await runReal({ records, rows, args: { machine: 'example-host', quote: 'approve exec on example-host' } });
  assert.equal(byName.res.status, 200);
  assert.equal(byName.calls.decided[0].body.machine, SERVING_MACHINE);
  assert.equal(byName.calls.decided[0].body.id, 'access:p-1');
  // ...machine:'Rack-2' the other...
  const byOther = await runReal({ records, rows, args: { machine: 'Rack-2', quote: 'approve on Rack-2' } });
  assert.equal(byOther.res.status, 200);
  assert.equal(byOther.calls.decided[0].body.machine, OTHER_MACHINE);
  assert.equal(byOther.calls.decided[0].body.id, 'access:p-2');
  // ...and with NO machine the lane's NEWEST unexpired ask wins (Rack-2 was recorded last).
  const byNewest = await runReal({ records, rows, args: { quote: 'approve on Rack-2' } });
  assert.equal(byNewest.res.status, 200);
  assert.equal(byNewest.calls.decided[0].body.machine, OTHER_MACHINE);
  assert.equal(byNewest.calls.decided[0].body.id, 'access:p-2');
});

})();
