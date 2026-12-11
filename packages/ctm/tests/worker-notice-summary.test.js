'use strict';

// The worker-stop notice is READABLE (one summarised batch, titles, 8-char ids) and ALWAYS LEDGERED
// (a client message id the id family accepts).
//
// The incident: CTM typed 29 lines into a lead — `[CTM] Delegated worker <uuid> stopped: exited. …`
// then 28 bare `Delegated worker <uuid> stopped: report_ready. …` lines. Claude Code stored the block
// as a `<pasted_content>` user message and it got NO row in `ctm_remote_submissions`, so the phone
// filed it as the owner's own words. The fix covers the wording/batching, the id and the row.
//
// Tier: unit. In-memory DB + temp dirs only, no CTM, no port, no sleeping.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const Database = require('better-sqlite3');

const notices = require('../lib/session-create/worker-notices');
const {
  createTerminalBackstop, batchClientMessageId, CLIENT_MESSAGE_ID_RE, TERMINAL_BACKSTOP_GRACE_MS,
} = require('../lib/session-create/worker-terminal-backstop');
const relayStore = require('../lib/remote-relay-store');
const { extractFunctionSource } = require('./helpers/source-slice');

// Made-up, UUID-shaped fixtures (never a real session id). The worker ids ARE 36-char UUIDs on
// purpose: the batch must never echo one.
const LEAD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const T0 = 1_762_000_000_000;
const TAIL = 'Read memda_worker_status or memda_worker_wait for details.';
const REMOTE_TERMINAL_PART = path.join(__dirname, '..', 'server', 'parts', '13-remote-terminal.js');

function workerId(i) { return `${String(i).padStart(8, '0')}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`; }
// The 8-char prefix a batch line is allowed to print, and the full-id family a batch must never print.
function shortId(i) { return String(i).padStart(8, '0'); }
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-worker-notice-summary-')); }
function cleanup(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ } }

/** A terminal receipt in the shape `enqueueNotice` consumes, carrying the delegate `title`. */
function terminalReceipt({ receiptId, workerId: id = workerId(0), status = 'report_ready', title = '', launchJson = null, at = T0 }) {
  return {
    kind: 'terminal', receipt_id: receiptId, worker_id: id, generation: 1,
    parent_ctm_session_id: LEAD, at_ms: at, title, launch_json: launchJson, evidence: { status },
  };
}

/**
 * A stand-in for the two reads the title resolution makes through its deps: the CTM session row
 * (`getSessionTitleNew`, the name the owner reads in the sidebar) and the worker row.
 */
function fakeDb({ titles = {}, rows = {} } = {}) {
  return {
    getSessionTitleNew: (id) => {
      const title = titles[String(id)];
      return title ? { title, userRenamed: false } : null;
    },
    getWorkerSession: (id) => rows[String(id)] || null,
    // The boot rebuild's one read. Empty by default: the tests below hand the module its db directly.
    listTerminalWorkerSessionsSince: () => [],
  };
}

/** One backstop wired like server/init/14.js: the real queue, an injected clock and delivery sink. */
function buildBackstop({ stateDir, now, dbModule = null }) {
  const submissions = [];
  const diagnostics = [];
  const backstop = createTerminalBackstop({
    notices,
    getSession: () => ({}),
    submitToLead: (args) => { submissions.push(args); return { ok: true, deliveredVia: 'pty' }; },
    markDelivered: async () => {},
    dbModule,
    stateDir,
    recordDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
    now,
    graceMs: TERMINAL_BACKSTOP_GRACE_MS,
    enabled: () => true,
  });
  return { backstop, submissions, diagnostics };
}

/**
 * The REAL `_createRemoteSubmissionRecord` (server/parts/13-remote-terminal.js), extracted and run in
 * a vm with the REAL `lib/remote-relay-store.js` and an in-memory DB — the narrowest seam between the
 * batch's id and the `ctm_remote_submissions` row the phone's read-time join needs.
 */
function buildRecordFn({ db, diagnostics, store = relayStore }) {
  const source = fs.readFileSync(REMOTE_TERMINAL_PART, 'utf8');
  const { text: fnSource } = extractFunctionSource(source, '_createRemoteSubmissionRecord', {
    kind: 'function', sourcePath: REMOTE_TERMINAL_PART,
  });
  const sandbox = {
    S: { remoteRelayStore: store, dbModule: { getDb: () => db } },
    wsOutbound: {
      recordSessionDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    },
    console,
  };
  return vm.runInContext(`(${fnSource})`, vm.createContext(sandbox));
}

