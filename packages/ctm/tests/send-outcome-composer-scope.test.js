'use strict';

// The composer status belongs to its send.
//
//   An empty-reason not_delivered row never renders a bare sentence; a stored lastError wins.
//   composerLine: unclaimed not_delivered rows → null; claimed one → its line; newest in-flight wins.
//   apply()'s retry_same clears autoRequeued so the row is no longer a busy re-queue.
//   The new API is exported in node AND on the browser global.
//   normalizeEntry round-trips the outcome fields; a wrong-typed field is dropped.
//   A sliced updateRemoteOutboxStatus never paints an unclaimed failed row under a newer send.
//   A sliced setComposerStatus releases the claim only on an explicit releaseClaim:true write.
//   The 50-row meta test (normalize→reload round-trip × random claim).
//   The literal 'Reply failed.' does not occur anywhere under public/m/.
//
// The shipped modules run in node (module.exports); the browser-global arm and the sliced app.js function
// run through tests/helpers/source-slice.js, exactly as terminal-draft-auth.01.test.js does.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const outcome = require('../public/m/send-outcome');
const policy = require('../public/m/command-outcome-policy');

const TYPES = new Set(['session.send_message', 'memda.send_message', 'session.select_choice', 'approval.respond', 'session.cancel_stream', 'session.submit_input']);
const MESSAGE_TYPES = new Set(['session.send_message', 'memda.send_message']);
const NORMALIZE_OPTIONS = { types: TYPES, messageTypes: MESSAGE_TYPES, providerKey: (value) => String(value || '').trim() };

// app.js's own client copy, reduced to the codes these tests exercise (a copy equal to the code counts
// as "no client copy" per the rule; '' is the app's own "no sentence" answer).
const CLIENT_COPY = (code) => ({
  session_busy: 'The agent is still working.',
  session_not_found: 'CTM could not find this session right now.',
  confirm_unreachable: "Couldn't reach the computer to confirm.",
}[code] || '');

const NOW = 1_700_000_000_000;

/** One outbox row as app.js builds it: a frozen command plus whatever outcome fields apply() wrote. */
function makeRow(over = {}) {
  const id = over.id || 'phone-row';
  const sessionId = over.sessionId || 's1';
  const body = { session_id: sessionId, text: 'hello' };
  return {
    id, type: 'session.send_message', body, sessionId, text: 'hello', attachments: [],
    actionKind: '', actionKey: '', enqueuedAt: 1, attempts: 0, nextAttemptAt: 0, status: 'queued', lastError: '',
    command: { id, type: 'session.send_message', body },
    ...over,
  };
}

// ── ────────────────────────────────────────────────────────────────────────────────────────
test('an empty-reason not_delivered row never renders a bare sentence', () => {
  const bare = outcome.statusLine({ status: 'not_delivered', reason: '' }, { clientCopy: () => 'Reply failed.' });
  assert.equal(bare, outcome.EMPTY_REASON_SENTENCE);
  assert.notEqual(bare, 'Reply failed.');
  assert.ok(bare.length > 0 && bare !== '', 'never a bare/empty sentence');

  const withLastError = outcome.statusLine({ status: 'not_delivered', reason: '', lastError: 'X' }, { clientCopy: () => 'Reply failed.' });
  assert.equal(withLastError, 'X', "the row's own stored sentence wins over the code-less fallback");

  const withMessage = outcome.statusLine({ status: 'not_delivered', reason: '', message: 'The box said no.' }, { clientCopy: () => 'Reply failed.' });
  assert.equal(withMessage, 'The box said no.');
});

// ── ────────────────────────────────────────────────────────────────────────────────────────
test('composerLine — claim owns the composer; unclaimed failures never do; newest in-flight wins', () => {
  const failed = makeRow({ id: 'old-fail', status: 'not_delivered', reason: 'session_busy', enqueuedAt: 5 });
  assert.equal(outcome.composerLine([failed], { claimId: '', clientCopy: CLIENT_COPY }), null, 'an unclaimed failure is not painted');

  const claimed = outcome.composerLine([failed], { claimId: 'old-fail', clientCopy: CLIENT_COPY, now: NOW });
  assert.deepEqual(claimed, { entryId: 'old-fail', text: 'Not sent — nothing was typed. The agent is still working.', kind: 'error' });

  const older = makeRow({ id: 'older', status: 'reconciling', enqueuedAt: 100 });
  const newer = makeRow({ id: 'newer', status: 'reconciling', enqueuedAt: 200 });
  const line = outcome.composerLine([failed, older, newer], { clientCopy: CLIENT_COPY, now: NOW });
  assert.equal(line.entryId, 'newer', 'the newest in-flight row wins, never the older failed one');
  assert.equal(line.text, 'Confirming delivery…');
  assert.equal(line.kind, '', 'a reconciling row is not an error');

  // A claim that names a row no longer present (delivered) falls through to the newest in-flight row.
  const afterDeliver = outcome.composerLine([older], { claimId: 'delivered-row', clientCopy: CLIENT_COPY, now: NOW });
  assert.equal(afterDeliver.entryId, 'older');
});

