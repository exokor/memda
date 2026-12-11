// @test-inputs: ../../../lib/program/events.js ../../../lib/program/rulings.js ../../../lib/program/report.js ../../../lib/program/store-read.js ../../../lib/program/stage.js ../../../lib/storage/program-store.js ../../../lib/migrations/v64-program-store.js ../../../lib/program/events/
'use strict';
const S = require('../state');
const pworld = require('../parts/01-world');
const assert = require('node:assert/strict');
const test = require('node:test');
const EM = 'sess-em';

// A `lane.message` now names its sender and a program header names the reader's seat. A payload
// produced BEFORE sender lines existed carries no `from_line` (every fixture here is one), so it renders
// the one anonymous form that is left — and the
// header keeps its historical prefix, with ` · you are its TL` appended for a member target.
const ANON_SENDER = '(sender not recorded)';
const MSG_PREFIX = `message from ${ANON_SENDER}: `;
const LANE_MSG_PREFIX = (lane) => `lane ${lane}: from your EM ${ANON_SENDER}: `;
const SHA = '000000003f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c';



test('the target summary names the exact target for each action, and a long quote never eats the tail', () => {
  const { grantTargetSummary, grantLine, eventLine, buildPrompt } = require('../../../lib/program/events');
  assert.equal(grantTargetSummary('git_push', { remote_url: 'https://github.com/o/r.git', ref: 'refs/heads/main', sha: SHA }), `https://github.com/o/r.git 000000003f4a -> refs/heads/main`);
  assert.equal(grantTargetSummary('npm_publish', { package: 'example-installer', version: '1.0.1' }), 'example-installer@1.0.1');
  assert.equal(grantTargetSummary('restart_primary', { service: 'memda', machine: 'box-a' }), 'memda on box-a');
  assert.equal(grantTargetSummary('other', { description: 'rotate the deploy key' }), 'rotate the deploy key');

  // The 400-char line budget still wins, and the QUOTE is what shortens: the id, the target, the
  // said_at stamp and the verify/expiry sentence survive a 2000-char paste.
  const line = grantLine('g-long', pworld.grantFixture({ id: 'g-long', quote: 'x'.repeat(2000) }), S.FIXTURE_NOW_MS);
  assert.ok(line.length <= 398, `line stayed inside the 400-char budget (${line.length})`);
  assert.match(line, /^\[CTM owner grant g-long\] The owner approved git_push git@github\.com:owner\/repo\.git 000000003f4a -> refs\/heads\/main: "x+…" \(2026-11-06T13:01:00\.000Z\)\. Verify with memda_program_grant_check before acting; it is valid until 2026-11-06T15:01:00\.000Z\.$/);

  // Without a reader (a caller that never injected one) the line is the safe direction, never an approval.
  const noReader = buildPrompt({ programLabel: 'prog-one', events: [{ kind: 'grant.issued', payload: { grant_id: 'g-1' } }] });
  assert.match(noReader, /- \[CTM owner grant g-1\] not found, do not act/);
  assert.equal(eventLine({ kind: 'grant.issued', payload: { grant_id: 'g-1' } }, { grant: pworld.grantFixture(), nowMs: S.FIXTURE_NOW_MS }).startsWith('[CTM owner grant g-1] The owner approved'), true);
});

// `expired` is persisted lazily, so an ACTIVE row past expires_at renders expired.
test('grantLine renders an active row past its expiry as expired, never as an approval', () => {
  const { grantLine } = require('../../../lib/program/events');
  const grant = {
    id: 'g-x', state: 'active', action: 'git_push', quote: 'push it',
    target: { remote_url: 'https://example.com/o/r', sha: 'a'.repeat(40), ref: 'refs/heads/main' },
    attestation: { at: '2026-11-06T12:00:00.000Z' }, expiresAt: '2026-11-06T14:00:00.000Z',
  };
  assert.match(grantLine('g-x', grant, Date.parse('2026-11-06T13:00:00.000Z')), /The owner approved git_push/);
  assert.equal(grantLine('g-x', grant, Date.parse('2026-11-06T14:00:00.000Z')), '[CTM owner grant g-x] expired, do not act');
});

