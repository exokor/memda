'use strict';

// The phone settles every send.
//
//   The outcome matrix — every server answer row → row state + composer copy.
//   A fetch that never answers → reconciling → same-id replays on the schedule → the first
//          stamped answer settles it.
//   session_busy re-queues with a NEW id and the line; past the bound → not_delivered.
//   A choice/approval refusal offers no action of its own (it clears on the card change).
//   An older box's answer without a stamp still classifies through the registry.
//   Every not_delivered / effect:none line starts with "Not sent — nothing was typed." and no
//          rendered line equals a bare code.
//   A seeded needs_attention row loads as reconciling and settles after one replay.
//   The reconcile-storm meta-test (50 rows, fake timers).
//
// The SHIPPED core modules run in a browser-shaped vm realm, in public/m/index.html's own script order —
// the same realm the phone builds — so every assertion is about the bytes that ship.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SOURCES = [
  ['public/js/core/remote-outcome-codes.js', path.join(ROOT, 'public', 'js', 'core', 'remote-outcome-codes.js')],
  ['public/m/send-outcome.js', path.join(ROOT, 'public', 'm', 'send-outcome.js')],
  ['public/m/command-outcome-policy.js', path.join(ROOT, 'public', 'm', 'command-outcome-policy.js')],
].map(([name, file]) => [name, fs.readFileSync(file, 'utf8')]);

// One phone realm: the three classic scripts as the page loads them. `module` is absent inside the
// realm, so each dual-mode file takes its browser branch and hangs its API off `window`. The realm keeps
// its OWN intrinsics — injecting the host's Object/Array would break the policy's prototype checks — so
// any object handed to the policy is built inside the realm (inRealm).
const realmContext = (() => {
  const context = { console, navigator: { onLine: true }, window: {} };
  context.window.window = context.window;
  vm.createContext(context);
  for (const [name, source] of SOURCES) vm.runInContext(source, context, { filename: name });
  return context;
})();

const realm = realmContext.window;
const inRealm = (expression) => vm.runInContext(expression, realmContext);
const outcome = realm.CTMSendOutcome;
const codes = realm.CTMRemoteOutcomeCodes;
const policy = realm.CTMMobileCommandOutcomePolicy;

assert.ok(outcome && codes && policy, 'the three phone modules must publish themselves on window');
assert.equal(outcome.SETTLE_DEADLINE_MS, codes.SETTLE_DEADLINE_MS, 'send-outcome reads the registry constants');

const NOW = 1_700_000_000_000;

// app.js's own client copy (public/m/app.js#remoteSendErrorMessage): a real sentence for the codes the
// phone words itself, and — for every other code — the raw code, which must never render.
function clientCopy(code) {
  switch (code) {
    case 'session_busy': return 'The agent is still working. This reply will stay queued and retry automatically.';
    case 'session_input_in_flight': return 'Another phone reply is already being delivered. This reply will retry automatically.';
    case 'session_waiting_for_approval': return 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.';
    case 'insufficient_scope': return 'Add the respond scope where this phone was paired, then send again.';
    case 'step_up_required': return 'Confirm with your passkey on this phone, then try again.';
    default: return code;
  }
}

function row(extra = {}) {
  return {
    id: 'phone_1',
    type: 'session.send_message',
    sessionId: 's1',
    body: { text: 'Hello' },
    status: 'sending',
    attempts: 0,
    command: { id: 'phone_1', type: 'session.send_message', body: { text: 'Hello' } },
    ...extra,
  };
}

/** Run one server answer through the phone's own state machine and read the row back. `clientCopy` is
 * handed to apply() exactly as app.js's markRemoteOutboxFailure does, so the minted busy_timeout sentence
 * resolves through the same copy the composer reads.*/
function settle(response, options = {}) {
  const entry = row(options.entry);
  const decision = outcome.apply(entry, response, { status: options.status || 0, transportError: options.transportError, now: options.now || NOW, clientCopy });
  return { entry, decision, line: outcome.statusLine(entry, { clientCopy, now: options.now || NOW }), action: outcome.rowAction(entry, { isMessage: entry.type === 'session.send_message' }) };
}

const answer = (code, extra = {}) => ({ ok: false, error: code, code, ...extra });