// ── ──────────────────────────────────────────────────────────────────────────────────
test('a same-id retry clears autoRequeued and stops drawing the busy-requeue line', () => {
  const entry = makeRow({ id: 'busy', status: 'queued', autoRequeued: true, autoRetries: 2, firstAttemptAt: NOW });
  const decision = outcome.apply(entry, { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'Box' }, { status: 503, now: NOW });
  assert.equal(decision.next, 'retry_same');
  assert.equal(entry.status, 'retrying');
  assert.equal(entry.autoRequeued, false);
  assert.equal(entry.autoRetries, 2, 'the retry counter is kept');
  assert.equal(outcome.statusLine(entry, { now: NOW }), '', 'the busy-requeue line is gone');
  assert.notEqual(outcome.statusLine(entry, { now: NOW }), outcome.busyRequeueLine(entry, NOW));
});

// ── ────────────────────────────────────────────────────────────────────────────────────────
test('the new API is exported in node and on the browser global', () => {
  const keys = ['OUTCOME_FIELDS', 'carryOutcomeFields', 'composerLine', 'EMPTY_REASON_SENTENCE'];
  for (const key of keys) assert.ok(key in outcome, `node export: ${key}`);
  assert.equal(typeof outcome.EMPTY_REASON_SENTENCE, 'string');
  assert.equal(typeof outcome.OUTCOME_FIELDS, 'object');

  const context = { console, window: {} };
  context.window.window = context.window;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'remote-outcome-codes.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public', 'm', 'send-outcome.js'), 'utf8'), context);
  const browser = context.window.CTMSendOutcome;
  assert.ok(browser, 'the browser global is published');
  for (const key of keys) assert.ok(key in browser, `browser export: ${key}`);
});

// ── ──────────────────────────────────────────────────────────────────────────────────
test('normalizeEntry round-trips the outcome fields; a wrong-typed field is dropped', () => {
  const raw = makeRow({
    id: 'rt', status: 'not_delivered', reason: 'session_busy', message: 'm', effect: 'none', action: 'resend',
    autoRequeued: false, autoRetries: 2, firstAttemptAt: 11, reconcileStartedAt: 22, reconcileStep: 3, lastError: 'The agent is still working.',
    // The busy_timeout give-up fields ride the round-trip like every other outcome field.
    busyLastReason: 'provider_not_ready', busyLastMessage: 'The agent is still starting. CTM will send this when its prompt is ready.',
    busyAttempts: 7, busyCapFired: 'attempts',
  });
  const entry = policy.normalizeEntry(raw, NORMALIZE_OPTIONS);
  assert.ok(entry, 'the row survives normalizeEntry');
  for (const key of ['reason', 'message', 'effect', 'action', 'autoRequeued', 'autoRetries', 'firstAttemptAt', 'reconcileStartedAt', 'reconcileStep', 'lastError',
    'busyLastReason', 'busyLastMessage', 'busyAttempts', 'busyCapFired']) {
    assert.equal(entry[key], raw[key], `${key} round-trips`);
  }

  const wrong = policy.normalizeEntry(makeRow({
    id: 'wt', status: 'not_delivered', reason: 'session_busy', effect: 123, autoRetries: '2',
    busyAttempts: '7', busyCapFired: 1,
  }), NORMALIZE_OPTIONS);
  assert.equal(wrong.effect, undefined, 'a wrong-typed effect is dropped');
  assert.equal(wrong.autoRetries, undefined, 'a wrong-typed counter is dropped');
  assert.equal(wrong.busyAttempts, undefined, 'a wrong-typed busy try count is dropped');
  assert.equal(wrong.busyCapFired, undefined, 'a wrong-typed cap flag is dropped');

  // The `attempted` branch (no frozen command) still owns its fields — never resurrects them.
  const attempted = { id: 'att', type: 'session.send_message', body: { session_id: 's1', text: 'hello' }, text: 'hello', status: 'not_delivered', reason: 'session_busy', message: 'The box said no.', effect: 'none' };
  const forced = policy.normalizeEntry(attempted, NORMALIZE_OPTIONS);
  assert.equal(forced.status, 'not_delivered');
  assert.equal(forced.reason, 'not_dispatched', 'the attempted branch overrides the carried reason');
  assert.equal(forced.effect, 'unknown');
  assert.equal(forced.message, '', 'a stale carried message never outranks the sentence');

  // An attempted row with NO frozen command reloads in the terminal state — the stale reconcile
  // progress and busy-requeue flag a crashed session left behind are reset, exactly like apply()'s
  // not_delivered branch. (Without the reset, carryOutcomeFields would carry them over.)
  const staleAttempt = {
    id: 'att2', type: 'session.send_message', body: { session_id: 's1', text: 'hello' }, text: 'hello',
    status: 'reconciling', attempts: 2, reconcileStartedAt: 12345, reconcileStep: 4, autoRequeued: true,
  };
  const reloaded = policy.normalizeEntry(staleAttempt, NORMALIZE_OPTIONS);
  assert.equal(reloaded.status, 'not_delivered');
  assert.equal(reloaded.reason, 'not_dispatched');
  assert.equal(reloaded.reconcileStartedAt, 0, 'no reconcile progress survives the reload');
  assert.equal(reloaded.reconcileStep, 0);
  assert.equal(reloaded.autoRequeued, false, 'the busy-requeue flag is cleared on the terminal row');
});