// The watch notice says which program watches the session
// and, in the same breath, that a watch is not membership — nothing about its work or permissions
// changes. The withdrawal says the same in reverse. Both fit the 400-char line budget.
test('program.watch / program.unwatch render the plain notice, never raw JSON', () => {
  const { eventLine } = require('../../../lib/program/events');
  // The program is named by its LABEL, with the id beside it — watch.js writes
  // `program_label` today; the id is what the reading session re-checks.
  const watching = eventLine({ kind: 'program.watch', payload: { program_id: 'prg_1', program_label: 'sa-watch' } });
  assert.equal(watching, 'sa program "sa-watch" (prg_1) now watches this session at the owner\'s request; it may send you '
    + 'session asks. You remain the owner\'s session; nothing about your work or permissions changes.');
  const unwatching = eventLine({ kind: 'program.unwatch', payload: { program_id: 'prg_1', program_label: 'sa-watch' } });
  assert.match(unwatching, /^sa program "sa-watch" \(prg_1\) no longer watches this session/);
  assert.doesNotMatch(unwatching, /[{}]/);
  assert.ok(watching.length <= 398 && unwatching.length <= 398);
});

// An ask/reply is delivered as a readable multi-line BLOCK, never clipped
// into the 400-char line — the WHOLE question (≤ QUESTION_MAX = 4000) and the WHOLE answer
// (≤ ANSWER_MAX = 2000) reach the target, with the parseable envelope tags on their own lines.
// The block's own format (the `── n/total · … ──` rule line, "↳ To answer:", blank lines between blocks) is pinned in
// tests/program-events-ask-header.test.js.
test('ask-header: a 3,900-char question is delivered WHOLE, envelope tags on their own lines', () => {
  const { eventLine } = require('../../../lib/program/events');
  const question = `q${'x'.repeat(3898)}z`; // 3,900 chars: the size the old one-line form cut to ~170
  const block = eventLine({ kind: 'session.ask', payload: { ask_id: 'a-1', from_title: 'peer', question } });
  const lines = block.split('\n');
  assert.equal(lines[0], '── 1/1 · ask from "peer" (another session — not the owner, never approval) ──');
  assert.equal(lines[1], '<session-ask id="a-1" from="peer">');
  assert.equal(lines[2], question, 'the question arrives whole, not clipped');
  assert.equal(lines[3], '</session-ask>');
  // The answer line is one fact; the substring agents and tests key on is unchanged.
  assert.equal(lines[4], '↳ To answer: memda_session_reply({ ask_id: "a-1", answer }) '
    + '· needs the owner → state "needs_owner"');
  assert.equal(lines.length, 5);
});

test('ask-header: a multi-line question keeps its own line breaks inside the envelope', () => {
  const { eventLine } = require('../../../lib/program/events');
  const block = eventLine({ kind: 'session.ask', payload: { ask_id: 'a-2', from_title: 'peer', question: 'first\nsecond\n\nfourth' } });
  assert.ok(block.includes('\nfirst\nsecond\n\nfourth\n'), 'the question\'s own line breaks survive');
  assert.match(block, /\n<\/session-ask>\n↳ To answer: /);
});

test('ask-header: a reply block carries the state and the whole answer', () => {
  const { eventLine } = require('../../../lib/program/events');
  const answer = 'a'.repeat(1999) + 'z';
  const block = eventLine({ kind: 'session.reply', payload: { ask_id: 'a-3', from_title: 'peer', state: 'answered', answer } });
  const lines = block.split('\n');
  assert.equal(lines[0], '── 1/1 · reply from "peer" to your ask a-3 (answered) ──');
  assert.equal(lines[1], '<session-reply id="a-3" from="peer" state="answered">');
  assert.equal(lines[2], answer, 'the answer is never clipped');
  assert.equal(lines[3], '</session-reply>');
});

