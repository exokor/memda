'use strict';

// @test-inputs: ../lib/program/lane-denials.js ../lib/program/lane-approvals.js ../lib/program/lane-liveness.js ../lib/program/progress-ledger.js ../lib/program/events-render.js ../lib/claude-approval-hook-route.js ../lib/approval-hook.js ../lib/native-lead-settings.js ../lib/storage/program-store.js

// Plus the meta-test.
//
// Tier: unit. An in-memory better-sqlite3 drives the REAL program store (the same fixture
// tests/lane-approvals.test.js and tests/program-progress-ledger.test.js use), so nothing here calls
// `db.initDb()` and no live state is touched. The EM program-event router is a captured stub handed to
// the module through `denialDeps`; the route is exercised through its real exported function, never a
// live server.

const assert = require('node:assert/strict');
const { describe, test, beforeEach, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const laneDenials = require('../lib/program/lane-denials');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { ledgerRowFor, LEDGER_REASONS } = require('../lib/program/progress-ledger');
const { eventLineBody } = require('../lib/program/events-render');
const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
const approvalHook = require('../lib/approval-hook');
const { redactApprovalText } = require('../lib/approval-ai-refinement');
const {
  readExplicitNativeLeadSettings, mergeNativeLeadSettings,
} = require('../lib/native-lead-settings');

const OPEN_DBS = [];
after(() => { for (const db of OPEN_DBS) db.close(); });

const AT = '2026-12-05T02:00:00.000Z';

/** A program with ONE open lane (`sess-tl`) and its EM (`sess-em`), through the real store. */
function openWorld({ ctmSessionId = 'sess-tl' } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: 'sess-em', charterJson: '{}', createdAt: AT,
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    ctmSessionId, createdAt: AT,
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId, programId, role: 'tl', ticketId, joinedAt: AT });
  mutate('programMemberUpsert', { ctmSessionId: 'sess-em', programId, role: 'em', ticketId: null, joinedAt: AT });
  return { db, store, mutate, programId, ticketId, tl: ctmSessionId, em: 'sess-em' };
}

/** The captured EM event router (`{enqueue}` is the ONE method the module uses). */
function captureRouter() {
  const events = [];
  return { events, router: { enqueue: async (event) => { events.push(event); return events.length; } } };
}

/** A Claude Code 2.1.337 `PermissionDenied` payload, at its documented shape. */
function deniedPayload(over = {}) {
  return {
    session_id: 'sess-tl', cwd: '/repo', permission_mode: 'auto',
    hook_event_name: 'PermissionDenied',
    tool_name: 'Bash', tool_input: { command: 'rm -rf /' },
    tool_use_id: 'toolu_1', reason: '[Destructive or Unwanted Actions]',
    ...over,
  };
}

/** One post through the REAL route function. */
function post(w, payload, { decision = {}, denialDeps } = {}) {
  return resolveClaudeApprovalHookResponse({
    context: approvalHook.contextFromHookPayload(payload),
    payload,
    decision,
    session: { id: payload.session_id },
    denialDeps: denialDeps || { db: w.db, router: w.router },
  });
}

beforeEach(() => { laneDenials._resetForTests(); });

// The kind table --------------------------------------------------------------------------

describe('classifyReason', () => {
  test('the two documented no-verdict forms — and only those — are no_verdict', () => {
    assert.equal(laneDenials.classifyReason('Auto mode could not evaluate this action'), 'no_verdict');
    assert.equal(laneDenials.classifyReason('Auto mode could not evaluate this action (server error)'), 'no_verdict');
    assert.equal(laneDenials.classifyReason('Classifier unavailable'), 'no_verdict');
    // Trimmed first: the vendor's own sentence with trailing whitespace is the same kind.
    assert.equal(laneDenials.classifyReason('  Classifier unavailable\n'), 'no_verdict');
  });

  test('a classifier verdict, and every unrecognised form, is classifier (never dropped)', () => {
    assert.equal(laneDenials.classifyReason('[Destructive or Unwanted Actions]'), 'classifier');
    assert.equal(laneDenials.classifyReason(''), 'classifier');
    assert.equal(laneDenials.classifyReason(undefined), 'classifier');
    assert.equal(laneDenials.classifyReason(null), 'classifier');
    assert.equal(laneDenials.classifyReason(42), 'classifier');
    // A near-miss in CASE is not the vendor's literal, so it stays a classifier verdict (surfaced).
    assert.equal(laneDenials.classifyReason('classifier unavailable'), 'classifier');
    // ...while the documented prefix itself matches even with no trailing text.
    assert.equal(laneDenials.classifyReason('Auto mode could not evaluate'), 'no_verdict');
  });
});

// A non-lane session changes nothing ----------------------------------------------------

describe('non-lane sessions', () => {
  test('a PermissionDenied payload for a session that is not a lane records nothing and still answers {}', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const payload = deniedPayload({ session_id: 'sess-stranger' });
    const result = await post(w, payload, { denialDeps: { db: w.db, router } });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(result.parked, false);
    assert.equal(result.reasonCode, 'permission_denied_recorded');
    assert.equal(events.length, 0);
    assert.equal(laneDenials.readOpenDenial(w.ticketId), null);
  });

  test('flag CTM_PROGRAM_TL_DECISIONS=0: a lane denial is a no-op too (no EM decider)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const prev = process.env.CTM_PROGRAM_TL_DECISIONS;
    process.env.CTM_PROGRAM_TL_DECISIONS = '0';
    try {
      const result = await post(w, deniedPayload(), { denialDeps: { db: w.db, router } });
      assert.equal(result.route, 'pass');
      assert.equal(result.reasonCode, 'permission_denied_recorded');
      assert.equal(events.length, 0);
      assert.equal(laneDenials.openDenialFor(w.ticketId), null);
    } finally {
      if (prev === undefined) delete process.env.CTM_PROGRAM_TL_DECISIONS;
      else process.env.CTM_PROGRAM_TL_DECISIONS = prev;
    }
  });
});

// The event ----------------------------------------------------------------------------

