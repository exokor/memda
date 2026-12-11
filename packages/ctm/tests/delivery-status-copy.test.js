'use strict';
// @test-inputs: ../public/m/delivery-status-copy.js ../public/m/app.js ../public/m/index.html ../public/m/sw.js ../public/m/prompt-card.js ../public/m/wake-status.js
//
// Two halves:
//   1. the copy table itself — the exact option-A sentences for a remote-box, a hub-local and a no-name
//      target, no "Mac" anywhere, and the stage separation rules (stage B never claims acceptance,
//      the in-flight wording never claims delivery);
//   2. a source scan of public/m/app.js: the six send/queue/delivery status builders hold no "Mac"
//      literal. It FAILS on the base tree (the old strings) and passes after.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const copy = require('../public/m/delivery-status-copy');
const APP_PATH = path.join(__dirname, '..', 'public', 'm', 'app.js');

const REMOTE = { box: 'gpu-box-1', hub: 'hub-laptop', local: false };
const LOCAL = { box: 'hub-laptop', hub: 'hub-laptop', local: true };
const NO_NAME = { box: '', hub: '', local: true };

// A valid variant per variant-taking stage, so "every stage returns a sentence" is a real assertion.
const VARIANTS = Object.freeze({
  action_done: ['nav_prev', 'nav_next', 'approved', 'denied', 'esc'],
  approval_outcome: ['superseded', 'conflict', 'invalid', 'unverified', 'terminal_only'],
  waiting_machine: ['plain', 'sent', 'still', 'already_submitted'],
});

function variantsFor(stage) {
  return VARIANTS[stage] || [''];
}

function linesFor(stage, target) {
  return variantsFor(stage).map((variant) => copy.line(stage, target, { variant }));
}

test('the module is a classic script and a node export', () => {
  assert.equal(typeof copy.line, 'function');
  assert.ok(Array.isArray(copy.STAGES) && copy.STAGES.length > 0);
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'delivery-status-copy.js'), 'utf8');
  assert.match(source, /root\.CTMDeliveryStatusCopy = api/, 'attaches window.CTMDeliveryStatusCopy');
  assert.match(source, /module\.exports = api/, 'and exports for node');
  assert.doesNotMatch(source, /\bMac\b/, 'the copy table never names a Mac');
});

test('remote-box target — the exact option-A sentences', () => {
  assert.equal(copy.line('sending', REMOTE), 'Sending to gpu-box-1 through hub-laptop…');
  assert.equal(copy.line('sending_short', REMOTE), 'Sending to gpu-box-1');
  assert.equal(copy.line('retrying', REMOTE), 'Retrying delivery to gpu-box-1.');
  assert.equal(copy.line('delivered_pending', REMOTE), 'Delivered to gpu-box-1 · waiting for the agent to accept it…');
  assert.equal(copy.line('delivered_unconfirmed', REMOTE), 'Delivered to gpu-box-1, but CTM could not confirm the agent accepted it.');
  assert.equal(copy.line('sent', REMOTE), 'Sent to gpu-box-1.');
  assert.equal(copy.line('waiting_machine', REMOTE, { variant: 'sent' }), 'Sent. Waiting for gpu-box-1…');
  assert.equal(copy.line('input_required', REMOTE), 'Input required on gpu-box-1');
  assert.equal(copy.line('respond_on', REMOTE), 'Tap an option to respond on gpu-box-1.');
  assert.equal(copy.line('action_done', REMOTE, { variant: 'esc' }), 'Esc sent to gpu-box-1.');
  assert.equal(copy.line('approval_outcome', REMOTE, { variant: 'unverified' }), "gpu-box-1 couldn't confirm the answer landed. Check the session.");
});