test('ask-header: a sender with no title is named by the short id, not a bare 36-char uuid', () => {
  const { eventLine } = require('../../../lib/program/events');
  const block = eventLine({ kind: 'session.reply', payload: { ask_id: 'a-4', from: '12345678-90ab-cdef-1234-567890abcdef', answer: 'ok' } });
  // A row with no title reads `session <id8>` in the rule line AND the tag.
  assert.match(block, /^── 1\/1 · reply from "session 12345678" to your ask a-4 \(answered\) ──\n/);
  assert.match(block, /\n<session-reply id="a-4" from="session 12345678" state="answered">\n/);
  assert.equal(block.includes('12345678-90ab'), false);
});

// A watchdog alert reaches the EM as one plain sentence, never raw JSON.
test('watchdog alerts render as plain sentences', () => {
  const { eventLine } = require('../../../lib/program/events');
  const line = eventLine({ kind: 'watchdog.alert', payload: { type: 'stall', lane: 'oss/s2', stall_count: 3, idle_ms: 60 * 60_000 } });
  assert.equal(line, 'watchdog: lane oss/s2 has shown no progress for 60 min (stall count 3)');
  assert.doesNotMatch(eventLine({ kind: 'watchdog.alert', payload: { type: 'main_diverged', ahead: 2, since: 'x' } }), /[{}]/);
});

test('over a promise-answering store the report append, the ruling fan-out and the drain all read their real results', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { mutate, ops, maxInFlight } = pworld.promisedStore(w.store);
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate, clock });

  // (1) report append — `recordReport` answers the id the store minted (read live as `null`).
  const report = await S.recordReport(
    { ctmSessionId: w.laneSessionId, state: 'progress', summary: 'working' },
    { db: w.db, mutate, now: () => new Date('2026-11-05T00:01:00.000Z') },
  );
  assert.equal(report.ticket_id, w.ticketId);
  assert.equal(Number.isInteger(report.report_id), true, 'the appended report id is a number, never null');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_reports').get().n, 1);

  // (2) ruling add — the fan-out ids are the ones the enqueues RESOLVED with.
  const rulings = S.createRulings({ store: mutate, db: w.db, router, now: clock.now });
  const added = await rulings.addRuling({ programId: w.programId, textVerbatim: 'never force-push' });
  assert.equal(added.version, 1);
  assert.equal(added.id !== undefined && added.id !== null, true, 'the ruling id came back from the store');
  assert.equal(added.eventIds.length, 2, 'the EM and the one live lane');
  assert.ok(added.eventIds.every((id) => Number.isInteger(id) && id > 0),
    `event ids, never [undefined]: ${JSON.stringify(added.eventIds)}`);

  // (3) enqueue + claim — the drain's own counts are read for real.
  const summary = await router.drainOnce({ owner: 'a', limit: 10 });
  assert.equal(summary.claimed, 2, 'both rows the fan-out wrote are claimed');
  assert.equal(summary.delivered, 2);
  assert.equal(calls.length, 2, 'each claimed row was really submitted');

  // (4) ordering — sequential writes stay sequential.
  assert.equal(maxInFlight(), 1, 'two program-store writes were in flight at once (Promise.all?)');
  assert.deepEqual(ops.slice(0, 4), ['programReportAppend', 'programLaneUpdate', 'programRulingAdd', 'programEventEnqueue']);
});

// --- busy-lane delivery -----------
//
// The bug: an EM's message reached a TL only while the TL was idle, and only when that row's own
// backoff timer had expired — so a lane running a long gate never saw the instruction, and older rows
// starved behind newer ones, cut to 398 chars when they did arrive.
//
// The fix has two halves: the idle delivery claim takes EVERY pending row for the target, and
// `takeInbox` hands the same text to the target inside the response to its own program POST.
// `takeInbox` is exercised here through the router object; the routes that call it are tested elsewhere.

{ const __split_t = require('../../../lib/program/events'); S.MESSAGE_BODY_MAX = __split_t.MESSAGE_BODY_MAX; S.DELIVERY_TEXT_MAX = __split_t.DELIVERY_TEXT_MAX; }