// ─── 7 pending notices become ONE summarised submission ─────────────────────────────────────

test('7 pending notices (6 report_ready, 1 exited) become ONE submission — header, quoted titles, 8-char ids, one tail', async () => {
  const dir = tempDir();
  notices._resetForTest();
  try {
    const titles = ['fix pin test', 'wake failure forensics', 'ledger drop', 'notice batching', 'phone wake', 'worker stop'];
    titles.forEach((title, i) => notices.enqueueNotice(terminalReceipt({ receiptId: `r-${i}`, workerId: workerId(i), title })));
    notices.enqueueNotice(terminalReceipt({ receiptId: 'r-exited', workerId: workerId(6), status: 'exited', title: 'exited one' }));

    const { backstop, submissions } = buildBackstop({ stateDir: dir, now: () => T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000 });
    const result = await backstop.sweep();

    assert.deepEqual(result.delivered, [LEAD], 'the whole batch reached the lead');
    assert.equal(submissions.length, 1, 'exactly one submission for the batch, never 7');
    const text = submissions[0].text;
    const lines = text.split('\n');

    assert.equal(lines[0], '[CTM] 7 delegated workers stopped — 6 reports ready, 1 exited without a report:', 'the summary header');
    assert.equal(lines[1], '- "fix pin test" (00000000) — report ready', 'quoted title + 8-char id + per-line status');
    assert.ok(lines.some((line) => line === '- "exited one" (00000006) — exited without a report'), 'the exited worker reads `exited without a report`');
    assert.equal(lines.filter((line) => line === TAIL).length, 1, 'exactly ONE tail line');
    assert.equal(lines[lines.length - 1], TAIL, 'and it is the last line');
    assert.equal(lines.length, 1 + 7 + 1, 'header + 7 worker lines + tail');

    for (let i = 0; i < 7; i += 1) assert.ok(!text.includes(workerId(i)), `no 36-char UUID for worker ${i}`);
    assert.equal(UUID_RE.test(text), false, 'no 36-char UUID anywhere in the batch');
    assert.ok(CLIENT_MESSAGE_ID_RE.test(submissions[0].clientMessageId), 'the batch id is contract-clean');
  } finally {
    notices._resetForTest();
    cleanup(dir);
  }
});

test('the header omits a status kind nobody has, and a 12-strong batch summarises the rest as `… and K more`', async () => {
  notices._resetForTest();
  try {
    for (let i = 0; i < 12; i += 1) {
      notices.enqueueNotice(terminalReceipt({ receiptId: `r-${i}`, workerId: workerId(i), status: i === 11 ? 'failed' : 'report_ready', title: `t${i}` }));
    }
    const dir = tempDir();
    try {
      const { backstop, submissions } = buildBackstop({ stateDir: dir, now: () => T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000 });
      await backstop.sweep();
      const lines = submissions[0].text.split('\n');
      assert.equal(lines[0], '[CTM] 12 delegated workers stopped — 11 reports ready, 1 failed:', 'no `0 exited` kind');
      assert.equal(lines.length, 1 + 10 + 1 + 1, 'header + 10 lines + `… and 2 more` + tail');
      assert.equal(lines[11], '- … and 2 more');
      assert.equal(lines[12], TAIL);
    } finally { cleanup(dir); }
  } finally { notices._resetForTest(); }
});

// ─── The three single-notice phrasings ─────────────────────────────────────────────────────