test('hub-local target names the hub', () => {
  assert.equal(copy.line('sending', LOCAL), 'Sending to hub-laptop…', 'no "through" for a local session');
  assert.equal(copy.line('sending_short', LOCAL), 'Sending to hub-laptop');
  assert.equal(copy.line('retrying', LOCAL), 'Retrying delivery to hub-laptop.');
  assert.equal(copy.line('delivered_pending', LOCAL), 'Delivered to hub-laptop · waiting for the agent to accept it…');
  assert.equal(copy.line('delivered_unconfirmed', LOCAL), 'Delivered to hub-laptop, but CTM could not confirm the agent accepted it.');
  assert.equal(copy.line('sent', LOCAL), 'Sent to hub-laptop.');
  assert.equal(copy.line('waiting_machine', LOCAL, { variant: 'still' }), 'Still waiting for hub-laptop');
  assert.equal(copy.line('respond_on', LOCAL), 'Tap an option to respond on hub-laptop.');
  assert.equal(copy.line('action_done', LOCAL, { variant: 'approved' }), 'Approved on hub-laptop.');
  assert.equal(copy.line('approval_outcome', LOCAL, { variant: 'invalid' }), "This request can't be answered from the phone. Open it on hub-laptop.");
});

test('no-name target — the plain form, never a guessed machine', () => {
  assert.equal(copy.line('sending', NO_NAME), 'Sending…');
  assert.equal(copy.line('sending_short', NO_NAME), 'Sending');
  assert.equal(copy.line('retrying', NO_NAME), 'Retrying delivery.');
  assert.equal(copy.line('delivered_pending', NO_NAME), 'Delivered · waiting for the agent to accept it…');
  assert.equal(copy.line('delivered_unconfirmed', NO_NAME), 'Delivered, but CTM could not confirm the agent accepted it.');
  assert.equal(copy.line('sent', NO_NAME), 'Sent.');
  assert.equal(copy.line('waiting_machine', NO_NAME, { variant: 'sent' }), 'Sent. Waiting for the session…');
  assert.equal(copy.line('input_required', NO_NAME), 'Input required');
  assert.equal(copy.line('respond_on', NO_NAME), 'Tap an option to respond.');
  assert.equal(copy.line('action_done', NO_NAME, { variant: 'denied' }), 'Denied.');
  assert.equal(copy.line('approval_outcome', NO_NAME, { variant: 'terminal_only' }), 'This approval must be answered in the session.');
  // No machine word is ever invented for an unknown target.
  assert.doesNotMatch(copy.line('delivered_pending', NO_NAME), /gpu-box-1|hub-laptop|Mac|host/i);
});

// Stage H, option A: the hub answered the phone's POST
// with its own forwarded-unreachable 503 — the hub was reached and the target box has not confirmed.
test('stage H: hub_forwarding names the hub that answered and the box it is forwarding to', () => {
  assert.equal(copy.line('hub_forwarding', REMOTE), 'Reached hub-laptop (hub) · forwarding to gpu-box-1…');
  // No hub name: the sentence still claims only the hop it saw.
  assert.equal(copy.line('hub_forwarding', { box: 'gpu-box-1', hub: '', local: false }), 'Reached the hub · forwarding to gpu-box-1…');
  assert.equal(copy.line('hub_forwarding', { box: 'gpu-box-1', hub: '   ', local: false }), 'Reached the hub · forwarding to gpu-box-1…');
  // No box name: name the hub, claim no target.
  assert.equal(copy.line('hub_forwarding', { box: '', hub: 'hub-laptop', local: false }), 'Reached hub-laptop (hub) · forwarding…');
  assert.equal(copy.line('hub_forwarding', { box: '', hub: '', local: false }), 'Reached the hub · forwarding…');
  // A local session never gets a forwarded 503, so the stage degrades to the in-flight line rather than
  // claiming a hub hop that does not exist (the local page IS the hub).
  assert.equal(copy.line('hub_forwarding', LOCAL), copy.line('sending', LOCAL));
  assert.equal(copy.line('hub_forwarding', NO_NAME), copy.line('sending', NO_NAME));
  assert.equal(copy.line('hub_forwarding', LOCAL), 'Sending to hub-laptop…');
  assert.equal(copy.line('hub_forwarding', NO_NAME), 'Sending…');
  // Only this stage may say "Reached" — the in-flight wording never does.
  assert.doesNotMatch(copy.line('sending', REMOTE), /Reached/);
  assert.doesNotMatch(copy.line('hub_forwarding', REMOTE), /Mac/);
});