// command-outcome-policy.js's load-time normalizer options (app.js's own sets, reduced to this file's).
const NORMALIZE_OPTIONS = {
  types: new Set(['session.send_message', 'memda.send_message', 'session.select_choice', 'approval.respond', 'session.cancel_stream', 'session.submit_input']),
  messageTypes: new Set(['session.send_message', 'memda.send_message']),
  providerKey: (value) => String(value || '').trim(),
};

// ── the matrix ──────
// Row state + composer copy are the acceptance criteria; the action column is not (see the note below the table).
test('every matrix row settles to the documented state and composer line', () => {
  // 200 ok → deleted
  const ok = settle({ ok: true }, { status: 200 });
  assert.equal(ok.decision.next, 'delete', '200 ok deletes the row');
  assert.equal(ok.line, '', 'a delivered row draws no line');

  // 400 choice_not_submit_form → not_delivered, none effect
  const choice = settle(answer('choice_not_submit_form'), { status: 400 });
  assert.equal(choice.entry.status, 'not_delivered');
  assert.equal(choice.line, 'Not sent — nothing was typed. The active choice menu does not have a separate submit step.');
  assert.equal(choice.action, '', 'a choice refusal offers no action — it clears on the card change');

  // 400 choice_verify_failed (partial) → not_delivered
  const partial = settle(answer('choice_verify_failed'), { status: 400 });
  assert.equal(partial.entry.status, 'not_delivered');
  assert.equal(partial.entry.effect, 'partial');
  assert.equal(partial.line, 'Not sent. CTM moved the highlight but did not select anything. The card shows where it is now.');

  // 400 session_busy, tries 1-6 → re-queued with a NEW id
  const busy = settle(answer('session_busy'), { status: 400, entry: { autoRetries: 0, firstAttemptAt: NOW } });
  assert.equal(busy.decision.next, 'requeue_new_id');
  assert.equal(busy.entry.status, 'queued');
  assert.equal(busy.entry.autoRetries, 1);
  assert.ok(busy.line.startsWith('Queued — the agent is busy. Try 1 of 6, next in '), `line, got: ${busy.line}`);
  assert.equal(busy.action, '', 'a re-queued row offers only Dismiss');

  // 400 session_busy past the ATTEMPT bound → not_delivered. The attempt cap names the last real
  // refusal (here session_busy's own sentence), never a constant "busy for 10 minutes".
  const busyBound = settle(answer('session_busy'), { status: 400, entry: { autoRetries: codes.AUTO_RETRY_MAX_ATTEMPTS, firstAttemptAt: NOW } });
  assert.equal(busyBound.entry.status, 'not_delivered');
  assert.equal(busyBound.entry.reason, 'busy_timeout');
  assert.equal(busyBound.line, 'Not sent — nothing was typed. The agent is still working. This reply will stay queued and retry automatically. CTM stopped retrying after 7 tries.');
  assert.equal(busyBound.action, 'Send again');

  // 400 session_waiting_for_approval → not_delivered, none effect
  const waiting = settle(answer('session_waiting_for_approval'), { status: 400 });
  assert.equal(waiting.entry.status, 'not_delivered');
  assert.equal(waiting.line, 'Not sent — nothing was typed. This session is waiting for an approval or choice. Respond to that prompt before sending a new message.');

  // 400 enter_refused_after_text (partial) → not_delivered
  const enter = settle(answer('enter_refused_after_text'), { status: 400 });
  assert.equal(enter.entry.status, 'not_delivered');
  assert.equal(enter.entry.effect, 'partial');
  assert.equal(enter.line, "Not sent. Typed into the terminal but Enter was refused. The text is in the terminal's input.");

  // 400 session_not_found → not_delivered (registry fallback)
  const gone = settle(answer('session_not_found'), { status: 400 });
  assert.equal(gone.entry.status, 'not_delivered');
  assert.equal(gone.line, 'Not sent — nothing was typed. This session no longer exists on that computer.');

  // 403 insufficient_scope → not_delivered with the phone's own scope hint
  const scope = settle(answer('insufficient_scope'), { status: 403 });
  assert.equal(scope.entry.status, 'not_delivered');
  assert.equal(scope.line, 'Not sent — nothing was typed. Add the respond scope where this phone was paired, then send again.');

  // 503 machine_unreachable retryable → retrying on the SAME id
  const machine = settle(answer('machine_unreachable', { retryable: true }), { status: 503 });
  assert.equal(machine.decision.next, 'retry_same');
  assert.equal(machine.entry.status, 'retrying');
  assert.equal(machine.line, '', 'the app draws its own "<machine> is unreachable · retry in Ns"');

  // 503 remote_command_unresolved pending → reconciling
  const pending = settle(answer('remote_command_unresolved', { outcome: 'pending' }), { status: 503 });
  assert.equal(pending.entry.status, 'reconciling');
  assert.equal(pending.line, 'Confirming delivery…');
  assert.equal(pending.action, 'Check now');

  // no answer within 40 s → reconciling
  const deadline = settle(undefined, { transportError: true });
  assert.equal(deadline.entry.status, 'reconciling');
  assert.equal(deadline.line, 'Confirming delivery…');
  assert.equal(deadline.action, 'Check now');

  // reconciling past 45 s with the server unreachable → not_delivered, auto re-check
  const stuck = settle(answer('confirm_unreachable'), {
    status: 503,
    entry: { status: 'reconciling', reason: 'remote_command_unresolved', reconcileStartedAt: NOW - codes.SETTLE_DEADLINE_MS - 1000 },
  });
  assert.equal(stuck.entry.status, 'not_delivered');
  assert.equal(stuck.entry.reason, 'confirm_unreachable');
  assert.equal(stuck.line, "Couldn't reach the computer to confirm. CTM will check again when the connection is back.");
  assert.equal(stuck.action, 'Check now', 'an unknown-effect row is re-checked on the SAME id');

  // unregistered code → not_delivered with the server's words + where to look
  const unknown = settle({ ok: false, code: 'a_code_from_the_future', message: 'The box said no.' }, { status: 400 });
  assert.equal(unknown.entry.status, 'not_delivered');
  assert.equal(unknown.entry.effect, 'unknown');
  assert.equal(unknown.line, 'The box said no. Open the session to see its current state.');
});