describe('the lane.denial event', () => {
  test('one payload enqueues exactly ONE event to the EM, with every field it carries', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const result = await post(w, deniedPayload(), {
      decision: { decision: 'ask', reason: 'needs a human look' },
      denialDeps: { db: w.db, router },
    });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(events.length, 1);
    const [ev] = events;
    assert.equal(ev.kind, 'lane.denial');
    assert.equal(ev.programId, w.programId);
    assert.equal(ev.target, 'sess-em', 'addressed to the lane EM, never the lane');
    assert.deepEqual(Object.keys(ev.payload).sort(),
      ['at', 'command', 'denial_id', 'input_hash', 'kind', 'reason', 'slug', 'ticket_id', 'tier', 'tool_name'].sort());
    assert.equal(ev.payload.denial_id, 'den:toolu_1');
    assert.equal(ev.payload.ticket_id, w.ticketId);
    assert.equal(ev.payload.slug, 'lane-one');
    assert.equal(ev.payload.tool_name, 'Bash');
    assert.equal(ev.payload.command, 'rm -rf /');
    assert.equal(ev.payload.reason, '[Destructive or Unwanted Actions]');
    assert.equal(ev.payload.kind, 'classifier');
    assert.equal(ev.payload.tier, 'em');
    assert.match(ev.payload.input_hash, /^[0-9a-f]{64}$/);
    assert.ok(Number.isFinite(ev.payload.at) && ev.payload.at > 0);
    // the board chip reads the same entry, aged against an injected clock
    assert.deepEqual(laneDenials.readOpenDenial(w.ticketId, ev.payload.at + 61_000),
      { denial_id: 'den:toolu_1', kind: 'classifier', tier: 'em', age_s: 61 });
  });

  test('a second identical payload while the denial is open enqueues NOTHING', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const denialDeps = { db: w.db, router };
    await post(w, deniedPayload(), { denialDeps });
    await post(w, deniedPayload(), { denialDeps });
    await post(w, deniedPayload(), { denialDeps });
    assert.equal(events.length, 1);
  });

  test('a SUPPLIED CTM verdict tiers through lane-approvals#approvalTier (one table); an empty one is null', async () => {
    const cases = [
      // The auto-mode `PermissionDenied` path never runs decideApproval, so an empty
      // verdict is NOT fabricated into 'auto' — it records null and recomputes the tier.
      [{}, null],
      [{ decision: 'ask', reason: 'x' }, 'em'],
      [{ decision: 'ask', reasonCode: 'protected_path_write' }, 'owner'],
      [{ decision: 'ask', cls: ['destructive'] }, 'owner'],
    ];
    for (const [decision, tier] of cases) {
      laneDenials._resetForTests();
      const w = openWorld();
      const { events, router } = captureRouter();
      await post(w, deniedPayload(), { decision, denialDeps: { db: w.db, router } });
      assert.equal(events[0].payload.tier, tier, `decision=${JSON.stringify(decision)}`);
    }
  });

  test('shape: the same input with a DIFFERENT tool_use_id is still the same denial (the key is (session, hash))', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const denialDeps = { db: w.db, router };
    await post(w, deniedPayload({ tool_use_id: 'toolu_first' }), { denialDeps });
    const second = await post(w, deniedPayload({ tool_use_id: 'toolu_second' }), { denialDeps });
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.denial_id, 'den:toolu_first');
    assert.equal(second.route, 'pass');
  });

  test('shape: a DIFFERENT input on the same lane mints a second event and the chip names the newest', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const denialDeps = { db: w.db, router };
    await post(w, deniedPayload(), { denialDeps });
    await post(w, deniedPayload({ tool_use_id: 'toolu_2', tool_input: { command: 'git push --force' } }), { denialDeps });
    assert.equal(events.length, 2);
    assert.equal(events[1].payload.denial_id, 'den:toolu_2');
    assert.equal(laneDenials.openDenialFor(w.ticketId).denial_id, 'den:toolu_2', 'the ticket names the newest');
    // ...and the OLDER one is still open by its own id.
    assert.equal(laneDenials.openDenialById('den:toolu_1').ticketId, w.ticketId);
  });

  test('shape: no tool_use_id → the id falls back to den:<inputHash prefix>', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    await post(w, deniedPayload({ tool_use_id: '' }), { denialDeps: { db: w.db, router } });
    assert.equal(events.length, 1);
    assert.match(events[0].payload.denial_id, /^den:[0-9a-f]{16}$/);
    assert.equal(events[0].payload.denial_id, `den:${events[0].payload.input_hash.slice(0, 16)}`);
  });

  test('shape: a denial for an UNMAPPED tool is recorded (the branch runs before the unmapped pass-through)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const payload = deniedPayload({ tool_name: 'FutureTool', tool_input: { alpha: 1 }, tool_use_id: 'toolu_unknown' });
    // The premise: this context IS unmapped, so a branch placed after the `context.unmapped` return
    // would silently drop the denial.
    assert.equal(approvalHook.contextFromHookPayload(payload).unmapped, true);
    const result = await post(w, payload, { denialDeps: { db: w.db, router } });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.tool_name, 'FutureTool');
    assert.equal(events[0].payload.denial_id, 'den:toolu_unknown');
    assert.ok(events[0].payload.command.length > 0, 'the summary falls back to the tool input');
  });
});

// CTM's own PreToolUse deny --------------------------------------------------------

describe('CTM\'s own PreToolUse deny is a denial too (kind ctm_hook)', () => {
  test('a program-lane hard-floor deny mints kind ctm_hook and the deny is unchanged', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const payload = {
      session_id: w.tl, cwd: '/repo', hook_event_name: 'PreToolUse',
      tool_name: 'Bash', tool_input: { command: 'git push --force' }, tool_use_id: 'toolu_ctm',
    };
    const result = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload,
      session: { id: w.tl },
      decision: { decision: 'deny', decidedBy: 'policy', reason: 'lead-work budget' },
      denialDeps: { db: w.db, router },
    });
    assert.equal(result.route, 'deny');
    assert.equal(result.responseBody.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(result.responseBody.hookSpecificOutput.permissionDecisionReason, 'lead-work budget');
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.kind, 'ctm_hook');
    assert.equal(events[0].payload.reason, 'lead-work budget');
  });

  test('failure path: a deny whose enqueue rejects still returns the deny untouched', async () => {
    const w = openWorld();
    const router = { enqueue: async () => { throw new Error('store down'); } };
    const payload = {
      session_id: w.tl, cwd: '/repo', hook_event_name: 'PreToolUse',
      tool_name: 'Bash', tool_input: { command: 'x' }, tool_use_id: 'toolu_ctm',
    };
    const result = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload,
      session: { id: w.tl },
      decision: { decision: 'deny', decidedBy: 'policy', reason: 'no' },
      denialDeps: { db: w.db, router },
    });
    assert.equal(result.route, 'deny');
    assert.equal(result.responseBody.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(laneDenials.readOpenDenial(w.ticketId).denial_id, 'den:toolu_ctm');
  });
});

// No verdict loses the review ----------------------------------------------------------