test('every stage returns a sentence, and an unknown stage returns \'\' without throwing', () => {
  for (const stage of copy.STAGES) {
    for (const target of [REMOTE, LOCAL, NO_NAME]) {
      for (const variant of variantsFor(stage)) {
        const line = copy.line(stage, target, { variant });
        assert.equal(typeof line, 'string', `${stage}/${variant} returns a string`);
        assert.ok(line.trim().length > 0, `${stage}/${variant} is non-empty`);
      }
    }
  }
  assert.equal(copy.line('', REMOTE), '');
  assert.equal(copy.line('not_a_stage', REMOTE), '');
  assert.equal(copy.line('action_done', REMOTE), '', 'a variant stage with no variant yields nothing');
  assert.equal(copy.line('delivered_pending', undefined), 'Delivered · waiting for the agent to accept it…', 'a missing target is the no-name form');
});

test('no stage × target names a Mac, stage B never claims acceptance, sending never claims delivery', () => {
  for (const stage of copy.STAGES) {
    for (const target of [REMOTE, LOCAL, NO_NAME]) {
      for (const variant of variantsFor(stage)) {
        const line = copy.line(stage, target, { variant });
        assert.doesNotMatch(line, /\bMac\b/, `${stage}/${variant} names no Mac`);
      }
    }
  }
  for (const target of [REMOTE, LOCAL, NO_NAME]) {
    assert.doesNotMatch(copy.line('delivered_pending', target), /\baccepted\b/i, 'stage B claims only that the box has it');
    assert.doesNotMatch(copy.line('sending', target), /Delivered|Reached/i, 'the in-flight line claims no delivery');
  }
  assert.match(copy.line('accepted_row', REMOTE), /agent accepted/, 'stage A is the accepted wording');
});

// ── Source scan: the six status builders hold no machine literal ────────────────────────────
const SCANNED_FUNCTIONS = Object.freeze([
  'remoteSubmissionStatusMessage',
  'localOutboxStatusMessage',
  'activeAcceptedRemoteSubmissionRows',
  'deliverRemoteOutboxEntry',
  'remoteOutboxEntryStatusLine',
  'approvalOutcomeMessage',
]);

function functionBody(source, name) {
  const match = new RegExp(`\\n  (?:async )?function ${name}\\(`).exec(source);
  assert.ok(match, `public/m/app.js defines ${name}`);
  const open = source.indexOf('{', match.index + match[0].length - 1);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(match.index, i + 1);
    }
  }
  throw new Error(`unterminated body for ${name}`);
}