test('a single notice reads `finished — report ready` / `exited without a report` / `failed: …`, with the 8-char id and the pointer tail', () => {
  const id = workerId(3);
  const ready = notices.noticeText(terminalReceipt({ receiptId: 'r', workerId: id, status: 'report_ready', title: 'fix pin test' }));
  assert.equal(ready, `Worker "fix pin test" (00000003) finished — report ready. ${TAIL}`);

  const exited = notices.noticeText(terminalReceipt({ receiptId: 'r', workerId: id, status: 'exited', title: 'wake failure forensics' }));
  assert.equal(exited, `Worker "wake failure forensics" (00000003) exited without a report. ${TAIL}`);

  const failed = notices.noticeText({
    worker_id: id,
    evidence: { status: 'failed', failure_class: 'budget', terminal_code: 'provider_output_budget', next_step: 'Resume once with a corrective message.' },
  });
  assert.equal(failed, 'Worker (00000003) failed: budget provider_output_budget. Resume once with a corrective message.', 'a titleless failure still names the worker, its class/code, and its full stop before the tail');

  for (const text of [ready, exited, failed]) {
    assert.ok(text.length <= 400 && !text.includes('\n'), 'MAX_TEXT still caps the line');
    assert.ok(!UUID_RE.test(text), 'never the whole UUID');
  }
});

// ─── A 29-notice batch's id is contract-clean AND the real writer lands a row ──────────────

test('a 29-notice batch id matches CLIENT_MESSAGE_ID_RE, while the old comma-joined id does not', () => {
  const pending = [];
  for (let i = 0; i < 29; i += 1) {
    pending.push({ kind: 'terminal', receipt_id: `receipt-${i}-${'x'.repeat(24)}`, worker_id: workerId(i), status: 'report_ready', title: `t${i}`, text: 'x' });
  }
  const id = batchClientMessageId(LEAD, pending);
  assert.match(id, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/, 'the batch id satisfies the family');
  assert.ok(CLIENT_MESSAGE_ID_RE.test(id));
  assert.ok(id.length <= 160 && !id.includes(','), 'no commas, within the length cap');
  assert.equal(id, `worker-terminal-backstop:${LEAD}:${crypto.createHash('sha256').update(pending.map((n) => n.receipt_id).join('\n')).digest('hex').slice(0, 16)}`, 'deterministic');
  assert.equal(batchClientMessageId(LEAD, pending), id, 'a retry mints the identical id');

  // The DROP: the old `…:<lead>:<id>,<id>,…` form is what the id family rejects — the reason a batch
  // could never be keyed in the ledger.
  const oldId = `worker-terminal-backstop:${LEAD}:${pending.map((n) => n.receipt_id).join(',')}`;
  assert.equal(CLIENT_MESSAGE_ID_RE.test(oldId), false, 'the old comma-joined id is not a valid client message id');

  // … and a single notice keeps the readable id, which is itself contract-clean.
  const one = batchClientMessageId(LEAD, [pending[0]]);
  assert.equal(one, `worker-terminal-backstop:${LEAD}:${pending[0].receipt_id}`);
  assert.ok(CLIENT_MESSAGE_ID_RE.test(one));
});

test('the REAL record function writes a ctm_remote_submissions row for the 29-notice batch id', async () => {
  const pending = [];
  for (let i = 0; i < 29; i += 1) pending.push({ receipt_id: `receipt-${i}-${'x'.repeat(24)}`, worker_id: workerId(i) });
  const id = batchClientMessageId(LEAD, pending);

  const db = new Database(':memory:');
  try {
    relayStore.ensureRemoteRelaySchema(db);
    const diagnostics = [];
    const record = buildRecordFn({ db, diagnostics });
    const row = await record(LEAD, 'the 29-notice batch', { messageId: id, messageType: 'session.send_message', source: 'program-events' });

    assert.ok(row, 'the ledger row is written, not dropped');
    assert.equal(relayStore.getSubmissionText(db, id), 'the 29-notice batch', 'the full text is durable beside the id');
    const stored = db.prepare('SELECT message_id FROM ctm_remote_submissions WHERE session_id = ?').all(LEAD);
    assert.deepEqual(stored.map((r) => r.message_id), [id], 'exactly one row, keyed by the batch id');
    assert.deepEqual(diagnostics, [], 'no failure diagnostic on the happy path');
  } finally {
    db.close();
  }
});

// ─── A ledger write failure leaves a diagnostic and a log line ─────────────────────────────