describe('no-verdict → review_lost', () => {
  test('each no-verdict reason sets session._laneReviewLost and the liveness carries review_lost', async () => {
    for (const reason of ['Auto mode could not evaluate this action (dangerous)', 'Classifier unavailable']) {
      laneDenials._resetForTests();
      const w = openWorld();
      const { events, router } = captureRouter();
      const session = { id: w.tl };
      const payload = deniedPayload({ reason });
      const result = await resolveClaudeApprovalHookResponse({
        context: approvalHook.contextFromHookPayload(payload), payload, decision: {}, session,
        denialDeps: { db: w.db, router },
      });
      assert.equal(result.route, 'pass');
      assert.equal(events.length, 1);
      assert.equal(events[0].payload.kind, 'no_verdict', reason);
      assert.deepEqual(session._laneReviewLost,
        { at: events[0].payload.at, denial_id: events[0].payload.denial_id });
      const live = laneLiveness(session);
      assert.equal(live.state, 'live');
      assert.equal(live.review_lost, true);
      assert.equal(live.review_lost_denial_id, events[0].payload.denial_id);
    }
  });

  test('a classifier reason leaves the liveness byte-for-byte as it was', async () => {
    const w = openWorld();
    const { router } = captureRouter();
    const session = { id: w.tl };
    const payload = deniedPayload();
    await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload), payload, decision: {}, session,
      denialDeps: { db: w.db, router },
    });
    assert.equal(session._laneReviewLost, undefined);
    assert.deepEqual(laneLiveness(session), { state: 'live', parked_at: null, park_reason: null });
  });

  test('a non-live session (parked) carries no review_lost — the flag rides a LIVE verdict', () => {
    const parked = { id: 's1', _restoreDeferred: true, _lifecycleState: 'parked', _laneReviewLost: { at: 1, denial_id: 'den:x' } };
    assert.deepEqual(laneLiveness(parked), { state: 'parked', parked_at: null, park_reason: null });
  });

  test('a malformed _laneReviewLost (not an object) is "no flag" — never an invented review_lost', () => {
    assert.deepEqual(laneLiveness({ id: 's', _laneReviewLost: 'yes' }), { state: 'live', parked_at: null, park_reason: null });
  });
});

// The ledger and the EM line -----------------------------------------------------------

describe('ledger and EM line', () => {
  test('LEDGER_REASONS carries lane_denied immediately after lane_blocked_dialog', () => {
    const index = LEDGER_REASONS.indexOf('lane_denied');
    assert.notEqual(index, -1, 'lane_denied is a ledger reason');
    assert.equal(LEDGER_REASONS[index - 1], 'lane_blocked_dialog');
  });

  test('the ledger row for a lane with an open denial is needs_em/lane_denied with the id and kind', async () => {
    const w = openWorld();
    const { router } = captureRouter();
    const session = { id: w.tl };
    const payload = deniedPayload({ reason: 'Classifier unavailable', tool_use_id: 'toolu_lost' });
    await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload), payload, decision: {}, session,
      denialDeps: { db: w.db, router },
    });
    const row = ledgerRowFor(
      { ticketId: w.ticketId, slug: 'lane-one', createdAt: AT, stallCount: 0 }, [], {}, Date.now(),
    );
    assert.equal(row.reason, 'lane_denied');
    assert.equal(row.needs_em, true);
    assert.equal(row.denial_id, 'den:toolu_lost');
    assert.equal(row.denial_kind, 'no_verdict');
    assert.ok(!Number.isNaN(Date.parse(row.since)), `since must be an ISO stamp, got ${row.since}`);
  });

  test('a lane with no open denial keeps today\'s row (no denial_id key)', () => {
    const row = ledgerRowFor({ ticketId: 't-none', slug: 'lane-x', createdAt: AT, stallCount: 0 }, [], {}, Date.now());
    assert.equal(row.reason, null);
    assert.equal(row.needs_em, false);
    assert.equal('denial_id' in row, false);
  });

  test('the EM line matches the pinned wording verbatim', () => {
    const line = eventLineBody({
      kind: 'lane.denial',
      payload: {
        slug: 'lane-one', ticket_id: 't1', denial_id: 'den:abc', tool_name: 'Bash',
        command: 'rm -rf /', reason: '[Destructive or Unwanted Actions]', kind: 'classifier',
      },
    });
    assert.equal(line,
      'lane lane-one had a tool call refused (classifier): Bash rm -rf / — reason [Destructive or Unwanted Actions] — answer with memda_program_lane_denial {ticket_id, denial_id:den:abc, decision: allow|deny|relaunch}');
  });

  test('a no_verdict EM line adds the relaunch clause before the answer hint', () => {
    const line = eventLineBody({
      kind: 'lane.denial',
      payload: { slug: 'lane-one', denial_id: 'den:x', tool_name: 'Bash', command: 'rm -rf /', reason: 'Classifier unavailable', kind: 'no_verdict' },
    });
    assert.ok(line.includes('— its auto-mode check is lost; relaunch it'), line);
    assert.ok(line.includes('— answer with memda_program_lane_denial {ticket_id, denial_id:den:x,'), line);
  });

  test('a denial payload with no reason and no id still renders one line (never a bare "lane :")', () => {
    const line = eventLineBody({ kind: 'lane.denial', payload: { slug: 'lane-one' } });
    assert.ok(line.startsWith('lane lane-one had a tool call refused (classifier): '), line);
    assert.ok(!line.includes('reason'), line);
    assert.ok(!line.includes('denial_id'), line);
  });
});

// Redaction ---------------------------------------------------------------------------

describe('command redaction', () => {
  test('the event command is masked by the SAME redactApprovalText the approval pipeline uses', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    // A fresh test-only bearer token per run, in the `sk-` shape the redactor must mask; the home
    // path uses the reserved `example-` fixture prefix.
    const fakeToken = `sk-${require('node:crypto').randomBytes(8).toString('hex')}`;
    const toolInput = {
      command: `curl -H "Authorization: Bearer ${fakeToken}" https://x/y --user alice@example.com -o /Users/example/out`,
    };
    await post(w, deniedPayload({ tool_input: toolInput, tool_use_id: 'toolu_secret' }), {
      denialDeps: { db: w.db, router },
    });
    const command = events[0].payload.command;
    assert.ok(command.includes('<secret>'), command);
    assert.ok(command.includes('<email>'), command);
    assert.ok(command.includes('/Users/<user>'), command);
    assert.ok(!command.includes(fakeToken), command);
    assert.ok(!command.includes('alice@example.com'), command);
    assert.ok(!command.includes('/Users/example'), command);
  });

  test('the redacted summary is what the approval pipeline computes for the same tool input', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const toolInput = { command: 'psql postgres://u:p@host.invalid/db' };
    await post(w, deniedPayload({ tool_input: toolInput, tool_use_id: 'toolu_redact' }), {
      denialDeps: { db: w.db, router },
    });
    assert.equal(events[0].payload.command, redactApprovalText('psql postgres://u:p@host.invalid/db'));
  });
});

// --- the meta-test: no storm --------------------------------------------------------------------