test('no send/queue/delivery status builder in public/m/app.js contains "Mac"', () => {
  const source = fs.readFileSync(APP_PATH, 'utf8');
  for (const name of SCANNED_FUNCTIONS) {
    const body = functionBody(source, name);
    assert.doesNotMatch(body, /Mac/, `${name} names no Mac`);
    assert.match(body, /deliveryCopy\(|deliveryTarget\(|'Agent accepted it\.'/, `${name} draws its sentence from public/m/delivery-status-copy.js`);
  }
});

// (machine-neutral): the terminal-choice stale-menu helper line is a session sentence, not a Mac
// one. A later fix moved it out of the retired per-surface choice-card renderer into
// app.js's own failure path (`markTerminalChoiceActionFailed`), where the same two sentences are drawn.
test('the terminal-choice failure copy names no Mac', () => {
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const match = /\n\s+failedReason: code === 'choice_stale'[\s\S]*?'Could not confirm the selection\. Try again\.',/.exec(source);
  assert.ok(match, 'app.js draws the choice-card failure line');
  assert.doesNotMatch(match[0], /\bMac\b/, 'the choice-card failure line names no Mac');
});

// ── The real resolver (app.js deliveryTarget) ──────────────────────────────────
// deliveryTarget is lifted from the shipped app.js and run against the SHIPPED CTMWakeStatus (which
// exports for node), the real findSession/findSessionIndex over a state.sessions list and the real
// phoneMachineFacts — so the machine it names, and the local flag it sets, are the ones the phone computes.
test('deliveryTarget names the session\'s real machine, the hub only for a hub-local session, and never guesses a cache-restored card', () => {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const context = {
    CTMWakeStatus: require('../public/m/wake-status'),
    state: {
      activeSession: null,
      sessions: [
        { id: 's1', machine: 'inst-1', machineName: 'gpu-box-1' },
        { id: 's2', machine: '', machineName: 'hub-laptop', machineSelf: true },
        { id: 's3', _fromCachedSnapshot: true },
      ],
    },
    phoneSelfOriginRow: () => ({ displayName: 'hub-laptop' }),
  };
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  for (const name of ['findSessionIndex', 'findSession', 'phoneMachineFacts']) context[name] = extract(name);
  // The wake deps the real computerName reads: the card's own facts, this phone's own name, no machine rows.
  context.wakeControlDeps = () => ({ labelInputs: (card) => ({ facts: context.phoneMachineFacts(card), rows: [], selfName: 'hub-laptop', shortBoxLabel: () => '' }) });
  context.deliveryTarget = extract('deliveryTarget');

  assert.deepEqual(context.deliveryTarget('s1'), { box: 'gpu-box-1', hub: 'hub-laptop', local: false }, 'a box session names its own machine');
  assert.deepEqual(context.deliveryTarget('s2'), { box: 'hub-laptop', hub: 'hub-laptop', local: true }, 'a hub-local session names the hub');
  const cached = context.deliveryTarget('s3');
  assert.equal(cached.box, '', 'a cache-restored card whose machine was dropped never names the hub');
  assert.equal(cached.local, false, 'and is never claimed as local');
  assert.equal(cached.hub, 'hub-laptop', 'the hub name is still stated');
  assert.equal(context.deliveryTarget('no-such-session').box, '', 'an unknown session id is the no-name form');
});

test('the phone page loads the copy table before app.js and precaches it', () => {
  const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  assert.ok(index.indexOf('<script src="/m/delivery-status-copy.js') > 0
    && index.indexOf('<script src="/m/delivery-status-copy.js') < index.indexOf('<script src="/m/app.js'), 'loaded before the app');
  const sw = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
  assert.match(sw, /'\/m\/delivery-status-copy\.js\?v=__CTM_MOBILE_ASSET__'/, 'precached for an offline boot');
});

// ── Stage H in the real app.js path ────────────────────────────────────────────────────
// The shipped app.js source is lifted through the shared VM helper — the seam tests/terminal-draft-auth.01.test.js
// uses — and public/m/send-outcome.js + public/m/command-outcome-policy.js are required as SHIPPED modules, so
// the row state and the sentence asserted below are the ones the phone runs. Only the pool-data resolver
// (deliveryTarget) is stated by the harness: it reads the session card, which no test needs to rebuild here.
function outboxFailureHarness(target = REMOTE) {
  const { extractFunctionSource } = require('./helpers/source-slice');
  const source = fs.readFileSync(APP_PATH, 'utf8');
  const { TRANSIENT_AUTH_RETRY_CODES } = require('../public/m/principal-access');
  const context = {
    window: {
      CTMSendOutcome: require('../public/m/send-outcome.js'),
      CTMMobileCommandOutcomePolicy: require('../public/m/command-outcome-policy'),
    },
    navigator: { onLine: true },
    state: { activeSession: null },
    TRANSIENT_AUTH_RETRY_CODES,
    MOBILE_TRANSIENT_AUTH_ACTION_MESSAGE: 'CTM is reconnecting this phone. Keep this page open, then try again after it shows Live.',
    computerLabel: () => 'this computer',
    phonePolicy: { phoneScopeHint: () => '' },
    deliveryCopy: (stage, t, opts) => copy.line(stage, t, opts),
    deliveryTarget: () => ({ ...target }),
    REMOTE_OUTBOX_MESSAGE_TYPES: new Set(['session.send_message', 'memda.send_message']),
    remoteOutboxRetryDelayMs: () => 5000,
    approvalRecoveryCardCurrent: () => false,
    requeueRemoteOutboxWithNewId: () => { context.requeued = (context.requeued || 0) + 1; },
    setControlStatus: () => {}, renderDetailAlert: () => {}, persistRemoteOutbox: () => {}, updateRemoteOutboxStatus: () => {},
  };
  // responseErrorMessage reads the module-level HTTP_STATUS_FALLBACK_RE; lift the shipped literal too.
  context.HTTP_STATUS_FALLBACK_RE = new Function(`return (${source.match(/const HTTP_STATUS_FALLBACK_RE = (\/.+\/[a-z]*);/)[1]});`)();
  const extract = (name) => new Function('scope', `with (scope) { return (${extractFunctionSource(source, name).text}); }`)(context);
  for (const name of ['responseErrorCode', 'normalizedAuthErrorCode', 'responseAuthErrorCode', 'responseErrorMessage',
    'approvalOutcomeMessage', 'remoteErrorRequiresActivation', 'remoteSendErrorMessage',
    'remoteOutboxEntryIsMessage', 'localOutboxStatusMessage', 'markRemoteOutboxFailure']) context[name] = extract(name);
  // app.js:3205's own one-liner (a concise arrow the slicer cannot lift): the row's client copy is the app's
  // refusal sentence for that code.
  context.remoteOutboxClientCopy = (code) => context.remoteSendErrorMessage({ code, payload: { error: code, code }, message: code });
  return context;
}

function messageRow(id) {
  return {
    id, type: 'session.send_message', sessionId: 's1', text: 'hello from the phone',
    status: 'sending', attempts: 1, lastError: '',
    command: { id, type: 'session.send_message', body: { text: 'hello from the phone' } },
  };
}

test('stage H: the hub\'s own forwarded-unreachable 503 shows the hub_forwarding sentence on the row and the composer', () => {
  const app = outboxFailureHarness();
  const entry = messageRow('phone_h1');
  // The production hub answer: lib/phone-owner-route.js _unreachablePayload, parsed by the phone's api().
  app.markRemoteOutboxFailure(entry, {
    status: 503,
    payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'gpu-box-1' },
  });
  assert.equal(entry.status, 'retrying', 'the hub 503 retries the SAME message id');
  assert.equal(entry.lastError, 'Reached hub-laptop (hub) · forwarding to gpu-box-1…');
  // The in-session WAITING row (app.js localOutboxStatusMessage) and the composer line
  // (app.js:6086 remoteSendErrorMessage({ message: lastError })) both draw that row sentence.
  assert.equal(app.localOutboxStatusMessage(entry), 'Reached hub-laptop (hub) · forwarding to gpu-box-1…');
  assert.equal(app.remoteSendErrorMessage({ message: entry.lastError }), 'Reached hub-laptop (hub) · forwarding to gpu-box-1…');
  assert.equal(app.requeued, undefined, 'a retry_same row never mints a new id');

  // machine_restarting is the same stage, with the same sentence.
  const restarting = messageRow('phone_h2');
  app.markRemoteOutboxFailure(restarting, {
    status: 503,
    payload: { ok: false, error: 'machine_restarting', code: 'machine_restarting', retryable: true, machine_name: 'gpu-box-1' },
  });
  assert.equal(restarting.status, 'retrying');
  assert.equal(restarting.lastError, 'Reached hub-laptop (hub) · forwarding to gpu-box-1…');

  // The exact wire shape: a JSON round-trip of the same payload behaves identically.
  const wire = messageRow('phone_h3');
  app.markRemoteOutboxFailure(wire, JSON.parse(JSON.stringify({
    status: 503,
    payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'gpu-box-1' },
  })));
  assert.equal(wire.lastError, 'Reached hub-laptop (hub) · forwarding to gpu-box-1…');

  // A local session never gets a forwarded 503; if one did, the stage degrades to the in-flight line.
  const local = outboxFailureHarness(LOCAL);
  const localRow = messageRow('phone_h4');
  local.markRemoteOutboxFailure(localRow, {
    status: 503,
    payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: '' },
  });
  assert.equal(localRow.lastError, 'Sending to hub-laptop…');
});