test('a ledger write failure records remote-submission-create-error and warns once, never silent', async () => {
  const diagnostics = [];
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const store = { upsertRemoteSubmission: () => { throw new Error('disk full'); } };
    const record = buildRecordFn({ db: {}, diagnostics, store });
    const out = await record(LEAD, 'text', { messageId: 'worker-terminal-backstop:x:deadbeefdeadbeef', messageType: 'session.send_message' });

    assert.equal(out, null, 'a failed record returns null, never throws into the caller');
    assert.equal(diagnostics.length, 1, 'the durable diagnostic row');
    // The details object is minted inside the vm realm, so compare field by field (a cross-realm
    // prototype makes a strict deep-equal fail on identical values).
    assert.equal(diagnostics[0].sessionId, LEAD);
    assert.equal(diagnostics[0].event, 'remote-submission-create-error');
    assert.equal(diagnostics[0].details.messageId, 'worker-terminal-backstop:x:deadbeefdeadbeef');
    assert.equal(diagnostics[0].details.error, 'disk full');
    assert.equal(warnings.length, 1, 'exactly one visible log line');
    assert.match(warnings[0], /remote-submission-create-error/, 'the log line names the failure');
  } finally {
    console.warn = origWarn;
  }
});

// ─── correction: the title is RELIABLE, resolved from the running truth at enqueue time ───────

test('a receipt with no title takes the worker\'s CTM session title (the sidebar name), lane prefix stripped', () => {
  notices._resetForTest();
  const dir = tempDir();
  try {
    const worker = workerId(0);
    const db = fakeDb({ titles: { [LEAD]: 'phone-wake-msgs', [worker]: 'phone-wake-msgs: wake failure forensics' } });
    notices.enqueueNotice(terminalReceipt({ receiptId: 'r-1', workerId: worker }), { dbModule: db });

    const drained = notices.drainNotices(LEAD, { now: T0, dbModule: db, stateDir: dir });
    assert.equal(drained.notices.length, 1);
    assert.equal(drained.notices[0].title, 'wake failure forensics', 'the lead\'s own lane prefix is stripped');
    assert.equal(
      drained.notices[0].text,
      `Worker "wake failure forensics" (${shortId(0)}) finished — report ready. ${TAIL}`,
      'the line names the worker the owner sees in the sidebar',
    );
  } finally {
    notices._resetForTest();
    cleanup(dir);
  }
});

test('another lane\'s prefix is part of the name and is KEPT', () => {
  notices._resetForTest();
  const dir = tempDir();
  try {
    const worker = workerId(1);
    const db = fakeDb({ titles: { [LEAD]: 'phone-wake-msgs', [worker]: 'pin-test-lane: fix pin test' } });
    notices.enqueueNotice(terminalReceipt({ receiptId: 'r-2', workerId: worker }), { dbModule: db });
    const drained = notices.drainNotices(LEAD, { now: T0, dbModule: db, stateDir: dir });
    assert.equal(drained.notices[0].title, 'pin-test-lane: fix pin test', 'only the LEAD\'s own lane prefix is stripped');
  } finally {
    notices._resetForTest();
    cleanup(dir);
  }
});

test('no session title falls back to the brief basename, extension dropped', () => {
  notices._resetForTest();
  try {
    const worker = workerId(2);
    const db = fakeDb({ titles: { [LEAD]: 'phone-wake-msgs' } });
    notices.enqueueNotice(terminalReceipt({
      receiptId: 'r-3', workerId: worker,
      launchJson: { cwd: '/tmp', originalBriefPath: '/home/x/.memda/briefs/worker-stop-notices.brief.md' },
    }), { dbModule: db });
    const drained = notices.drainNotices(LEAD, { now: T0, dbModule: db, stateDir: tempDir() });
    assert.equal(drained.notices[0].title, 'worker-stop-notices.brief', 'the brief basename names the worker');
    assert.match(drained.notices[0].text, /^Worker "worker-stop-notices\.brief" \(00000002\) finished — report ready\./);
  } finally { notices._resetForTest(); }
});

test('a titleless receipt with no launch_json takes the brief basename off the WORKER ROW', () => {
  notices._resetForTest();
  const dir = tempDir();
  try {
    const worker = workerId(4);
    const db = fakeDb({
      titles: { [LEAD]: 'phone-wake-msgs' },
      rows: { [worker]: { ctm_session_id: worker, launch_json: JSON.stringify({ briefPath: '/home/x/.memda/briefs/worker-stop-notices.md' }) } },
    });
    // The receipt carries neither a title nor launch_json -- only the row knows the brief.
    notices.enqueueNotice(terminalReceipt({ receiptId: 'r-row', workerId: worker, status: 'exited' }), { dbModule: db });
    const drained = notices.drainNotices(LEAD, { now: T0, dbModule: db, stateDir: dir });
    assert.equal(drained.notices[0].title, 'worker-stop-notices', 'the row\'s brief basename names the worker');
    assert.equal(
      drained.notices[0].text,
      `Worker "worker-stop-notices" (${shortId(4)}) exited without a report. ${TAIL}`,
    );
  } finally {
    notices._resetForTest();
    cleanup(dir);
  }
});