// ── The sliced app.js function, driven with real shims ──────────────────────────────────────────
function runUpdateRemoteOutboxStatus(rows, claim, opts = {}) {
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const text = extractFunctionSource(source, 'updateRemoteOutboxStatus').text;
  const calls = [];
  const context = {
    window: { CTMSendOutcome: outcome },
    navigator: { onLine: opts.onLine !== false },
    state: { composerClaim: claim, activeSession: { id: opts.activeSessionId || 's1' } },
    activeOutboxEntries: () => rows,
    remoteOutboxClientCopy: CLIENT_COPY,
    remoteSendErrorMessage: (err) => `send-error:${err.message || ''}`,
    remoteOutboxSummary: (entries) => `${entries.length} repl${entries.length === 1 ? 'y' : 'ies'}`,
    setComposerStatus: (...args) => calls.push(args),
  };
  const fn = new Function('scope', `with (scope) { return (${text}); }`)(context);
  return { result: fn(), calls };
}

test('an old failed row never repaints the composer under a newer claimed delivered send', () => {
  const failed = makeRow({ id: 'old-fail', status: 'not_delivered', reason: '', message: '', lastError: 'Older failure.', enqueuedAt: 10 });
  const { result, calls } = runUpdateRemoteOutboxStatus([failed], { sessionId: 's1', entryId: 'delivered-new' });
  assert.equal(result, false, 'nothing is claimed that is still present, so the outbox writer defers');
  assert.equal(calls.length, 0, 'the composer is never handed the old row\'s text');

  // The claimed row itself owns the composer while it is present.
  const claimedFail = makeRow({ id: 'claimed', status: 'not_delivered', reason: 'session_busy', enqueuedAt: 10 });
  const owned = runUpdateRemoteOutboxStatus([claimedFail], { sessionId: 's1', entryId: 'claimed' });
  assert.equal(owned.result, true);
  assert.equal(owned.calls[0][0], 'Not sent — nothing was typed. The agent is still working.');
  assert.equal(owned.calls[0][3].sendId, 'claimed');
  assert.equal(owned.calls[0][3].source, 'outbox');

  // An in-flight row still paints when nothing is claimed.
  const sending = makeRow({ id: 'live', status: 'sending', enqueuedAt: 10 });
  const inflight = runUpdateRemoteOutboxStatus([sending], { sessionId: 's1', entryId: '' });
  assert.equal(inflight.result, true);
  assert.match(inflight.calls[0][0], /queued on this phone/);
});