test('stage H: a phone that never reached the hub keeps today\'s copy — only the hub\'s own 503 says "Reached"', () => {
  const app = outboxFailureHarness();
  const hubLine = copy.line('hub_forwarding', REMOTE);

  // 1. no HTTP answer at all (transport/relay loss): reconcile, never claim a hop.
  const transport = messageRow('phone_n1');
  app.markRemoteOutboxFailure(transport, Object.assign(new TypeError('Failed to fetch'), { name: 'TypeError' }));
  assert.equal(transport.status, 'reconciling', 'no HTTP answer → reconcile, never a hub claim');
  assert.equal(app.localOutboxStatusMessage(transport), 'Confirming delivery…');
  assert.doesNotMatch(app.localOutboxStatusMessage(transport), /Reached/);

  // 2. a relay/intermediary refusal is not the hub's own unreachable payload.
  const relay = messageRow('phone_n2');
  app.markRemoteOutboxFailure(relay, { status: 503, payload: { ok: false, error: 'service_unavailable' } });
  assert.notEqual(relay.lastError, hubLine);
  assert.doesNotMatch(String(relay.lastError || ''), /Reached/);

  // 3. a RELAYED box answer (forwarded:true) is the box speaking — the hub already reached it.
  const relayed = messageRow('phone_n3');
  app.markRemoteOutboxFailure(relayed, {
    status: 503,
    payload: { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'gpu-box-1', forwarded: true },
  });
  assert.notEqual(relayed.lastError, hubLine);
  assert.doesNotMatch(String(relayed.lastError || ''), /Reached/);

  // 4. the hub's 503 without its retryable flag is not the forwarded-unreachable stage either.
  const flagged = messageRow('phone_n4');
  app.markRemoteOutboxFailure(flagged, { status: 503, payload: { ok: false, error: 'machine_unreachable', machine_name: 'gpu-box-1' } });
  assert.notEqual(flagged.lastError, hubLine);

  // 5. the phone's OWN 503 ("no CTM server identity yet") is not a hub answer.
  const own = messageRow('phone_n5');
  app.markRemoteOutboxFailure(own, { status: 503, code: 'remote_target_unavailable', payload: { error: 'remote_target_unavailable' } });
  assert.notEqual(own.lastError, hubLine);
});