test('a notice enqueued BARE is named at ENQUEUE time from the dbModule the boot hand-off stored — the drain itself reads no DB', async () => {
  notices._resetForTest();
  const dir = tempDir();
  try {
    const db = fakeDb({
      titles: {
        [LEAD]: 'phone-wake-msgs',
        [workerId(3)]: 'phone-wake-msgs: wake failure forensics',
        [workerId(4)]: 'phone-wake-msgs: ledger drop',
      },
    });
    // The ONE boot hand-off (server/parts/57-pid-command.js passes S.dbModule): `_bootDbModule` is set,
    // nothing is rebuilt (no undelivered rows), and the module now owns the running db.
    assert.equal(notices.rebuildFromDb({ now: T0, dbModule: db }), 0, 'no undelivered rows to rebuild');

    // The live enqueue call site hands over a BARE receipt (worker-observability#publishWorkerEvent):
    // no title, no dbModule -- exactly the shape that used to reach the batch nameless.
    const n1 = notices.enqueueNotice(terminalReceipt({ receiptId: 'r-4', workerId: workerId(3) }));
    const n2 = notices.enqueueNotice(terminalReceipt({ receiptId: 'r-5', workerId: workerId(4), status: 'exited' }));
    assert.equal(n1.title, 'wake failure forensics', 'named at ENQUEUE time, from the boot hand-off');
    assert.equal(n2.title, 'ledger drop');

    // The DRAIN is handed a dbModule that counts every property read — it must read nothing.
    // `abandon()` keeps the deferred `commit()` (the only writer) off this path.
    let calls = 0;
    const spy = new Proxy({}, { get: () => () => { calls += 1; return null; } });
    const drained = notices.drainNotices(LEAD, { now: T0, dbModule: spy, stateDir: dir });
    assert.equal(drained.notices.length, 2, 'both notices drained');
    assert.equal(calls, 0, 'no DB call on the request path');
    drained.abandon();

    // …and the batch the lead receives prints the names the entries already carry.
    const { backstop, submissions } = buildBackstop({ stateDir: dir, now: () => T0 + TERMINAL_BACKSTOP_GRACE_MS + 1000, dbModule: db });
    const result = await backstop.sweep();
    assert.equal(result.delivered.length, 1, 'the batch reached the lead');
    const lines = submissions[0].text.split('\n');
    assert.equal(lines[0], '[CTM] 2 delegated workers stopped — 1 report ready, 1 exited without a report:');
    assert.equal(lines[1], '- "wake failure forensics" (00000003) — report ready');
    assert.equal(lines[2], '- "ledger drop" (00000004) — exited without a report');
    assert.equal(lines[3], TAIL);
  } finally {
    notices._resetForTest();
    cleanup(dir);
  }
});

test('a failed notice keeps its budget figures and its full stop before the tail', () => {
  const budget = notices.noticeText({
    worker_id: workerId(5),
    evidence: {
      status: 'failed', failure_class: 'budget', terminal_code: 'provider_request_budget',
      budget_used: 128, budget_limit: 128, next_step: 'Resume once with a corrective message.',
    },
  });
  assert.equal(budget, `Worker (${shortId(5)}) failed: budget provider_request_budget 128/128. Resume once with a corrective message.`, 'the figures ride the class/code');

  const noFigures = notices.noticeText({ worker_id: workerId(5), evidence: { status: 'failed', failure_class: 'budget' } });
  assert.equal(noFigures, 'Worker (00000005) failed: budget. Read the diff and report.', 'no budget detail still closes the class sentence with a full stop');
  assert.equal(notices.noticeLineState({ status: 'failed', failure_class: 'budget', terminal_code: 'provider_request_budget', budget_used: 128, budget_limit: 128 }), 'failed: budget provider_request_budget 128/128', 'and the batch line carries them too');
});