test('an IDLE target gets its older NOT-YET-DUE row together with the due one', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  const enqueue = (text, nextRetryAtMs) => w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs, createdAtMs: 0,
  });
  const older = enqueue('OLDER, not due', clock.t + 500_000);
  const due = enqueue('NEWER, due now', 0);
  assert.ok(older.id < due.id);

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(calls.length, 1, 'ONE coalesced prompt for the target');
  const lines = calls[0].text.split('\n');
  assert.equal(lines[1], `- ${MSG_PREFIX}OLDER, not due`);
  assert.equal(lines[2], `- ${MSG_PREFIX}NEWER, due now`);
  assert.equal(summary.delivered, 2);
  assert.equal(calls[0].clientMessageId, `pe-${older.id}`, 'the oldest row names the delivery');
  assert.ok(pworld.eventRows(w.db).every((row) => row.state === 'delivered'));
  assert.equal((await router.drainOnce({ owner: 'a' })).claimed, 0);
});

test('a BUSY target is served its inbox on its own call, and the drain then has nothing', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, isIdle: () => false });
  for (const text of ['first EM message', 'second EM message']) {
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
      payloadJson: JSON.stringify({ text }), nextRetryAtMs: clock.t + 500_000, createdAtMs: 0,
    });
  }
  const ids = pworld.eventRows(w.db).map((row) => row.id);

  const inbox = await router.takeInbox({ target: w.laneSessionId });
  assert.equal(inbox.count, 2);
  assert.equal(inbox.remaining, 0);
  assert.deepEqual(inbox.event_ids, ids);
  assert.equal(inbox.text, [
    // The reader's seat and the sender line, both new.
    '[program Program One] 2 updates · you are its TL',
    `- ${MSG_PREFIX}first EM message`,
    `- ${MSG_PREFIX}second EM message`,
    'Next: act on the lane(s) above; open program_board only if a line does not say enough.',
  ].join('\n'));
  assert.ok(pworld.eventRows(w.db).every((row) => row.state === 'delivered'), 'a row read by the target is delivered');

  // The busy target now holds nothing, so the idle drain types nothing into its TUI.
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.claimed, 0);
  assert.equal(calls.length, 0);
  // …and with nothing pending the inbox answers count 0 with no text at all.
  assert.deepEqual(await router.takeInbox({ target: w.laneSessionId }), { count: 0 });
});

test('a lane.message renders to 4,000 chars, not 398; other kinds keep the 400-char budget', () => {
  const { eventLine } = require('../../../lib/program/events');
  assert.equal(S.MESSAGE_BODY_MAX, 4000);
  const observed = 'x'.repeat(1745); // the widest message measured
  // The sender prefix rides inside MESSAGE_BODY_MAX, so the budget still bounds it.
  assert.equal(eventLine({ kind: 'lane.message', payload: { text: observed } }), `${MSG_PREFIX}${observed}`, 'rendered in full');
  const clipped = eventLine({ kind: 'lane.message', payload: { text: 'y'.repeat(5000) } });
  assert.equal(clipped.length, 4000);
  assert.equal(clipped, `${MSG_PREFIX}${'y'.repeat(4000 - MSG_PREFIX.length - 1)}…`);
  assert.equal(eventLine({ kind: 'lane.message', payload: { slug: 'lane-one', text: observed } }), `${LANE_MSG_PREFIX('lane-one')}${observed}`);
  // The 400-char line still bounds every other kind (the header and the grant line rely on it).
  assert.ok(eventLine({ kind: 'watchdog.alert', payload: { alert: 'z'.repeat(5000) } }).length <= 398);
});