describe('meta: 50 identical posts mint exactly one event and one open denial', () => {
  test('sequential posts', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const denialDeps = { db: w.db, router };
    for (let i = 0; i < 50; i += 1) {
      const result = await post(w, deniedPayload(), { denialDeps });
      assert.equal(result.route, 'pass');
      assert.deepEqual(result.responseBody, {});
    }
    assert.equal(events.length, 1);
    assert.equal(laneDenials.openDenialFor(w.ticketId).denial_id, 'den:toolu_1');
    assert.equal(laneDenials.openDenialById('den:toolu_1').ticketId, w.ticketId);
  });

  test('a concurrent burst is deduped too (the entry is published before the enqueue awaits)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const denialDeps = { db: w.db, router };
    const results = await Promise.all(Array.from({ length: 50 }, () => post(w, deniedPayload(), { denialDeps })));
    assert.equal(events.length, 1);
    for (const result of results) {
      assert.equal(result.route, 'pass');
      assert.deepEqual(result.responseBody, {});
    }
    assert.equal(laneDenials.readOpenDenial(w.ticketId).denial_id, 'den:toolu_1');
  });
});

// --- failure paths and the router wiring --------------------------------------------------------

describe('failure paths', () => {
  test('an enqueue that rejects is REPORTED, the hook still answers {}, and the denial stays open', async () => {
    const w = openWorld();
    const router = { enqueue: async () => { throw new Error('store down'); } };
    const result = await post(w, deniedPayload(), { denialDeps: { db: w.db, router } });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(laneDenials.readOpenDenial(w.ticketId).denial_id, 'den:toolu_1');
  });

  test('no router installed → recorded in memory only, the hook still answers {}', async () => {
    const w = openWorld();
    const result = await post(w, deniedPayload(), { denialDeps: { db: w.db } });
    assert.equal(result.route, 'pass');
    assert.deepEqual(result.responseBody, {});
    assert.equal(laneDenials.readOpenDenial(w.ticketId).denial_id, 'den:toolu_1');
  });

  test('installDenialRouter binds the ONE router a later recordDenial uses (and a falsy router clears it)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    assert.equal(laneDenials.installDenialRouter(router), router);
    await post(w, deniedPayload(), { denialDeps: { db: w.db } });
    assert.equal(events.length, 1, 'the installed router is used when no denialDeps.router is given');
    assert.equal(laneDenials.installDenialRouter(null), null);
    await post(w, deniedPayload({ tool_use_id: 'toolu_2' }), { denialDeps: { db: w.db } });
    assert.equal(events.length, 1, 'a cleared router records nothing more');
  });

  test('a circular tool_input still hashes and records (the hash falls back, never throws)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const circular = { command: 'x' };
    circular.self = circular;
    const result = await post(w, deniedPayload({ tool_input: circular, tool_use_id: '' }), {
      denialDeps: { db: w.db, router },
    });
    assert.equal(result.route, 'pass');
    assert.equal(events.length, 1);
    assert.match(events[0].payload.input_hash, /^[0-9a-f]{64}$/);
  });

  test('a tool_input-free payload (tool_input undefined) still records', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    await post(w, deniedPayload({ tool_input: undefined, tool_use_id: 'toolu_bare' }), {
      denialDeps: { db: w.db, router },
    });
    assert.equal(events.length, 1);
    // No primary argument and no JSON body: the summary is the tool name alone, never an empty string.
    assert.equal(events[0].payload.command, 'Bash');
    assert.match(events[0].payload.input_hash, /^[0-9a-f]{64}$/);
  });

  test('an explicit deps.lane is used verbatim (no store lookup)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const outcome = await laneDenials.recordDenial({
      session: { id: 'not-a-member' },
      toolName: 'Bash', toolInput: { command: 'ls' }, toolUseId: 'toolu_manual',
      reason: '[Destructive or Unwanted Actions]', source: 'auto_mode',
    }, {
      db: w.db, router,
      lane: { ticketId: w.ticketId, programId: w.programId, slug: 'lane-one', emSessionId: 'sess-em' },
    });
    assert.equal(outcome.recorded, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].target, 'sess-em');
    assert.equal(events[0].payload.ticket_id, w.ticketId);
  });
});

// Only CTM's OWN deny records, and a failed record never changes the answer --

describe('only CTM\'s own deny records; a failed record never changes the answer', () => {
  // A park that comes back 'deny' is the human DECIDING this call. Re-recording it would mint a
  // `lane.denial` asking the EM to answer the deny it just gave.
  test('a park answered "deny" in a program lane mints ZERO lane.denial events', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const payload = {
      session_id: 'sess-tl', cwd: '/repo', hook_event_name: 'PreToolUse', permission_mode: 'default',
      tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, tool_use_id: 'toolu_park',
    };
    const parkLabels = [];
    const result = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload,
      decision: { decision: 'ask', decidedBy: 'verifier', reason: 'needs a human look' },
      session: { id: 'sess-tl' },
      park: async (label) => { parkLabels.push(label); return 'deny'; },
      denialDeps: { db: w.db, router },
    });
    assert.equal(result.route, 'deny');
    assert.equal(result.parked, true);
    assert.equal(parkLabels.length, 1, 'the human was asked exactly once');
    assert.equal(events.length, 0, 'the answer IS the EM decision — never a second lane.denial');
    assert.equal(laneDenials.readOpenDenial(w.ticketId), null);
  });

  test('CTM\'s OWN unparked deny still mints ONE lane.denial (kind ctm_hook)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const payload = {
      session_id: 'sess-tl', cwd: '/repo', hook_event_name: 'PreToolUse', permission_mode: 'default',
      tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, tool_use_id: 'toolu_ctm',
    };
    const result = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload,
      decision: { decision: 'deny', decidedBy: 'blocklist', reasonCode: 'policy_deny', reason: 'blocked by CTM' },
      session: { id: 'sess-tl' },
      park: async () => { throw new Error('an objective deny is never parked'); },
      denialDeps: { db: w.db, router },
    });
    assert.equal(result.route, 'deny');
    assert.equal(result.parked, false);
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.kind, 'ctm_hook');
    assert.equal(events[0].payload.tool_name, 'Bash');
  });

  test('a throw inside recordDenial is REPORTED and never rejects (record_failed, no event)', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const errors = [];
    const origError = console.error;
    console.error = (...args) => { errors.push(args.join(' ')); };
    let outcome;
    try {
      outcome = await laneDenials.recordDenial({
        session: { id: 'sess-tl' }, toolName: 'Bash', toolInput: { command: 'ls' },
        toolUseId: 'toolu_boom', reason: 'r', source: 'auto_mode',
      }, {
        db: w.db,
        router,
        lane: { ticketId: w.ticketId, programId: w.programId, slug: 'lane-one', emSessionId: 'sess-em' },
        now: () => { throw new Error('clock exploded'); },
      });
    } finally {
      console.error = origError;
    }
    assert.equal(outcome.recorded, false);
    assert.equal(outcome.error, 'record_failed');
    assert.equal(events.length, 0);
    assert.ok(errors.some((line) => line.includes('[lane-denials] record_failed session=sess-tl reason=clock exploded')), errors.join('|'));
  });

  test('a throwing enqueue never changes CTM\'s own deny body', async () => {
    const w = openWorld();
    const router = { enqueue: async () => { throw new Error('store down'); } };
    const payload = {
      session_id: 'sess-tl', cwd: '/repo', hook_event_name: 'PreToolUse', permission_mode: 'default',
      tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, tool_use_id: 'toolu_ctm2',
    };
    const decision = { decision: 'deny', decidedBy: 'blocklist', reasonCode: 'policy_deny', reason: 'blocked by CTM' };
    const result = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload, decision, session: { id: 'sess-tl' }, denialDeps: { db: w.db, router },
    });
    assert.equal(result.route, 'deny');
    assert.equal(result.parked, false);
    assert.deepEqual(result.responseBody, approvalHook.hookResponseBody({
      _route: 'deny', permissionDecision: 'deny', permissionDecisionReason: 'blocked by CTM',
    }));
  });
});