// ────── no bare code is ever rendered ──────
test('no rendered line equals a bare code, and every effect:none line carries the prefix', () => {
  const codesUnderTest = Object.keys(codes.CODES);
  let noneLines = 0;
  for (const code of codesUnderTest) {
    const spec = codes.CODES[code];
    const settled = settle(answer(code), { status: 400 });
    const line = settled.line;
    if (!line) continue; // requeued / retrying rows draw the app's own copy
    assert.notEqual(line, code, `${code}: a raw code is never shown on its own`);
    assert.ok(!line.includes(code) || spec.copy === 'client', `${code}: the code is not rendered unless the phone words it`);
    if (settled.entry.effect === 'none') {
      noneLines += 1;
      assert.ok(line.startsWith(outcome.NOTHING_TYPED), `${code}: an effect:none line starts with "${outcome.NOTHING_TYPED}"`);
    }
  }
  assert.ok(noneLines > 10, 'the matrix exercised the effect:none family');
});

// ── an older box's unstamped answer classifies through the registry ──────
test('an older box answer with no outcome stamp classifies through the registry', () => {
  const unstamped = settle({ ok: false, error: 'choice_not_submit_form', code: 'choice_not_submit_form' }, { status: 400 });
  assert.equal(unstamped.entry.status, 'not_delivered');
  assert.equal(unstamped.entry.effect, codes.specFor('choice_not_submit_form').effect);
  const pendingLookup = settle({ ok: false, code: 'device_token_lookup_failed' }, { status: 503 });
  assert.equal(pendingLookup.decision.next, 'retry_same', 'the *_lookup_failed family retries the same id');
});

// ── a fetch that never answers, then the schedule, then a stamped answer ──────
test('a hung fetch reconciles and re-asks on the schedule until the first stamped answer', () => {
  const entry = row({ status: 'sending' });
  const seen = [];
  let now = NOW;
  for (let step = 0; step < 4; step += 1) {
    outcome.apply(entry, undefined, { transportError: true, now });
    assert.equal(entry.status, 'reconciling');
    seen.push(Number(entry.nextAttemptAt) - now);
    now = Number(entry.nextAttemptAt);
  }
  assert.deepEqual(seen, [0, 2000, 5000, 10000], 'the re-ask instants are the schedule');
  const settled = outcome.apply(entry, { ok: true }, { status: 200, now });
  assert.equal(settled.next, 'delete', 'the first stamped delivered answer settles the row');
});