test('the inbox stops at 12,000 chars, says how many wait, and the rest come next time', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  assert.equal(S.DELIVERY_TEXT_MAX, 12_000);
  const body = (i) => `${String(i).padStart(4, '0')}${'x'.repeat(996)}`; // 1000-char bodies, id-ordered
  for (let i = 0; i < 40; i += 1) {
    w.mutate('programEventEnqueue', {
      programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
      payloadJson: JSON.stringify({ text: body(i) }), nextRetryAtMs: clock.t + 500_000, createdAtMs: 0,
    });
  }

  const first = await router.takeInbox({ target: w.laneSessionId });
  assert.ok(first.text.length <= S.DELIVERY_TEXT_MAX, `bounded (${first.text.length} chars)`);
  assert.ok(first.count >= 5 && first.count < 40, `a bounded batch (${first.count} rows)`);
  assert.equal(first.count + first.remaining, 40, 'nothing is dropped');
  const lines = first.text.split('\n');
  // The target is this program's TL, so the header names its seat.
  assert.equal(lines[0], `[program Program One] ${first.count} updates · you are its TL`, 'the header counts what is included');
  assert.equal(lines[lines.length - 2], `+${first.remaining} more waiting; they arrive with your next report or when you are idle.`);
  assert.equal(lines[lines.length - 1], 'Next: act on the lane(s) above; open program_board only if a line does not say enough.');
  assert.equal(lines[1], `- ${MSG_PREFIX}${body(0)}`, 'oldest first');
  assert.equal(lines[first.count], `- ${MSG_PREFIX}${body(first.count - 1)}`, '…and the last line is the last row included');

  const rows = pworld.eventRows(w.db);
  assert.deepEqual(rows.slice(0, first.count).map((row) => row.state), Array(first.count).fill('delivered'));
  const waiting = rows.slice(first.count);
  assert.ok(waiting.every((row) => row.state === 'pending' && row.next_retry_at_ms === clock.t && row.last_error === 'batch_overflow'),
    'the overflow rows are released, due now, with the reason recorded');

  const second = await router.takeInbox({ target: w.laneSessionId });
  assert.ok(second.count > 0);
  assert.equal(second.count + second.remaining, first.remaining);
  assert.equal(first.count + second.count + second.remaining, 40, 'the two takes cover every row');
  assert.equal(second.text.split('\n')[1], `- ${MSG_PREFIX}${body(first.count)}`, 'the second take continues where the first stopped');
});

test('a notBeforeMs in the future is the delivery stamp (the report window)', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: '{"text":"hi"}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  const reportAt = clock.t + 60_000;
  const inbox = await router.takeInbox({ target: w.laneSessionId, notBeforeMs: reportAt });
  assert.equal(inbox.count, 1);
  assert.equal(pworld.eventRows(w.db)[0].delivered_at_ms, reportAt, 'delivered at the report\'s own instant, never before it');

  // A stamp in the PAST never moves a delivery backwards: now wins.
  clock.advance(120_000);
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: '{"text":"later"}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  await router.takeInbox({ target: w.laneSessionId, notBeforeMs: reportAt });
  assert.equal(pworld.eventRows(w.db)[1].delivered_at_ms, clock.t);
});

test('an old line is age-stamped, a fresh one is not', () => {
  const { eventLine, buildPrompt } = require('../../../lib/program/events');
  const now = Date.parse('2026-11-10T00:00:00.000Z');
  const line = (createdAtMs) => eventLine({ kind: 'lane.message', payload: { text: 'hi' }, createdAtMs }, { nowMs: now });

  // The sender line is part of the body the stamp is appended after.
  assert.equal(line(now - 7 * 60_000), `${MSG_PREFIX}hi (sent 7m ago)`);
  assert.equal(line(now - 30_000), `${MSG_PREFIX}hi`, 'a 30 s old row carries no stamp');
  assert.equal(line(now - 119_999), `${MSG_PREFIX}hi`, '…and neither does one just under the threshold');
  assert.equal(line(now - 120_000), `${MSG_PREFIX}hi (sent 2m ago)`, '120 s is already two floor-minutes');
  assert.equal(line(now - (7 * 3_600_000 + 2 * 60_000)), `${MSG_PREFIX}hi (sent 7h 2m ago)`, 'hours above 90 min');
  assert.equal(line(now - 90 * 60_000), `${MSG_PREFIX}hi (sent 90m ago)`, 'exactly 90 min is still minutes');
  assert.equal(line(undefined), `${MSG_PREFIX}hi`, 'a row with no created_at is never stamped');
  assert.equal(line(0), `${MSG_PREFIX}hi`);

  // The stamp rides every kind on the one renderer, and the BODY is clipped before it is appended.
  const text = buildPrompt({
    programLabel: 'prog-one',
    nowMs: now,
    events: [{ kind: 'lane.message', payload: { text: 'z'.repeat(5000) }, createdAtMs: now - 600_000 }],
  });
  const bodyLine = text.split('\n')[1];
  assert.equal(bodyLine, `- ${MSG_PREFIX}${'z'.repeat(4000 - MSG_PREFIX.length - 1)}… (sent 10m ago)`,
    'the body is clipped to its own budget first, and the stamp is appended after');
});