// The hook settings carrier ---------------------------------------------------

describe('hook settings', () => {
  test('buildClaudeHookSettings carries hooks.PermissionDenied[0].matcher === "*" in BOTH modes', () => {
    for (const opts of [{}, { permissionRequest: true }, { questionHook: false }, { permissionRequest: true, questionHook: false }]) {
      const settings = JSON.parse(approvalHook.buildClaudeHookSettings(3456, opts));
      assert.ok(Array.isArray(settings.hooks.PermissionDenied), JSON.stringify(opts));
      assert.equal(settings.hooks.PermissionDenied[0].matcher, '*', JSON.stringify(opts));
      // the SAME command-hook object as PreToolUse (never a second transport)
      assert.deepEqual(settings.hooks.PermissionDenied[0].hooks[0], settings.hooks.PreToolUse[0].hooks[0]);
      assert.equal(settings.hooks.PermissionDenied[0].hooks[0].type, 'command');
    }
  });

  test('a native lead\'s generated settings carry the same PermissionDenied entry', () => {
    const inline = approvalHook.buildClaudeHookSettings(3457, { token: 'lead-token' });
    const explicit = readExplicitNativeLeadSettings({ launchArgs: ['--settings', inline], cwd: '/repo' });
    assert.equal(explicit.source.kind, 'inline');
    const merged = mergeNativeLeadSettings({
      baseSettings: explicit.settings,
      generatedEnv: {
        ANTHROPIC_BASE_URL: 'https://127.0.0.1:1/native-lead/v1',
        CLAUDE_CODE_CLIENT_CERT: '/attempt/client.pem',
        CLAUDE_CODE_CLIENT_KEY: '/attempt/client-key.pem',
        NODE_EXTRA_CA_CERTS: '/attempt/ca.pem',
      },
    });
    assert.ok(Array.isArray(merged.hooks.PermissionDenied), 'the entry survives the merge');
    assert.equal(merged.hooks.PermissionDenied[0].matcher, '*');
    assert.deepEqual(merged.hooks.PermissionDenied[0].hooks[0], merged.hooks.PreToolUse[0].hooks[0]);
  });
});

// ==================================================================================================
//
// THE EM ANSWERS FROM ITS OWN SESSION — the ruling this module exists for: approval is granted on the
// EM / SA session itself, never by asking the owner to approve through the lead session. The door is
// driven through its exported functions (`laneDenial` / `onOwnerQuestionClosed`), and the one-shot
// allowance through the REAL route function; the lane-message writer and the lane relauncher are
// injected stubs, so nothing here boots a server and no live state is touched.
// ==================================================================================================

const laneDenialDoor = require('../lib/program/lane-denial-door');

/** The door's deps: the real store handle plus the two injected writers (the lane message + the relauncher). */
function doorDeps(w, over = {}) {
  const messages = [];
  const deps = {
    db: w.db,
    enqueueLaneMessage: async (_deps, { programId, target, text }) => {
      messages.push({ programId, target, text });
      return messages.length;
    },
    ...over,
  };
  return { messages, deps };
}

/** Record ONE denial for the world's lane through the shared recorder and return its id. */
async function openDenial(w, payload = deniedPayload(), { verdict, lane, router } = {}) {
  const result = await laneDenials.recordDenial({
    session: { id: payload.session_id },
    toolName: payload.tool_name,
    toolInput: payload.tool_input,
    toolUseId: payload.tool_use_id,
    reason: payload.reason,
    source: 'auto_mode',
    verdict,
  }, { db: w.db, router: router || { enqueue: async () => 1 }, lane });
  assert.equal(result.recorded, true, 'the premise: a denial is open');
  return result.denialId;
}

/** A stub owner-question opener that records what the door asked and answers like the real store. */
function ownerStub() {
  const opened = [];
  return {
    opened,
    ownerQuestions: {
      open: async (args) => { opened.push(args); return { ok: true, question: { id: `q-${opened.length}` } }; },
    },
  };
}