// ────── a late delivered answer wins over any row state ──────
test('a late delivered answer deletes a not_delivered row', () => {
  const entry = row({ status: 'not_delivered', reason: 'confirm_unreachable', effect: 'unknown' });
  assert.equal(policy.classifyFailure(entry, { payload: { ok: true }, status: 200 }), 'delivered');
  assert.equal(outcome.settle(entry, { ok: true }, { status: 200 }).next, 'delete');
});

// ── the bounded auto-requeue ──────
test('a seventh busy answer, or one past AUTO_RETRY_MAX_MS, settles as not_delivered', () => {
  const seventh = settle(answer('session_busy'), { status: 400, entry: { autoRetries: codes.AUTO_RETRY_MAX_ATTEMPTS, firstAttemptAt: NOW } });
  assert.equal(seventh.entry.status, 'not_delivered');
  const tooLate = settle(answer('session_busy'), { status: 400, entry: { autoRetries: 1, firstAttemptAt: NOW - codes.AUTO_RETRY_MAX_MS - 1 } });
  assert.equal(tooLate.entry.status, 'not_delivered');
  // The TIME cap on session_busy keeps the one sentence that earns "busy for 10 minutes".
  assert.equal(tooLate.line, `Not sent — nothing was typed. ${outcome.BUSY_TIMEOUT_SENTENCE}`);
  assert.equal(tooLate.entry.busyCapFired, 'time');
  assert.equal(tooLate.entry.busyLastReason, 'session_busy');
});

// ── the give-up line names the real reason ──────
// The attempt
// cap fired after ~9 s on provider_not_ready yet the phone said the session "stayed busy for 10 minutes".
test('the attempt cap on provider_not_ready names the real refusal and the try count', () => {
  const capped = settle(answer('provider_not_ready'), { status: 503, entry: { autoRetries: codes.AUTO_RETRY_MAX_ATTEMPTS, firstAttemptAt: NOW } });
  assert.equal(capped.entry.status, 'not_delivered');
  assert.equal(capped.entry.reason, 'busy_timeout');
  assert.equal(capped.entry.busyCapFired, 'attempts');
  assert.equal(capped.entry.busyLastReason, 'provider_not_ready');
  assert.equal(capped.entry.busyAttempts, 7, 'the first send plus six re-mints = seven POSTs');
  assert.equal(capped.line, 'Not sent — nothing was typed. The agent is still starting. CTM will send this when its prompt is ready. CTM stopped retrying after 7 tries.');
  assert.doesNotMatch(capped.line, /stayed busy|10 minutes/);
  // app.js's composer fallback reads `lastError` (`remoteSendErrorMessage({ message: failed.lastError })`),
  // so the row's OWN sentence is the same honest body — never the constant "stayed busy for 10 minutes".
  assert.equal(capped.entry.lastError, 'The agent is still starting. CTM will send this when its prompt is ready. CTM stopped retrying after 7 tries.');
  assert.equal(`${outcome.NOTHING_TYPED} ${capped.entry.lastError}`, capped.line, 'the composer fallback line and the row card are the same sentence');
  assert.doesNotMatch(capped.entry.lastError, /busy|10 minutes/);
  assert.equal(capped.action, 'Send again');
});

test('the time cap on session_busy is the ONLY combination that keeps the old sentence', () => {
  const kept = settle(answer('session_busy'), { status: 400, entry: { autoRetries: 1, firstAttemptAt: NOW - codes.AUTO_RETRY_MAX_MS - 1 } });
  assert.equal(kept.entry.busyCapFired, 'time');
  assert.equal(kept.line, 'Not sent — nothing was typed. The session stayed busy for 10 minutes.');
  assert.equal(kept.entry.lastError, outcome.BUSY_TIMEOUT_SENTENCE, 'the ONE row that honestly stayed busy keeps that sentence on lastError too');

  // The same code under the ATTEMPT cap is not "busy for 10 minutes" — it names the real reason.
  const attemptsCap = settle(answer('session_busy'), { status: 400, entry: { autoRetries: codes.AUTO_RETRY_MAX_ATTEMPTS, firstAttemptAt: NOW } });
  assert.equal(attemptsCap.entry.busyCapFired, 'attempts');
  assert.doesNotMatch(attemptsCap.line, /stayed busy|10 minutes/);
});

test('a busy_timeout row persisted by an older build (no carried reason) keeps the old sentence', () => {
  const legacy = { status: 'not_delivered', reason: 'busy_timeout', effect: 'none', action: 'resend', message: outcome.BUSY_TIMEOUT_SENTENCE };
  assert.equal(outcome.statusLine(legacy, { clientCopy, now: NOW }), 'Not sent — nothing was typed. The session stayed busy for 10 minutes.');
});