// ── Which failing row's sentence the composer shows ─────────────────────────────────────────
test('the error line is the CLAIMED failing row, else the NEWEST failing row — never the oldest', () => {
  const older = makeRow({ id: 'older', status: 'retrying', lastError: 'Older failure.', enqueuedAt: 10 });
  const newer = makeRow({ id: 'newer', status: 'retrying', lastError: 'Newer failure.', enqueuedAt: 20 });

  // Two failing rows, the NEWER one claimed -> the newer row's sentence (the old find() showed the older row).
  const claimedNewer = runUpdateRemoteOutboxStatus([older, newer], { sessionId: 's1', entryId: 'newer' });
  assert.equal(claimedNewer.result, true);
  assert.equal(claimedNewer.calls[0][0], 'send-error:Newer failure. Retrying now.', "the claimed row's sentence wins");
  assert.equal(claimedNewer.calls[0][1], 'error');

  // The claim follows the ROW, not its position in the list.
  const claimedOlder = runUpdateRemoteOutboxStatus([newer, older], { sessionId: 's1', entryId: 'older' });
  assert.equal(claimedOlder.calls[0][0], 'send-error:Older failure. Retrying now.');

  // No claim -> the newest failing row, whatever the array order.
  const unclaimed = runUpdateRemoteOutboxStatus([newer, older], { sessionId: 's1', entryId: '' });
  assert.equal(unclaimed.calls[0][0], 'send-error:Newer failure. Retrying now.');

  // The claimed row is present but carries no error -> it speaks alone; no other row's error shows under it.
  const cleanClaim = makeRow({ id: 'clean', status: 'retrying', lastError: '', enqueuedAt: 30 });
  const claimedClean = runUpdateRemoteOutboxStatus([older, newer, cleanClaim], { sessionId: 's1', entryId: 'clean' });
  assert.doesNotMatch(String(claimedClean.calls[0][0]), /send-error|failure/, "an older row's error never paints under the claimed send");

  // A claim naming a row that is gone (delivered) falls back to the newest failing row.
  const goneClaim = runUpdateRemoteOutboxStatus([older, newer], { sessionId: 's1', entryId: 'delivered-and-removed' });
  assert.equal(goneClaim.calls[0][0], 'send-error:Newer failure. Retrying now.');
});

// ── Meta ─────────────────────────────────────────────────────────────────────────────────────
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('meta: 50 rows round-trip through normalizeEntry and composerLine never paints an unclaimed failure', () => {
  const rand = mulberry32(0x5eed);
  const pick = (list) => list[Math.floor(rand() * list.length) % list.length];
  const statuses = ['queued', 'sending', 'retrying', 'reconciling', 'not_delivered'];
  const reasons = ['session_busy', 'session_not_found', 'confirm_unreachable', 'a_code_from_the_future'];
  const lines = [];

  for (let i = 0; i < 50; i += 1) {
    const id = `row-${i}`;
    const sessionId = pick(['s1', 's2']);
    const status = pick(statuses);
    const stripped = i % 2 === 1; // half the rows come back from storage with no reason/message at all
    const reason = stripped ? '' : pick(reasons);
    const raw = makeRow({
      id, sessionId, status, reason,
      message: stripped ? '' : (rand() < 0.5 ? 'server said no' : ''),
      lastError: stripped ? '' : (rand() < 0.5 ? 'a stored sentence' : ''),
      effect: pick(['none', 'partial', 'unknown', '']),
      autoRequeued: rand() < 0.3,
      autoRetries: Math.floor(rand() * 7),
      enqueuedAt: i,
    });
    const before = outcome.statusLine(raw, { clientCopy: CLIENT_COPY, now: NOW });

    const normalized = policy.normalizeEntry(raw, NORMALIZE_OPTIONS);
    assert.ok(normalized, `row ${id} survives normalizeEntry`);
    const after = outcome.statusLine(normalized, { clientCopy: CLIENT_COPY, now: NOW });
    assert.equal(after, before, `row ${id} renders the same line after the reload round-trip`);
    if (before) {
      assert.notEqual(before.trim(), '', `row ${id}: never a bare/empty sentence`);
      assert.notEqual(before, 'Reply failed.');
      assert.ok(!reasons.includes(before.trim()), `row ${id}: a raw code is never shown on its own`);
      lines.push(before);
    }
  }
  assert.ok(lines.length > 0, 'the meta test exercised real lines');

  // A random claim over the whole reloaded set: an unclaimed not_delivered row's text never appears.
  for (let i = 0; i < 50; i += 1) {
    const rows = Array.from({ length: 1 + Math.floor(rand() * 6) }, (_, k) => {
      const id = `m-${i}-${k}`;
      const sessionId = pick(['s1', 's2']);
      const status = pick(statuses);
      const reason = rand() < 0.5 ? '' : pick(reasons);
      return policy.normalizeEntry(makeRow({ id, sessionId, status, reason, lastError: rand() < 0.5 ? 'kept sentence' : '', enqueuedAt: k }), NORMALIZE_OPTIONS);
    });
    const claimId = rand() < 0.5 && rows.length ? rows[Math.floor(rand() * rows.length)].id : '';
    const claim = { sessionId: 's1', entryId: claimId };
    const line = outcome.composerLine(rows, { claimId, clientCopy: CLIENT_COPY, now: NOW });
    if (!line) continue;
    assert.notEqual(line.text.trim(), '', 'composerLine never returns a bare/empty sentence');
    assert.notEqual(line.text, 'Reply failed.');
    const owner = rows.find((row) => row.id === line.entryId);
    assert.ok(owner, 'the line is owned by a row that exists');
    if (owner.status === 'not_delivered') {
      assert.equal(line.entryId, claimId, 'a not_delivered row only paints when it holds the claim');
    }
  }
});