describe('the EM answer door', () => {
  test('an EM allow closes the denial, tells the lane ONCE, and mints ONE one-shot allowance', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { messages, deps } = doorDeps(w);
    const result = await laneDenialDoor.laneDenial(
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps);
    assert.deepEqual(result, {
      ok: true, ticket_id: w.ticketId, denial_id: denialId, state: 'allowed', event_id: 1, tier: 'em',
    });
    assert.equal(laneDenials.openDenialById(denialId), null, 'the answer closes the denial');
    assert.equal(laneDenials.readOpenDenial(w.ticketId), null, 'the board chip is gone with it');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].programId, w.programId);
    assert.equal(messages[0].target, w.tl, 'the lane is told, addressed to ITS session');
    assert.equal(messages[0].text,
      'Your EM allowed the refused call: Bash rm -rf /. Run exactly the same call again; it is allowed once.');
  });

  test('the allowance honours the EXACT (session, tool, input) triple — one-shot, canonical, nothing wider', async () => {
    const w = openWorld();
    const input = { command: 'git push --force', timeout: 5 };
    const denialId = await openDenial(w, deniedPayload({ tool_input: input, tool_use_id: 'toolu_wide' }));
    const { deps } = doorDeps(w);
    await laneDenialDoor.laneDenial(
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps);
    // a DIFFERENT session, the same tool + input
    assert.equal(laneDenials.consumeAllowance({ sessionId: 'sess-other', toolName: 'Bash', toolInput: input }), null);
    // the same session + tool, a DIFFERENT input
    assert.equal(laneDenials.consumeAllowance(
      { sessionId: w.tl, toolName: 'Bash', toolInput: { command: 'git push --force', timeout: 6 } }), null);
    // the same session + input, a DIFFERENT tool
    assert.equal(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Read', toolInput: input }), null);
    // the exact call, with the object keys in ANOTHER ORDER, IS the allowed call
    const consumed = laneDenials.consumeAllowance(
      { sessionId: w.tl, toolName: 'Bash', toolInput: { timeout: 5, command: 'git push --force' } });
    assert.ok(consumed, 'argument order is not a different call');
    assert.equal(consumed.denialId, denialId);
    // ...and the SECOND identical call is not auto-allowed
    assert.equal(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Bash', toolInput: input }), null);
  });

  test('the PreToolUse route consumes the allowance ONCE and names the denial it came from', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { deps } = doorDeps(w);
    await laneDenialDoor.laneDenial(
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps);
    const payload = {
      session_id: w.tl, cwd: '/repo', hook_event_name: 'PreToolUse',
      tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, tool_use_id: 'toolu_1',
    };
    const run = () => resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload,
      decision: {},
      session: { id: w.tl },
      denialDeps: { db: w.db, router: { enqueue: async () => 1 } },
    });
    const first = await run();
    assert.equal(first.route, 'allow');
    assert.equal(first.reasonCode, 'lane_denial_allowance');
    assert.equal(first.responseBody.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(first.responseBody.hookSpecificOutput.permissionDecisionReason,
      `Your EM allowed this exact call once (lane denial ${denialId})`);
    const second = await run();
    assert.notEqual(second.reasonCode, 'lane_denial_allowance', 'the allowance is spent: no second auto-allow');
  });

  test('a PermissionRequest and a hard-floor PreToolUse never consume an allowance', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { deps } = doorDeps(w);
    await laneDenialDoor.laneDenial(
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps);
    const payload = {
      session_id: w.tl, cwd: '/repo', hook_event_name: 'PreToolUse',
      tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, tool_use_id: 'toolu_1',
    };
    // A PermissionRequest (the dialog in the moment) and CTM's hard floor (permissionRequestReview) both
    // answer on their own terms, so neither may spend the EM's one-shot allowance.
    const requestPayload = { ...payload, hook_event_name: 'PermissionRequest' };
    const asRequest = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(requestPayload),
      payload: requestPayload,
      decision: {},
      session: { id: w.tl },
      denialDeps: { db: w.db, router: { enqueue: async () => 1 } },
    });
    assert.notEqual(asRequest.reasonCode, 'lane_denial_allowance');
    const floor = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload,
      decision: { decision: 'deny', reason: 'floor' },
      session: { id: w.tl },
      permissionRequestReview: true,
      denialDeps: { db: w.db, router: { enqueue: async () => 1 } },
    });
    assert.equal(floor.route, 'deny');
    assert.notEqual(floor.reasonCode, 'lane_denial_allowance');
    // the allowance survived both — a PreToolUse of the exact call still gets it
    const after = await resolveClaudeApprovalHookResponse({
      context: approvalHook.contextFromHookPayload(payload),
      payload,
      decision: {},
      session: { id: w.tl },
      denialDeps: { db: w.db, router: { enqueue: async () => 1 } },
    });
    assert.equal(after.reasonCode, 'lane_denial_allowance');
  });

  test('the allowance dies with its TTL (30 minutes) and is never honoured after', async () => {
    assert.equal(laneDenials.LANE_DENIAL_ALLOWANCE_TTL_MS, 30 * 60e3, 'the one bound, exported');
    assert.equal(laneDenials.grantAllowance({
      sessionId: 'sess-tl', toolName: 'Bash', inputHash: 'a'.repeat(64), now: 1000,
    }) !== null, true);
    assert.equal(laneDenials.consumeAllowance({
      sessionId: 'sess-tl', toolName: 'Bash', inputHash: 'a'.repeat(64), now: 1000 + 30 * 60e3,
    }) !== null, true, 'exactly at the TTL is still good');
    laneDenials.grantAllowance({ sessionId: 'sess-tl', toolName: 'Bash', inputHash: 'b'.repeat(64), now: 1000 });
    assert.equal(laneDenials.consumeAllowance({
      sessionId: 'sess-tl', toolName: 'Bash', inputHash: 'b'.repeat(64), now: 1000 + 30 * 60e3 + 1,
    }), null, 'one millisecond past the TTL is dead');
  });

  test('an allowance missing a part of the triple is never stored (no widening)', () => {
    assert.equal(laneDenials.grantAllowance({ sessionId: '', toolName: 'Bash', inputHash: 'c'.repeat(64) }), null);
    assert.equal(laneDenials.grantAllowance({ sessionId: 'sess-tl', toolName: '', inputHash: 'c'.repeat(64) }), null);
    assert.equal(laneDenials.grantAllowance({ sessionId: 'sess-tl', toolName: 'Bash', inputHash: '' }), null);
    assert.equal(laneDenials.consumeAllowance({ sessionId: 'sess-tl', toolName: 'Bash' }), null, 'no input, no hash, no match');
  });

  test('a deny closes the denial with NO allowance and sends the note once', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { messages, deps } = doorDeps(w);
    const result = await laneDenialDoor.laneDenial({
      callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'deny', note: 'not that path',
    }, deps);
    assert.deepEqual(result, { ok: true, ticket_id: w.ticketId, denial_id: denialId, state: 'denied', event_id: 1 });
    assert.equal(laneDenials.openDenialById(denialId), null);
    assert.equal(messages[0].text, `[EM denied refusal ${denialId}] not that path`);
    assert.equal(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Bash', toolInput: { command: 'rm -rf /' } }), null);
  });

  test('a deny with no note tells the lane NOTHING (no empty line)', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { messages, deps } = doorDeps(w);
    const result = await laneDenialDoor.laneDenial({
      callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'deny',
    }, deps);
    assert.deepEqual(result, { ok: true, ticket_id: w.ticketId, denial_id: denialId, state: 'denied', event_id: null });
    assert.equal(messages.length, 0);
  });

  test('a `no_verdict` refusal relaunches through the SAME laneResume door, never an allowance', async () => {
    const w = openWorld();
    const denialId = await openDenial(w, deniedPayload({ reason: 'Auto mode could not evaluate this action' }));
    assert.equal(laneDenials.openDenialById(denialId).kind, 'no_verdict');
    const calls = [];
    const { messages, deps } = doorDeps(w, {
      laneResume: async (args) => { calls.push(args); return { ok: true, state: 'relaunched', reason: 'review_lost' }; },
    });
    const result = await laneDenialDoor.laneDenial({
      callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'relaunch',
    }, deps);
    assert.deepEqual(result, {
      ok: true, ticket_id: w.ticketId, denial_id: denialId, state: 'relaunched', relaunch_reason: 'review_lost',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].callerSessionId, 'sess-em');
    assert.equal(calls[0].ticketId, w.ticketId);
    assert.equal(laneDenials.openDenialById(denialId), null);
    assert.equal(messages.length, 0, 'the relaunch is the answer; nothing is sent to a session being replaced');
  });

  test('allow and relaunch refuse each other\'s kind with relaunch_not_applicable', async () => {
    const w = openWorld();
    const lostId = await openDenial(w, deniedPayload({ reason: 'Auto mode could not evaluate this action' }));
    const { deps } = doorDeps(w);
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: lostId, decision: 'allow' }, deps),
      (error) => error.code === 'relaunch_not_applicable' && error.answer === 'relaunch');
    assert.ok(laneDenials.openDenialById(lostId), 'the refusal did not close the denial');
    laneDenials._resetForTests();
    const w2 = openWorld();
    const classifiedId = await openDenial(w2);
    const { deps: deps2 } = doorDeps(w2, { laneResume: async () => ({ state: 'relaunched' }) });
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w2.ticketId, denial_id: classifiedId, decision: 'relaunch' }, deps2),
      (error) => error.code === 'relaunch_not_applicable' && error.kind === 'classifier');
  });

  test('a relaunch that does not relaunch (no relauncher, or the check is not lost) refuses', async () => {
    const w = openWorld();
    const denialId = await openDenial(w, deniedPayload({ reason: 'Classifier unavailable' }));
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'relaunch' }, doorDeps(w).deps),
      (error) => error.code === 'relaunch_not_applicable' && /no lane relauncher/.test(error.message));
    const { deps } = doorDeps(w, { laneResume: async () => ({ ok: true, state: 'active' }) });
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'relaunch' }, deps),
      (error) => error.code === 'relaunch_not_applicable' && error.state === 'active');
    assert.ok(laneDenials.openDenialById(denialId), 'still open: nothing was answered');
  });

  test('failure path: the ONE lane-message writer rejecting never changes the answer', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { deps } = doorDeps(w, { enqueueLaneMessage: async () => { throw new Error('event store down'); } });
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps),
      /event store down/);
  });

  test('failure path: an unwired lane-message writer still answers allow (event_id null)', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const result = await laneDenialDoor.laneDenial(
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, { db: w.db });
    assert.equal(result.state, 'allowed');
    assert.equal(result.event_id, null);
    assert.ok(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Bash', toolInput: { command: 'rm -rf /' } }));
  });
});