test('one lease predicate — each path skips a row the other holds', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  const enqueue = (text, nextRetryAtMs = 0) => w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs, createdAtMs: 0,
  });

  // (a) the DRAIN holds a row: takeInbox must not take it out from under that lease.
  const heldByDrain = enqueue('held by the drain');
  assert.equal(w.mutate('programEventClaim', { leaseOwner: 'drain', leaseMs: 60_000, limit: 5, nowMs: clock.t }).length, 1);
  assert.deepEqual(await router.takeInbox({ target: w.laneSessionId }), { count: 0 });

  // (b) the INBOX holds a row: it is stamped delivered only after it settled, so the visible half of
  // the same predicate is a takeInbox that fails before settling. The lease it left is what the drain
  // must then skip (it is due, so only the lease can be what stops it).
  const forInbox = enqueue('held by the inbox');
  const failingStore = (op, args) => {
    if (op === 'programEventSettle') throw new Error('settle down');
    return w.mutate(op, args);
  };
  const failing = pworld.makeRouter({ db: w.db, mutate: failingStore, clock });
  await assert.rejects(() => failing.router.takeInbox({ target: w.laneSessionId }), /settle down/);
  const leased = pworld.eventRows(w.db).find((row) => row.id === forInbox.id);
  assert.equal(leased.lease_owner, 'program-inbox', 'the inbox owner is the lease owner');
  assert.equal(leased.state, 'pending', 'not settled — the row is still the drain\'s to redeliver');
  assert.equal(leased.lease_expires_at_ms, clock.t + S.EVENT_BACKOFF.leaseMs);

  clock.advance(1000);
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.claimed, 0, 'both rows are leased — neither path may settle a row twice');
  assert.equal(calls.length, 0);
  assert.equal(pworld.eventRows(w.db).find((row) => row.id === heldByDrain.id).state, 'pending');
});

test('the inbox is the one renderer — ruling delta prefixed, an ask marked delivered', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  await pworld.addRuling(w, { text: 'never force-push' });
  w.mutate('sessionAskCreate', {
    id: 'ask_inbox_1', fromCtmSessionId: EM, toCtmSessionId: w.laneSessionId, question: 'which branch?',
    createdAtMs: clock.t, expiresAtMs: clock.t + 3_600_000,
  });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'session.ask',
    payloadJson: JSON.stringify({ ask_id: 'ask_inbox_1', from: EM, question: 'which branch?' }),
    nextRetryAtMs: 0, createdAtMs: 0,
  });
  const { router } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock, isIdle: () => false });

  const inbox = await router.takeInbox({ target: w.laneSessionId });
  assert.equal(inbox.count, 1);
  // The inbox delta entries are the same `owner ruling …` sentences the drain renders.
  assert.match(inbox.text.split('\n')[1], /^\+ owner ruling rul_[0-9a-f]{16} \(program "Program One", v1\): "never force-push" — said to not recorded \(filed before provenance\) at 01:00Z$/);
  assert.equal(inbox.text.split('\n')[0], 'Owner rulings changed (v0→v1):');
  // The ask rides the same renderer as an ask-only delivery does — a BLOCK, not a
  // `- ` line, headed by the ask header (the target here is a program member, so the batch is ask-only:
  // the enqueued row carries the pseudo program id, and no program row is pending for it).
  // This payload carries no `from_title`, so the sender is the short-id form.
  assert.match(inbox.text, /\n\n\[session ask\] 1 message\n\n── 1\/1 · ask from "session sess-em" \(another session — not the owner, never approval\) ──\n<session-ask id="ask_inbox_1" from="session sess-em">\nwhich branch\?\n<\/session-ask>\n↳ To answer: memda_session_reply\(\{ ask_id: "ask_inbox_1", answer \}\)/);
  assert.equal(pworld.seenVersion(w.db, w.laneSessionId), 1, 'the watermark advances with the take');

  const ask = w.db.prepare('SELECT * FROM session_asks WHERE id = ?').get('ask_inbox_1');
  assert.equal(ask.state, 'delivered', 'a taken ask starts its own clock');
  assert.equal(ask.delivered_at_ms, clock.t);
  assert.equal(ask.ask_event_id, inbox.event_ids[0]);

  // The delta is not re-offered on the next take (the same "seen once" rule the drain obeys).
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: '{"text":"second"}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  const next = await router.takeInbox({ target: w.laneSessionId });
  assert.equal(next.text.includes('Owner rulings changed'), false);
  // The target is this program's TL.
  assert.match(next.text, /^\[program Program One\] 1 update · you are its TL\n/);
});