test('stage H: the shipped predicate wants status 503 + retryable + a machine code, and never a relayed box answer', () => {
  const outcome = require('../public/m/send-outcome.js');
  const hub = { ok: false, error: 'machine_unreachable', code: 'machine_unreachable', retryable: true, machine_name: 'gpu-box-1' };
  assert.equal(outcome.isForwardedUnreachable(hub, 503), true);
  assert.equal(outcome.isForwardedUnreachable({ ...hub, code: 'machine_restarting', error: 'machine_restarting' }, 503), true);
  assert.equal(outcome.isForwardedUnreachable(hub, 502), false, 'not the hub 503');
  assert.equal(outcome.isForwardedUnreachable(hub, 0), false);
  assert.equal(outcome.isForwardedUnreachable({ ...hub, retryable: false }, 503), false);
  assert.equal(outcome.isForwardedUnreachable({ ...hub, forwarded: true }, 503), false, 'a relayed box answer is the box speaking');
  assert.equal(outcome.isForwardedUnreachable({ ok: false, error: 'session_not_found' }, 503), false);
  assert.equal(outcome.isForwardedUnreachable(undefined, 503), false);
  assert.equal(outcome.isForwardedUnreachable('machine_unreachable', 503), false);
  assert.equal(outcome.isForwardedUnreachable([hub], 503), false);
  // the code may also arrive under the nested relay envelope the app already parses.
  assert.equal(outcome.isForwardedUnreachable({ result: { error: 'machine_unreachable' }, retryable: true }, 503), true);
});