describe('the door\'s refusals', () => {
  test('invalid_request: a bad decision, an over-long note, and a missing id each refuse', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { deps } = doorDeps(w);
    const base = { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId };
    for (const args of [
      { ...base, decision: 'maybe' },
      { ...base, decision: '' },
      { ...base, decision: 'allow', note: 'x'.repeat(laneDenialDoor.NOTE_MAX + 1) },
      { ...base, ticket_id: '', decision: 'allow' },
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, decision: 'allow' },
    ]) {
      await assert.rejects(laneDenialDoor.laneDenial(args, deps), (error) => error.code === 'invalid_request');
    }
    assert.ok(laneDenials.openDenialById(denialId), 'a refused request closes nothing');
    // exactly NOTE_MAX is accepted
    const ok = await laneDenialDoor.laneDenial({ ...base, decision: 'deny', note: 'x'.repeat(laneDenialDoor.NOTE_MAX) }, deps);
    assert.equal(ok.state, 'denied');
  });

  test('lane_unknown: no such lane ticket', async () => {
    const w = openWorld();
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: 'lane-nope', denial_id: 'den:x', decision: 'allow' }, doorDeps(w).deps),
      (error) => error.code === 'lane_unknown' && error.ticket_id === 'lane-nope');
  });

  test('not_em: the lane itself, a stranger, and ANOTHER program\'s EM are all refused', async () => {
    const w = openWorld();
    const otherProgramId = w.mutate('programCreate', {
      slug: 'prog-two', title: 'Program Two', emCtmSessionId: 'sess-em2', charterJson: '{}', createdAt: AT,
    }).id;
    w.mutate('programMemberUpsert', { ctmSessionId: 'sess-em2', programId: otherProgramId, role: 'em', ticketId: null, joinedAt: AT });
    const denialId = await openDenial(w);
    const { deps } = doorDeps(w);
    for (const callerSessionId of [w.tl, 'sess-stranger', 'sess-em2', '']) {
      await assert.rejects(
        laneDenialDoor.laneDenial({ callerSessionId, ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps),
        (error) => error.code === 'not_em', `caller=${callerSessionId}`);
    }
    assert.ok(laneDenials.openDenialById(denialId));
  });

  test('denial_not_open: an unknown id, and a denial already answered, both refuse', async () => {
    const w = openWorld();
    const denialId = await openDenial(w);
    const { deps } = doorDeps(w);
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: 'den:nope', decision: 'allow' }, deps),
      (error) => error.code === 'denial_not_open');
    await laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'deny' }, deps);
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps),
      (error) => error.code === 'denial_not_open', 'one answer per denial');
  });

  test('denial_not_in_lane: a denial of ANOTHER lane of the same program refuses', async () => {
    const w = openWorld();
    const ticket2 = w.mutate('programLaneCreate', {
      programId: w.programId, slug: 'lane-two', title: 'Lane Two', laneClass: 'implementation',
      whySession: 'multi_wp', ctmSessionId: 'sess-tl2', createdAt: AT,
    }).ticket_id;
    w.mutate('programMemberUpsert', { ctmSessionId: 'sess-tl2', programId: w.programId, role: 'tl', ticketId: ticket2, joinedAt: AT });
    const otherId = await openDenial(w, deniedPayload({ session_id: 'sess-tl2', tool_use_id: 'toolu_2' }));
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: otherId, decision: 'allow' }, doorDeps(w).deps),
      (error) => error.code === 'denial_not_in_lane' && error.ticket_id === w.ticketId);
    assert.ok(laneDenials.openDenialById(otherId), 'the other lane\'s denial is untouched');
  });

  test('failure path: no deps.db is a TypeError (never a silent answer)', async () => {
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: 'lane-one', denial_id: 'den:x', decision: 'allow' }, {}),
      (error) => error instanceof TypeError && /deps\.db/.test(error.message));
  });
});