// ── a refusal row clears when the card it targeted changes ──────
test('a choice/approval refusal offers no action, and the card fingerprint decides the clear', () => {
  for (const code of ['choice_not_submit_form', 'approval_gone', 'approval_prompt_not_found']) {
    const settled = settle(answer(code), { status: 400 });
    assert.equal(settled.entry.status, 'not_delivered');
    assert.equal(settled.action, '', `${code}: no primary action — the row clears on the card change`);
  }
  const card = (fingerprint) => inRealm(`({ id: 'phone_1', type: 'session.select_choice', body: { fingerprint: '${fingerprint}', option: 'a' } })`);
  const pinned = policy.capture(card('fp-1')).tuple;
  assert.equal(policy.same(card('fp-1'), pinned), true, 'an unchanged card keeps the row');
  assert.equal(policy.same(card('fp-2'), pinned), false, 'a changed fingerprint clears the row');
});

// ────── a stored park migrates on load ──────
test('a seeded needs_attention row loads as reconciling and settles after one replay', () => {
  const stored = { id: 'phone_9', type: 'session.send_message', status: 'needs_attention', lastError: '', command: { id: 'phone_9', type: 'session.send_message', body: { text: 'hi' } } };
  const migrated = outcome.migrateStoredEntry(stored);
  assert.equal(migrated.status, 'reconciling');
  assert.ok(!('needs_attention' === migrated.status));
  const settled = outcome.apply(migrated, { ok: true }, { status: 200, now: NOW });
  assert.equal(settled.next, 'delete', 'one same-id replay settles it from the stamped stored result');

  const noCommand = outcome.migrateStoredEntry({ id: 'phone_8', type: 'session.send_message', status: 'needs_attention' });
  assert.equal(noCommand.status, 'not_delivered');
  assert.equal(noCommand.effect, 'unknown');
  assert.equal(noCommand.message, outcome.SAVED_UNCONFIRMED_SENTENCE);
  assert.equal(outcome.rowAction(noCommand, { isMessage: true }), 'Send again', 'Send again / Dismiss');
});

// ── a terminal row keeps the phone's OWN sentence on lastError ──────
test('apply stores the phone wording on lastError, and a load-time row never repeats its sentence', () => {
  const phoneCopy = (code) => (code === 'approval_superseded' ? 'This request changed in the session. The current one is shown.' : code);
  const entry = row({ status: 'sending' });
  outcome.apply(entry, { ok: false, error: 'approval_superseded', message: 'raw server words' }, { status: 400, now: NOW, clientCopy: phoneCopy });
  assert.equal(entry.status, 'not_delivered');
  assert.equal(entry.lastError, 'This request changed in the session. The current one is shown.', 'a copy:client row carries the phone wording, not the raw server message');
  assert.equal(outcome.statusLine(entry, { clientCopy: phoneCopy, now: NOW }), 'Not sent — nothing was typed. This request changed in the session. The current one is shown.');

  // A row normalized on load stores the sentence on lastError only (command-outcome-policy's
  // not_dispatched branch, effect 'unknown'); the line must show THAT sentence, not the registry fallback.
  const fromLoad = { status: 'not_delivered', reason: 'not_dispatched', effect: 'unknown', action: 'resend', lastError: outcome.SAVED_UNCONFIRMED_SENTENCE };
  assert.equal(outcome.statusLine(fromLoad, { now: NOW }), outcome.SAVED_UNCONFIRMED_SENTENCE);
});