// ── The literal is gone from the phone source ────────────────────────────────────────────────
test("the literal 'Reply failed.' does not occur anywhere under public/m/", () => {
  const dir = path.join(ROOT, 'public', 'm');
  const offenders = [];
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      if (fs.statSync(full).isDirectory()) { walk(full); continue; }
      if (!full.endsWith('.js')) continue;
      if (fs.readFileSync(full, 'utf8').includes('Reply failed.')) offenders.push(path.relative(ROOT, full));
    }
  };
  walk(dir);
  assert.deepEqual(offenders, [], 'no bare "Reply failed." literal survives under public/m/');
});

// ── The claim is released ONLY by an explicit release write ───────────────────────────────
// Sliced setComposerStatus, driven against a shim element. The first cut released on ANY empty write, which
// dropped the claim when an attachment clear / submission clear ran right after a send with attachments.
function runSetComposerStatus(claim, ...args) {
  const source = fs.readFileSync(require.resolve('../public/m/app'), 'utf8');
  const text = extractFunctionSource(source, 'setComposerStatus').text;
  const el = { textContent: '', className: '', dataset: {} };
  const context = { composerElement: () => el, state: { composerClaim: claim } };
  const fn = new Function('scope', `with (scope) { return (${text}); }`)(context);
  fn(...args);
  return { state: context.state, el };
}

test('an empty write keeps the claim unless it opts in with releaseClaim:true', () => {
  const claim = { sessionId: 's1', entryId: 'e1' };
  const kept = { sessionId: 's1', entryId: 'e1' };

  // The clears that must NOT release: attachment removal, the remote-submission clear, a status write.
  assert.deepEqual(runSetComposerStatus(claim, '', '', null, {}).state.composerClaim, kept, 'a bare empty write keeps the claim');
  assert.deepEqual(runSetComposerStatus(claim, '', '', null, { source: 'attachment' }).state.composerClaim, kept, 'an attachment clear keeps the claim');
  assert.deepEqual(runSetComposerStatus(claim, '', '', null, { source: 'remote-submission' }).state.composerClaim, kept, 'a submission clear keeps the claim');
  assert.deepEqual(runSetComposerStatus(claim, 'Queued on this phone…', '').state.composerClaim, kept, 'a non-empty status keeps the claim');

  // The explicit release sites clear it.
  assert.deepEqual(runSetComposerStatus(claim, '', '', null, { releaseClaim: true }).state.composerClaim, { sessionId: '', entryId: '' }, 'releaseClaim:true clears the claim');

  // releaseClaim is strict, and the outbox writer's own tagged line never releases.
  assert.deepEqual(runSetComposerStatus(claim, '', '', null, { releaseClaim: 1 }).state.composerClaim, kept, 'releaseClaim:1 is not true');
  const tagged = runSetComposerStatus(claim, 'Not sent — x', 'error', null, { source: 'outbox', sendId: 'e1' });
  assert.deepEqual(tagged.state.composerClaim, kept, 'the outbox writer keeps the claim');
  assert.equal(tagged.el.dataset.statusSend, 'e1', 'the write is tagged with its send');

  // A never-created claim (state.composerClaim undefined) is safe on every path.
  assert.equal(runSetComposerStatus(undefined, '', '', null, {}).state.composerClaim, undefined, 'undefined claim survives an empty keep-write');
  assert.deepEqual(runSetComposerStatus(undefined, '', '', null, { releaseClaim: true }).state.composerClaim, { sessionId: '', entryId: '' }, 'undefined claim releases cleanly');
});