describe('the owner tier', () => {
  test('an owner-tier allow opens ONE owner question and grants NOTHING until the owner answers', async () => {
    const w = openWorld();
    const denialId = await openDenial(w, deniedPayload(),
      { verdict: { decision: 'ask', reasonCode: 'protected_path_write' } });
    const stub = ownerStub();
    const { messages, deps } = doorDeps(w, { ownerQuestions: stub.ownerQuestions });
    const result = await laneDenialDoor.laneDenial(
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps);
    assert.deepEqual(result, {
      ok: true, ticket_id: w.ticketId, denial_id: denialId, state: 'owner_asked', question_id: 'q-1', tier: 'owner',
    });
    assert.equal(messages.length, 0, 'the lane is told only when the owner allows it');
    assert.equal(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Bash', toolInput: { command: 'rm -rf /' } }), null);
    assert.ok(laneDenials.openDenialById(denialId), 'the denial stays OPEN until the owner answers');
    const ask = stub.opened[0];
    assert.equal(stub.opened.length, 1, 'exactly ONE owner question');
    assert.equal(ask.askerSessionId, 'sess-em');
    assert.equal(ask.programId, w.programId);
    assert.deepEqual(ask.options, ['allow', 'deny']);
    assert.match(ask.ask, /\?$/, 'the ask is a question');
    assert.ok(ask.ask.length >= 12 && ask.ask.length <= 200, '12..200 chars');
    assert.doesNotMatch(ask.ask, /\n/);
    assert.match(ask.howToAnswer, /EM card/, 'the answer is taken on the EM card');
    assert.doesNotMatch(ask.howToAnswer, /lane'?s session/i, 'the owner is never sent to the lane\'s session');

    // the verified owner close is what grants it
    const closed = await laneDenialDoor.onOwnerQuestionClosed(
      { questionId: 'q-1', closeKind: 'answered', note: 'allow it, once' }, deps);
    assert.equal(closed.state, 'allowed');
    assert.equal(closed.source, 'owner_close');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].target, w.tl);
    assert.ok(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Bash', toolInput: { command: 'rm -rf /' } }),
      'the owner\'s allow is the allowance');
    assert.equal(laneDenials.openDenialById(denialId), null);
  });

  test('a "deny" answer, a withdrawal and a dismissal all close the denial with NO allowance', async () => {
    for (const close of [
      { closeKind: 'answered', note: 'deny it' },
      { closeKind: 'withdrawn', note: '' },
      { closeKind: 'dismissed', note: 'allow' },
    ]) {
      laneDenials._resetForTests();
      const w = openWorld();
      const denialId = await openDenial(w, deniedPayload(), { verdict: { decision: 'ask', reasonCode: 'protected_path_write' } });
      const stub = ownerStub();
      const { messages, deps } = doorDeps(w, { ownerQuestions: stub.ownerQuestions });
      await laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps);
      const result = await laneDenialDoor.onOwnerQuestionClosed({ questionId: 'q-1', ...close }, deps);
      assert.equal(result.state, 'denied', JSON.stringify(close));
      assert.equal(messages.length, 0, 'nothing reaches the lane');
      assert.equal(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Bash', toolInput: { command: 'rm -rf /' } }), null);
      assert.equal(laneDenials.openDenialById(denialId), null);
    }
  });

  test('failure path: the close-back never throws, and is a no-op for a question it did not open', async () => {
    const w = openWorld();
    const { deps } = doorDeps(w, { enqueueLaneMessage: async () => { throw new Error('store down'); } });
    assert.equal(await laneDenialDoor.onOwnerQuestionClosed({ questionId: 'q-unknown', closeKind: 'answered', note: 'allow' }, deps), null);
    assert.equal(await laneDenialDoor.onOwnerQuestionClosed({}, deps), null);
    // a REAL close-back whose lane message throws must still settle the denial, and never reject
    const denialId = await openDenial(w, deniedPayload(), { verdict: { decision: 'ask', reasonCode: 'protected_path_write' } });
    const stub = ownerStub();
    await laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' },
      doorDeps(w, { ownerQuestions: stub.ownerQuestions }).deps);
    assert.equal(await laneDenialDoor.onOwnerQuestionClosed(
      { questionId: 'q-1', closeKind: 'answered', note: 'allow' }, deps), null);
    assert.equal(laneDenials.openDenialById(denialId), null, 'the owner\'s answer still settled the denial');
    assert.ok(laneDenials.consumeAllowance({ sessionId: w.tl, toolName: 'Bash', toolInput: { command: 'rm -rf /' } }),
      'the allowance was minted before the message failed');
  });

  test('failure path: an owner tier with no opener (or one that throws) refuses owner_question_failed', async () => {
    const w = openWorld();
    const denialId = await openDenial(w, deniedPayload(), { verdict: { decision: 'ask', reasonCode: 'protected_path_write' } });
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, doorDeps(w).deps),
      (error) => error.code === 'owner_question_failed');
    const throwing = { open: async () => { throw new Error('owner store down'); } };
    await assert.rejects(
      laneDenialDoor.laneDenial({ callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' },
        doorDeps(w, { ownerQuestions: throwing }).deps),
      (error) => error.code === 'owner_question_failed' && /owner store down/.test(error.message));
    assert.ok(laneDenials.openDenialById(denialId), 'the denial is still open — nothing was answered');
  });

  test('tierOfDenial: a recorded tier wins; a null one is recomputed deterministically (never an LLM)', () => {
    const lane = { ticketId: 'lane-one', programId: 'prog-one', slug: 'lane-one' };
    assert.equal(laneDenialDoor.tierOfDenial({ tier: 'owner' }, lane), 'owner');
    assert.equal(laneDenialDoor.tierOfDenial({ tier: 'auto' }, lane), 'auto');
    assert.equal(laneDenialDoor.tierOfDenial({ tier: null, verdict: null }, lane), 'em', 'worst case: the EM answers');
    assert.equal(laneDenialDoor.tierOfDenial({ tier: null, verdict: { decision: 'ask', reasonCode: 'verifier_real_world_harm' } }, lane), 'owner');
    assert.equal(laneDenialDoor.tierOfDenial({ tier: null, verdict: { decision: 'ask', cls: ['destructive'] } }, lane), 'owner');
    assert.equal(laneDenialDoor.tierOfDenial({ tier: null, verdict: { decision: 'allow' } }, lane), 'auto');
  });

  test('the door module never names the lane session as a place the owner should go', () => {
    const source = require('node:fs').readFileSync(require.resolve('../lib/program/lane-denial-door.js'), 'utf8');
    assert.doesNotMatch(source, /ask the owner in the lane/i);
    assert.doesNotMatch(source, /answer in the lane'?s session/i);
  });
});

describe('the two halves compose (one records, one answers)', () => {
  test('a PermissionDenied payload recorded by the REAL route is answerable by the door', async () => {
    const w = openWorld();
    const { events, router } = captureRouter();
    const recorded = await post(w, deniedPayload(), { denialDeps: { db: w.db, router } });
    assert.equal(recorded.reasonCode, 'permission_denied_recorded');
    assert.equal(events.length, 1);
    const denialId = laneDenials.openDenialFor(w.ticketId).denial_id;
    assert.equal(denialId, 'den:toolu_1');
    const { messages, deps } = doorDeps(w);
    const answer = await laneDenialDoor.laneDenial(
      { callerSessionId: 'sess-em', ticket_id: w.ticketId, denial_id: denialId, decision: 'allow' }, deps);
    assert.equal(answer.state, 'allowed');
    assert.equal(messages.length, 1);
    assert.equal(laneDenials.openDenialFor(w.ticketId), null);
  });
});