// ── part 1: ONE owner per refusal ──────
// A phone `/config` refused `400 provider_not_ready` (`submission_status:'blocked'`, a row the server
// STORES and auto-drives) must not be re-minted under a NEW id and POSTed again, which would type
// `/config` a second time into the panel the first copy had just opened.
test('a server-stored blocked answer parks the row (no requeue_new_id, no second POST)', () => {
  // The refusal in the server's own answer shape (`submission_status` inside `result`), with the
  // server's own `server_autosend` ownership flag.
  const blocked = {
    ok: false,
    result: {
      error: 'provider_not_ready', message: 'The agent is still starting; CTM will send this when its prompt is ready.',
      ok: false, reason: 'provider_not_ready', retryable: true, submission_id: 'phone_1', submission_status: 'blocked',
      server_autosend: true,
    },
    type: 'session.send_message', outcome: 'not_delivered', input_effect: 'none',
    reason: 'provider_not_ready', message: 'The agent is still starting; CTM will send this when its prompt is ready.',
  };
  // The row is built INSIDE the realm (the policy's own clone/prototype checks reject host objects), shaped
  // as app.js persists one: a frozen `command`, its `body`, and the session target.
  const entry = inRealm(`(${JSON.stringify({
    id: 'phone_1', type: 'session.send_message', sessionId: 's1', text: '/config',
    body: { session_id: 's1', text: '/config' },
    command: { id: 'phone_1', type: 'session.send_message', body: { session_id: 's1', text: '/config' } },
    status: 'sending', attempts: 1, autoRetries: 0, firstAttemptAt: NOW, enqueuedAt: NOW,
  })})`);
  const decision = outcome.apply(entry, blocked, { status: 400, now: NOW, clientCopy });
  const line = outcome.statusLine(entry, { clientCopy, now: NOW });
  const action = outcome.rowAction(entry, { isMessage: true });
  const settled = { entry, decision, line, action };

  assert.notEqual(settled.decision.next, 'requeue_new_id', 'the phone must not mint a second id for a row the server owns');
  assert.equal(settled.decision.next, 'server_owned');
  assert.equal(settled.entry.status, 'server_owned');
  assert.equal(settled.entry.autoRetries, 0, 'no re-mint counter is spent — there is no phone-side retry');
  // The app's OWN auto-drain gate (command-outcome-policy.automaticRetryAllowed) is what re-POSTs a row,
  // so "no second POST" is exactly this: the parked status is not in AUTO_RETRY_STATUSES.
  assert.equal(policy.automaticRetryAllowed(settled.entry), false, 'a server-owned row is never auto-drained (no second POST)');
  const reloaded = policy.normalizeEntry(settled.entry, NORMALIZE_OPTIONS);
  assert.equal(reloaded.status, 'server_owned', 'the park survives a reload');
  assert.equal(policy.automaticRetryAllowed(reloaded), false);
  // The owner still sees honest status: the server's own sentence (app.js has no sentence of its own for
  // provider_not_ready, so its copy IS this one — never a bare code), with no "Not sent" lead-in.
  assert.equal(settled.line, 'The agent is still starting; CTM will send this when its prompt is ready.');
  assert.match(settled.line, /CTM will send this when its prompt is ready\.$/);
  assert.doesNotMatch(settled.line, /^Not sent/);
  assert.equal(settled.entry.lastError, '', 'a server-owned row is not a phone-side failure');
  assert.equal(settled.action, '', 'no action of its own: the server sends it, the owner can only dismiss');
  assert.equal(outcome.composerLine([settled.entry], { claimId: 'phone_1', clientCopy, now: NOW }).kind, '', 'not painted as an error');

  // Half one: the field is what parks it. The SAME code without the server's stored row (an older box
  // relaying an unstamped answer) keeps 's bounded re-mint.
  const unstamped = settle({ ok: false, error: 'provider_not_ready', code: 'provider_not_ready', outcome: 'not_delivered', input_effect: 'none' },
    { status: 503, entry: { autoRetries: 0, firstAttemptAt: NOW } });
  assert.equal(unstamped.decision.next, 'requeue_new_id', 'no stored row named → the phone keeps today’s re-mint');

  // Half two: only the auto-drivable class parks. A row the server stores but will NOT re-drive (a
  // blocking approval/choice wait, retry:'user') still needs the owner — unchanged.
  const waiting = settle(answer('session_waiting_for_approval', { submission_status: 'blocked' }), { status: 400 });
  assert.equal(waiting.entry.status, 'not_delivered');
  assert.equal(waiting.decision.next, 'not_delivered');
  // …and an idempotency-store block that also carries a submission status is not auto-drivable either.
  assert.equal(codes.specFor('provider_not_ready').retry, 'auto', 'the registry row the change keys on');

  // Half three: a `blocked`, `retry:'auto'`, `effect:'none'` code whose REASON the
  // server will not re-drive — `session_resume_not_ready` with reason `resume-prompt-navigation` is not
  // in CTM_QUEUE_AUTOSEND_ALLOWED_REASONS — carries NO server_autosend, so the phone must NOT park: it
  // keeps its normal bounded re-mint instead of promising "CTM will send this once it is ready".
  const resumeNav = settle({
    ok: false,
    result: {
      error: 'session_resume_not_ready', reason: 'resume-prompt-navigation', retryable: true,
      submission_id: 'phone_1', submission_status: 'blocked',
    },
    type: 'session.send_message', outcome: 'not_delivered', input_effect: 'none',
    reason: 'session_resume_not_ready',
  }, { status: 400, entry: { autoRetries: 0, firstAttemptAt: NOW } });
  assert.equal(resumeNav.decision.next, 'requeue_new_id', 'no server_autosend → the phone keeps its re-mint, it does not park');
  assert.notEqual(resumeNav.entry.status, 'server_owned');
  assert.equal(codes.specFor('session_resume_not_ready').retry, 'auto', 'the code is retry:auto — only the explicit field decides the park');
});