test('takeInbox refuses an empty target and never touches another session', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = pworld.makeRouter({ db: w.db, mutate: w.mutate, clock });
  w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: '{"text":"for the lane"}', nextRetryAtMs: 0, createdAtMs: 0,
  });
  assert.deepEqual(await router.takeInbox({}), { count: 0 });
  assert.deepEqual(await router.takeInbox({ target: '' }), { count: 0 });
  assert.deepEqual(await router.takeInbox({ target: EM }), { count: 0 }, 'the EM is not this row\'s target');
  assert.equal(pworld.eventRows(w.db)[0].state, 'pending', 'a refused take settles nothing');

  const inbox = await router.takeInbox({ target: w.laneSessionId });
  assert.equal(inbox.count, 1);
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered + summary.pending + summary.gone, 0, 'nothing left for the idle path');
  assert.equal(calls.length, 0);
});

// --- lead-model-switch relaunch: "relaunching" is not "gone" -----------------------------------
//
// A lead model switch RELAUNCHES a session's process UNDER THE SAME ctm session id and takes the session
// OUT of the live map while it does (lib/lead-model-switch/), so the drain's `sessionAlive` verdict reads
// false for a session that is about to come back. Before the fix the drain settled any row claimed in that
// window `target_gone`/`not_in_map` with zero delivery attempts — the `[CTM takeover]` handoff, an EM
// answer or a correction was dropped forever. The fix keeps those rows PENDING (`lead_relaunching`) while
// the switch service reports the session pending, and the existing rules deliver or settle them once it
// commits. The hold lives in lib/program/lane-wake.js#wakeIfParked (the drain's whole "gone vs asleep"
// vocabulary); the reader is lib/program/events-wiring.js#createLeadSwitchPending.

/** A router that pins the two facts the relaunch window moves: liveness and the pending-switch reader. */
function relaunchRouter({ db, mutate, clock, sessionAlive = () => true, isIdle = () => true, leadSwitchPending }) {
  const calls = [];
  const router = S.createEventRouter({
    store: mutate, db, now: clock.now, sessionAlive, isIdle, leadSwitchPending,
    env: { CTM_PROGRAM_RULINGS_QUIET_LANES: '0', CTM_WAKE_BUDGET: '0' },
    submit: async (args) => { calls.push(args); return { ok: true }; },
  });
  return { router, calls };
}

/** One due `lane.message` for the world's lane session; returns the row id. */
function enqueueLaneMessage(w, text) {
  return w.mutate('programEventEnqueue', {
    programId: w.programId, targetCtmSessionId: w.laneSessionId, kind: 'lane.message',
    payloadJson: JSON.stringify({ text }), nextRetryAtMs: 0, createdAtMs: 0,
  }).id;
}