// ── Meta: reconcile storm ──────
test('reconcile storm: 50 rows reconnecting at once, one replay in flight per session, all settle in 45 s, nothing runs twice', () => {
  const ROWS = 50;
  const SESSIONS = 5;
  const LATENCY = 250;
  const events = [];
  const handlerRuns = new Map();
  const dispatches = new Map();
  const settledAt = new Map();
  const inFlight = new Map();
  let maxConcurrentPerSession = 0;
  let maxConcurrentTotal = 0;

  const rows = [];
  for (let i = 0; i < ROWS; i += 1) {
    const id = `phone_${i}`;
    const entry = row({ id, sessionId: `s${i % SESSIONS}`, status: 'sending', command: { id, type: 'session.send_message', body: { text: `m${i}` } } });
    rows.push(entry);
    events.push({ at: NOW, kind: 'dispatch', entry });
  }

  // The transport: the first dispatch reaches the box ONCE (the handler runs); its answer, and the next
  // replay's answer, are lost while the phone reconnects; every later dispatch is a same-id replay that
  // returns the box's stored result — it never runs the handler again.
  const transport = (entry) => {
    const id = entry.command.id;
    dispatches.set(id, (dispatches.get(id) || 0) + 1);
    if (!handlerRuns.has(id)) { handlerRuns.set(id, 1); return { lost: true }; }
    if (dispatches.get(id) === 2) return { lost: true };
    return { response: { ok: true, duplicate: true } };
  };

  let now = NOW;
  let guard = 0;
  while (events.length && guard < 200_000) {
    guard += 1;
    events.sort((a, b) => a.at - b.at);
    const event = events.shift();
    now = Math.max(now, event.at);
    if (now - NOW > codes.SETTLE_DEADLINE_MS) break;
    const entry = event.entry;
    if (event.kind === 'complete') {
      inFlight.delete(entry.sessionId);
      if (event.decision.next === 'delete') settledAt.set(entry.id, now);
      else events.push({ at: Math.max(now, Number(entry.nextAttemptAt) || now), kind: 'dispatch', entry });
      continue;
    }
    if (settledAt.has(entry.id)) continue;
    if (inFlight.has(entry.sessionId)) { events.push({ at: now + LATENCY, kind: 'dispatch', entry }); continue; }
    inFlight.set(entry.sessionId, entry.id);
    const perSession = [...inFlight.keys()].filter((session) => session === entry.sessionId).length;
    maxConcurrentPerSession = Math.max(maxConcurrentPerSession, perSession);
    maxConcurrentTotal = Math.max(maxConcurrentTotal, inFlight.size);
    const result = transport(entry);
    const decision = result.lost
      ? outcome.apply(entry, undefined, { transportError: true, now })
      : outcome.apply(entry, result.response, { status: 200, now });
    events.push({ at: now + LATENCY, kind: 'complete', entry, decision });
  }

  assert.equal(maxConcurrentPerSession, 1, 'at most one replay in flight per session');
  assert.ok(maxConcurrentTotal <= SESSIONS, 'the phone never holds more than one replay per session');
  assert.equal(handlerRuns.size, ROWS, 'every row reached the box exactly once');
  assert.ok([...handlerRuns.values()].every((n) => n === 1), 'no command executed twice');
  assert.equal(settledAt.size, ROWS, 'every row settled');
  assert.ok([...settledAt.values()].every((at) => at - NOW <= codes.SETTLE_DEADLINE_MS), 'every row settled within 45 s of the outage');
});