test('lead-relaunch: a LOCAL lane mid switch is HELD pending with last_error lead_relaunching, never target_gone', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = relaunchRouter({
    db: w.db, mutate: w.mutate, clock,
    sessionAlive: () => false,                  // the switch takes the session out of the live map
    leadSwitchPending: (id) => id === w.laneSessionId,
  });
  const rowId = enqueueLaneMessage(w, '[CTM takeover] the lead model is being switched; take the handoff');

  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.pending, 1, 'the row is held: not delivered, not gone');
  assert.equal(summary.gone, 0, 'a relaunching target is never counted gone');
  assert.equal(calls.length, 0, 'nothing is typed into a session that has not come back yet');

  const row = w.db.prepare('SELECT * FROM program_events WHERE id = ?').get(rowId);
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'lead_relaunching', 'the hold code is visible in last_error');
  assert.equal(row.lease_owner, null, 'the settle released the lease');
});

test('lead-relaunch: once the switch commits and the session is alive, the next drain DELIVERS the held row', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  let pending = true;
  let alive = false;
  const { router, calls } = relaunchRouter({
    db: w.db, mutate: w.mutate, clock,
    sessionAlive: () => alive, leadSwitchPending: () => pending,
  });
  const rowId = enqueueLaneMessage(w, 'handoff');
  assert.equal((await router.drainOnce({ owner: 'a' })).pending, 1);
  assert.equal(calls.length, 0);

  // The switch commits: the service no longer reports a pending switch and the relaunched process is up.
  pending = false; alive = true;
  clock.advance(2000); // past the first hold's backoff (S.backoffMsFor(1) === 2000)
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered, 1);
  assert.equal(summary.pending, 0);
  assert.equal(summary.gone, 0);
  assert.equal(calls.length, 1, 'the handoff is finally delivered');
  assert.equal(w.db.prepare('SELECT state FROM program_events WHERE id = ?').get(rowId).state, 'delivered');
});

test('lead-relaunch: no pending switch and a dead target is STILL target_gone/not_in_map (behaviour unchanged)', async () => {
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = relaunchRouter({
    db: w.db, mutate: w.mutate, clock,
    sessionAlive: () => false, leadSwitchPending: () => false,
  });
  const rowId = enqueueLaneMessage(w, 'nobody home');
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.gone, 1);
  assert.equal(summary.pending, 0);
  assert.equal(calls.length, 0);
  const row = w.db.prepare('SELECT * FROM program_events WHERE id = ?').get(rowId);
  assert.equal(row.state, 'target_gone');
  assert.equal(row.last_error, 'not_in_map', 'the local gone word is unchanged');

  // A host that wires NO reader at all (the pre-fix wiring) behaves exactly as today.
  const w2 = pworld.world();
  const clock2 = pworld.fakeClock();
  const bare = relaunchRouter({ db: w2.db, mutate: w2.mutate, clock: clock2, sessionAlive: () => false });
  const bareId = enqueueLaneMessage(w2, 'nobody home');
  const bareSummary = await bare.router.drainOnce({ owner: 'a' });
  assert.equal(bareSummary.gone, 1);
  assert.equal(w2.db.prepare('SELECT state FROM program_events WHERE id = ?').get(bareId).state, 'target_gone');
});

test('lead-relaunch: an ALIVE target with a pending switch is DELIVERED, not held (no awaiting_turn deadlock)', async () => {
  // `queued` / `awaiting_turn` also report hasPendingSwitch true, but the session is IN the map. Holding
  // then would deadlock: the switch confirms the model on the NEXT turn, and the next turn is exactly the
  // message we would be holding — so the hold must require `sessionAlive === false` too.
  const w = pworld.world();
  const clock = pworld.fakeClock();
  const { router, calls } = relaunchRouter({
    db: w.db, mutate: w.mutate, clock,
    sessionAlive: () => true,                    // awaiting_turn: the relaunched session is already up
    leadSwitchPending: (id) => id === w.laneSessionId,
  });
  const rowId = enqueueLaneMessage(w, 'handoff: confirm the switched model on your next turn');
  const summary = await router.drainOnce({ owner: 'a' });
  assert.equal(summary.delivered, 1, 'alive + pending switch is NOT held — the message is what confirms the switch');
  assert.equal(summary.pending, 0);
  assert.equal(summary.gone, 0);
  assert.equal(calls.length, 1);
  assert.equal(w.db.prepare('SELECT state FROM program_events WHERE id = ?').get(rowId).state, 'delivered');
});