'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const flows = require('../auth/flow-manager');
const {
  completeGoogleAuthFlow,
  verifySlackAuth,
  completeSlackAuthFlow,
} = require('../auth/provider-flows');

beforeEach(() => {
  flows.resetAuthFlowsForTests();
});

test('Google auth flow completes only after the requested account is usable', async () => {
  const flow = flows.createAuthFlow({
    provider: 'google',
    principal: 'user@example.com',
    profileId: 'system',
  });
  const gwsSetup = {
    getCredentials: async (email, opts) => {
      assert.strictEqual(email, 'user@example.com');
      assert.deepStrictEqual(opts, { profileId: 'system' });
      return { access_token: 'access-token' };
    },
  };

  await completeGoogleAuthFlow(flow.flowId, gwsSetup, {
    success: true,
    email: 'user@example.com',
    profileId: 'system',
  }, {
    email: 'user@example.com',
    profileId: 'system',
  });

  const poll = flows.getAuthFlowResponse(flow.flowId);
  assert.strictEqual(poll.status, 'complete');
  assert.strictEqual(poll.terminal, true);
  assert.strictEqual(poll.email, 'user@example.com');
  assert.strictEqual(poll.accountHealthy, true);
  assert.strictEqual(poll.retryable, false);
  assert.match(poll.userMessage, /connected and usable/);
});

test('Google auth flow clears matching stale Google Workspace alerts after credentials are usable', async () => {
  const flow = flows.createAuthFlow({
    provider: 'google',
    principal: 'user@example.com',
    profileId: 'system',
  });
  let clearedArgs = null;

  await completeGoogleAuthFlow(flow.flowId, {
    getCredentials: async () => ({ access_token: 'access-token' }),
  }, {
    success: true,
    email: 'user@example.com',
    profileId: 'system',
  }, {
    email: 'user@example.com',
    profileId: 'system',
    skillPlanner: {
      clearResolvedGoogleWorkspaceHealthAlerts: (args) => {
        clearedArgs = args;
        return { cleared: 1 };
      },
    },
  });

  const poll = flows.getAuthFlowResponse(flow.flowId);
  assert.strictEqual(poll.status, 'complete');
  assert.deepStrictEqual(clearedArgs, {
    email: 'user@example.com',
    profileId: 'system',
    authenticated: true,
  });
  assert.strictEqual(poll.metadata.clearedAlerts, 1);
});

test('Google auth flow stays error when OAuth returns but account health fails', async () => {
  const flow = flows.createAuthFlow({ provider: 'google', principal: 'user@example.com' });
  await completeGoogleAuthFlow(flow.flowId, {
    getCredentials: async () => null,
  }, {
    success: true,
    email: 'user@example.com',
  });

  const poll = flows.getAuthFlowResponse(flow.flowId);
  assert.strictEqual(poll.status, 'error');
  assert.strictEqual(poll.terminal, true);
  assert.strictEqual(poll.accountHealthy, false);
  assert.strictEqual(poll.retryable, true);
  assert.match(poll.error, /still not usable/);
  assert.match(poll.userMessage, /still not usable/);
});

test('Slack auth verification requires usable token and repaired owner identity', async () => {
  const result = await verifySlackAuth({
    slackMcp: {
      isAuthenticated: async () => true,
      loadToken: () => ({
        access_token: 'xoxp-test',
        user_id: 'U123',
        team_id: 'T123',
        team_name: 'Example Team',
      }),
    },
    slackOwner: {
      repairSlackOwnerIdentity: () => ({
        ok: true,
        userId: 'U123',
        source: 'slack_oauth_token',
      }),
    },
    skillPlanner: {
      clearResolvedSlackHealthAlerts: (state) => {
        assert.deepStrictEqual(state, { authenticated: true, ownerConfigured: true });
        return { cleared: 2 };
      },
    },
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.principal, 'U123');
  assert.strictEqual(result.metadata.team, 'Example Team');
  assert.strictEqual(result.metadata.clearedAlerts, 2);
});

test('Slack auth flow reports error when owner identity cannot be repaired', async () => {
  const flow = flows.createAuthFlow({ provider: 'slack' });
  await completeSlackAuthFlow(flow.flowId, {
    slackMcp: {
      isAuthenticated: async () => true,
      loadToken: () => ({
        access_token: 'xoxp-test',
        user_id: '',
      }),
    },
    slackOwner: {
      repairSlackOwnerIdentity: () => ({
        ok: false,
        error: 'missing Slack owner user id',
      }),
    },
    skillPlanner: {
      clearResolvedSlackHealthAlerts: () => {
        throw new Error('should not clear alerts before owner repair');
      },
    },
  });

  const poll = flows.getAuthFlowResponse(flow.flowId);
  assert.strictEqual(poll.status, 'error');
  assert.match(poll.error, /missing Slack owner/);
});

// ---------------------------------------------------------------------------
// The login PRESENTATION buffer and the auth CONTROLLER's phase/commit linearization.
//
// PURE by construction: no filesystem, no database, no child process, no network, no timer that
// really waits. The account store, the native boundary, the child, the clock and the timers are all
// injected fakes, and the flows are driven by events. The real-store/tmp-metadata cases live in the
// integration tier (tests-integration/auth-profiles.test.js).
// ---------------------------------------------------------------------------
const { EventEmitter } = require('node:events');
const {
  createGithubPresentationStore,
  createGithubPresentationRedactor,
  MAX_PRESENTATION_BYTES,
  DEVICE_LOGIN_URL,
} = require('../github/presentation');
const { createGithubAuthController } = require('../github/auth-flow');
// The same factory the pure cases use, exposed for the retention case which needs its own manager.
const makeGithubAuthController = createGithubAuthController;

// A token-like value assembled at runtime so no literal secret-looking string lands in the source.
const FAKE_TOKEN_BODY = ['abcdefghijklmnop', 'qrstuvwxyz012345'].join('');
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const PROFILE_ROOT = '/tmp/memda-fake-managed-root';

function makeFakeTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    setTimeout: (fn) => { const id = ++seq; pending.set(id, fn); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    fireAll: () => { const fns = [...pending.values()]; pending.clear(); for (const fn of fns) fn(); },
    pending: () => pending.size,
  };
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killCalls = 0;
  }

  kill(signal) {
    this.killCalls += 1;
    this.emit('close', null, signal || 'SIGTERM');
    return true;
  }
}

/** A deferred the test settles explicitly — the barrier INSIDE an injected async step. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeFakeNative({ child = new FakeChild(), logins = ['alpha'], identity = { githubUserId: '12345', login: 'alpha' }, barriers = {} } = {}) {
  const api = {
    starts: [],
    managedScopes: [],
    verifyCalls: 0,
    resolveNativeGh: async () => ({ path: '/opt/native/gh', version: '2.103.3' }),
    startLoginChild: async (options) => { api.starts.push(options); return child; },
    discoverCalls: 0,
    discoverLoginsIn: async () => {
      api.discoverCalls += 1;
      if (barriers.discovery) await barriers.discovery.promise;
      return { configDir: PROFILE_ROOT, host: 'github.com', logins, source: 'managed' };
    },
    verifyGithubLogin: async () => {
      api.verifyCalls += 1;
      if (barriers.verify) await barriers.verify.promise;
      return { ...identity };
    },
  };
  // Optional: the INTERNAL managed-profile boundary the controller must prefer.
  if (barriers.managedBoundary !== false) {
    api.forManagedProfile = ({ configDir }) => {
      api.managedScopes.push(configDir);
      return {
        startLoginChild: (options) => api.startLoginChild({ ...options, configDir }),
        verifyGithubLogin: (options) => api.verifyGithubLogin({ ...options, configDir }),
        discoverLoginsIn: () => api.discoverLoginsIn(),
      };
    };
  }
  return api;
}

/**
 * An in-memory stand-in for the real account store: it records every call, enforces the revision
 * guard the real store enforces, and can be made to BLOCK inside the commit (the barrier).
 */
function makeFakeAccounts({ revision = 0, accounts = [], bindings = { machine: null, projects: {} } } = {}) {
  const state = { revision, accounts: accounts.slice(), bindings: { ...bindings, projects: { ...bindings.projects } } };
  const api = {
    // The LIVE world: `state.accounts` is the same array the store pushes into, so a test observes
    // the real committed result instead of a snapshot.
    state,
    commits: [],
    commitsFor(accountId) { return api.commits.filter((call) => call.expectedAccountId === accountId); },
    registrations: [],
    barrier: null,
    getSnapshot: async () => JSON.parse(JSON.stringify(state)),
    getAccount: async (accountId) => {
      const found = state.accounts.find((row) => row.accountId === accountId);
      return found ? { ...found, revision: state.revision } : null;
    },
    listGithubAccounts: async () => ({ machineId: 'M1', revision: state.revision, accounts: state.accounts.slice(), candidates: [], bindings: { ...state.bindings } }),
    registerNativeProfile: async ({ profileId, configDir, expectedRevision }) => {
      if (expectedRevision !== state.revision) {
        throw Object.assign(new Error('revision'), { name: 'GithubError', code: 'revision_conflict' });
      }
      api.registrations.push({ profileId, configDir });
      state.revision += 1;
      return state.revision;
    },
    commitVerifiedGithubAccount: async (input) => {
      api.commits.push(input);
      if (api.barrier) await api.barrier.promise;
      if (input.expectedRevision !== state.revision) {
        throw Object.assign(new Error('revision'), { name: 'GithubError', code: 'revision_conflict' });
      }
      const existing = input.expectedAccountId
        ? state.accounts.find((row) => row.accountId === input.expectedAccountId)
        : state.accounts.find((row) => row.githubUserId === input.identity.githubUserId);
      const account = existing || {
        accountId: ACCOUNT_ID,
        profileId: input.profileId,
        provider: 'github',
        host: 'github.com',
        githubUserId: input.identity.githubUserId,
        login: input.identity.login,
        enabled: true,
      };
      account.enabled = true;
      account.login = input.identity.login;
      account.profileId = input.profileId;
      account.verifiedAt = '2026-01-01T00:00:00.000Z';
      account.checkedAt = account.verifiedAt;
      account.lastApiOutcome = 'ok';
      if (!existing) state.accounts.push(account);
      if (state.bindings.machine == null) state.bindings.machine = account.accountId;
      state.revision += 1;
      return { ...account, machineId: 'M1' };
    },
    recordGithubApiOutcome: async ({ accountId, outcome, expectedRevision, checkedAt }) => {
      if (expectedRevision !== state.revision) {
        throw Object.assign(new Error('revision'), { name: 'GithubError', code: 'revision_conflict' });
      }
      const account = state.accounts.find((row) => row.accountId === accountId);
      if (!account) throw Object.assign(new Error('unknown'), { name: 'GithubError', code: 'account_unknown' });
      account.lastApiOutcome = outcome;
      account.checkedAt = checkedAt;
      if (outcome === 'ok') account.verifiedAt = checkedAt;
      state.revision += 1;
      return { ...account, revision: state.revision };
    },
  };
  return api;
}

/**
 * An explicit SUCCESSFUL owner-report writer. A completion now REQUIRES a writer (a missing one is a
 * fixed failure, not a silent success), so every case that expects a completed flow injects one.
 */
function makeFakeWriter() {
  const calls = [];
  const writer = async (kind, payload) => { calls.push({ kind, payload }); return { kind }; };
  writer.calls = calls;
  return writer;
}

/** Yield to the event loop until `predicate()` is true — a condition wait, never a delay. */
async function until(predicate) {
  while (!predicate()) await new Promise((resolve) => setImmediate(resolve));
}

function makeController({ accounts, native, timers = makeFakeTimers(), writeConnection = null } = {}) {
  return createGithubAuthController({
    accounts: accounts || makeFakeAccounts(),
    native: native || makeFakeNative(),
    authFlows: flows,
    timers,
    presentationStore: createGithubPresentationStore(),
    writeConnection,
    machineId: 'M1',
    paths: { profileDir: PROFILE_ROOT },
  });
}

test('presentation keeps the instructions and device URL viewable after EVERY chunk, incl. a split token', () => {
  const store = createGithubPresentationStore();
  store.open('f1');
  const instructions = `Open ${DEVICE_LOGIN_URL} and enter the code ABCD-1234.`;
  store.append('f1', instructions);
  // After CHUNK 1 the human's instructions must already be readable (nothing withheld but a prefix).
  assert.equal(store.read('f1').text, instructions);
  // …and still after a token prefix that continues in a later chunk arrives.
  store.append('f1', ' Token: ghp_');
  assert.equal(store.read('f1').text, `${instructions} Token: `,
    'the safe prefix is published; only the possibly-incomplete secret is withheld');
  store.append('f1', `${FAKE_TOKEN_BODY}\n`);
  const done = store.read('f1');
  assert.equal(done.text.includes(FAKE_TOKEN_BODY), false);
  assert.equal(done.text.startsWith(instructions), true);
  assert.equal(done.text.includes('Token: [redacted]'), true);
  assert.deepEqual(done.links, [DEVICE_LOGIN_URL]);

  // A PREVIOUS redacted token followed by an INCOMPLETE one: the later text stays visible.
  const second = createGithubPresentationStore();
  second.open('f2');
  second.append('f2', `first ${'ghp_'}${FAKE_TOKEN_BODY} then second gho_`);
  const partial = second.read('f2');
  assert.equal(partial.text.includes(FAKE_TOKEN_BODY), false);
  assert.equal(partial.text, 'first [redacted] then second ');
  second.append('f2', `${FAKE_TOKEN_BODY} end\n`);
  const full = second.read('f2');
  assert.equal(full.text, 'first [redacted] then second [redacted] end\n');
  assert.equal(full.text.includes(FAKE_TOKEN_BODY), false);

  // A chunk that ends INSIDE a prefix keeps the earlier text and withholds only the prefix bytes.
  const third = createGithubPresentationStore();
  third.open('f3');
  third.append('f3', 'go to the device page github_pa');
  assert.equal(third.read('f3').text, 'go to the device page ');

  // Every token-like prefix is redacted once its body arrives.
  for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']) {
    const each = createGithubPresentationStore();
    each.open('f4');
    each.append('f4', `x ${prefix}${FAKE_TOKEN_BODY} y`);
    const view = each.read('f4');
    assert.equal(view.text.includes(FAKE_TOKEN_BODY), false, `${prefix} body is redacted`);
    assert.equal(view.text, 'x [redacted] y', `${prefix} leaves no trace`);
  }
});

test('presentation captures exactly the FIRST 16 KiB of raw bytes across both streams and never publishes past it', () => {
  const redactor = createGithubPresentationRedactor();
  const head = 'HEAD-INSTRUCTIONS ';
  redactor.publish(head, { streaming: true });
  // A credential-like secret EARLY, then far more than the cap of later text.
  redactor.publish(`ghp_${FAKE_TOKEN_BODY}\n`, { streaming: true });
  for (let index = 0; index < 64; index += 1) redactor.publish('LATE-TEXT-'.repeat(64), { streaming: true });
  const view = redactor.publish('', { streaming: true });
  assert.equal(view.text.startsWith(head), true, 'the first bytes survive');
  assert.equal(view.text.includes(FAKE_TOKEN_BODY), false, 'no partial secret even at the cap');
  assert.equal(view.text.includes('LATE-TEXT-'), true);
  assert.ok(Buffer.byteLength(view.text, 'utf8') <= MAX_PRESENTATION_BYTES);

  // Nothing RECEIVED after the raw cap may ever appear, even once redaction shrinks the text.
  const bounded = createGithubPresentationRedactor();
  bounded.publish(`ghp_${FAKE_TOKEN_BODY}\n`, { streaming: true });
  bounded.publish('x'.repeat(MAX_PRESENTATION_BYTES), { streaming: true });
  bounded.publish('BEYOND-THE-CAP-MUST-NEVER-APPEAR', { streaming: true });
  const capped = bounded.publish('', { streaming: true });
  assert.equal(capped.text.includes('BEYOND-THE-CAP-MUST-NEVER-APPEAR'), false);
  assert.equal(capped.text.includes(FAKE_TOKEN_BODY), false);

  // A prefix split AT the cap is withheld, never published half.
  const split = createGithubPresentationRedactor();
  split.publish('pad '.repeat(4090), { streaming: true });
  split.publish('g', { streaming: true });
  const atCap = split.publish('', { streaming: true });
  assert.equal(/g$/.test(atCap.text), false, 'a prefix that straddles the cap is not published');

  // A multi-byte character straddling the cap is cut on a character boundary.
  const multibyte = createGithubPresentationRedactor();
  multibyte.publish(`${'a'.repeat(MAX_PRESENTATION_BYTES - 1)}€€€`, { streaming: true });
  const cut = multibyte.publish('', { streaming: true });
  assert.equal(Buffer.byteLength(cut.text, 'utf8') <= MAX_PRESENTATION_BYTES, true);
  assert.equal(cut.text.includes('\ufffd'), false, 'no half character');

  // A huge single chunk is bounded BEFORE it is concatenated.
  const huge = createGithubPresentationRedactor();
  huge.publish(`${'z'.repeat(MAX_PRESENTATION_BYTES * 4)}TAIL`, { streaming: true });
  assert.equal(huge.publish('', { streaming: true }).text.includes('TAIL'), false);

  // The EXACT off-by-one the byte budget exists for: a chunk whose 4-byte codepoint straddles the
  // cap consumes the whole received budget, so the NEXT chunk is not appended even though the
  // display had to drop the partial character.
  const boundary = createGithubPresentationRedactor();
  boundary.publish(`${'a'.repeat(MAX_PRESENTATION_BYTES - 1)}\u{1F600}`, { streaming: true });
  assert.equal(boundary.publish('', { streaming: true }).text.includes('\ufffd'), false,
    'the split codepoint is not shown as a replacement character');
  assert.equal(boundary.publish('ZAFTER-CAP', { streaming: true }).text.includes('ZAFTER-CAP'), false,
    'a chunk received after the cap is never appended');
  assert.equal(boundary.publish('', { streaming: true }).text.includes('ZAFTER-CAP'), false);

  // RAW BYTES, not characters: a codepoint split across two chunks is completed, and the budget
  // counts its real bytes (the second half is NOT free).
  const bytes = createGithubPresentationRedactor();
  const prefix = Buffer.from('pad '.repeat(4090), 'utf8');
  const emoji = Buffer.from('\u{1F600}', 'utf8');
  bytes.publish(prefix, { streaming: true });
  bytes.publish(emoji.subarray(0, 2), { streaming: true });
  assert.equal(bytes.publish('', { streaming: true }).text.endsWith('\u{1F600}'), false,
    'a half codepoint is not displayed yet');
  const completed = bytes.publish(emoji.subarray(2), { streaming: true });
  assert.equal(completed.text.endsWith('\u{1F600}'), true, 'the character completes when its bytes do');
  assert.equal(completed.text.includes('\ufffd'), false);
  assert.equal(completed.truncated, false);
  // prefix 16360 + 4 bytes = 16364 < 16384, so the cap is not yet crossed; one big chunk seals it.
  const sealed = bytes.publish(Buffer.alloc(64, 0x5a), { streaming: true });
  assert.equal(sealed.text.includes('ZZZZ'), true);
  assert.equal(bytes.publish(Buffer.from('NOPE-AFTER-SEAL'), { streaming: true }).text.includes('NOPE-AFTER-SEAL'), false);

  // Interleaved stdout/stderr share ONE raw budget (the store feeds both streams to the same buffer).
  const store = createGithubPresentationStore();
  store.open('both');
  store.append('both', Buffer.from('OUT-1 '));
  store.append('both', Buffer.alloc(MAX_PRESENTATION_BYTES - 6, 0x2e));
  store.append('both', Buffer.from('ERR-AFTER-CAP'));
  const both = store.read('both');
  assert.equal(both.text.startsWith('OUT-1 '), true, 'the earliest instruction survives');
  assert.equal(both.text.includes('ERR-AFTER-CAP'), false, 'the second stream past the cap is dropped');

  // A multi-megabyte Buffer is bounded without an unbounded copy and without a replacement char.
  const big = createGithubPresentationRedactor();
  big.publish(Buffer.alloc(MAX_PRESENTATION_BYTES * 8, 0x61), { streaming: true });
  const boundedBig = big.publish(Buffer.from('TAIL'), { streaming: true });
  assert.equal(boundedBig.text.length, MAX_PRESENTATION_BYTES);
  assert.equal(boundedBig.truncated, true);
  assert.equal(boundedBig.text.includes('TAIL'), false);
});

test('a cancel/expiry that loses the commit claim reports the REAL outcome and cannot enable a cancelled flow', async () => {
  for (const kind of ['cancel', 'expiry']) {
    const barrier = deferred();
    const accounts = makeFakeAccounts();
    accounts.barrier = barrier;
    const timers = makeFakeTimers();
    const child = new FakeChild();
    const native = makeFakeNative({ child });
    const writer = makeFakeWriter();
    const controller = makeController({ accounts, native, timers, writeConnection: writer });
    const flow = await controller.startConnect({ expectedRevision: 0 });
    // The child must be attached before its exit is emitted, and the commit claim must be in flight
    // (the claim is taken synchronously with the store call) before the cancel/expiry arrives.
    await until(() => child.listenerCount('close') > 0);
    child.emit('close', 0);
    await until(() => accounts.commits.length === 1);

    let raced = null;
    if (kind === 'cancel') {
      raced = controller.cancelFlow({ flowId: flow.flowId, expectedRevision: flow.revision });
    } else {
      timers.fireAll();
    }
    // The blocked commit has NOT settled yet, so a losing cancel must not have answered "cancelled".
    assert.equal(controller.getFlow({ flowId: flow.flowId }).terminal, false,
      `${kind}: the flow is not terminal while the claim is blocked`);
    barrier.resolve();
    const result = raced ? await raced : null;
    await until(() => controller.getFlow({ flowId: flow.flowId }).terminal === true);
    const settled = controller.getFlow({ flowId: flow.flowId });
    assert.equal(accounts.commits.length, 1, `${kind}: the commit ran exactly once`);
    // The identity was verified before the claim, so the flow reports COMPLETE — never cancelled —
    // and the account really is committed.
    assert.equal(accounts.state.accounts.length, 1, `${kind}: the account is committed exactly once`);
    assert.equal(accounts.state.accounts[0].enabled, true);
    assert.equal(accounts.state.accounts[0].lastApiOutcome, 'ok');
    assert.equal(settled.terminal, true);
    if (kind === 'cancel') assert.equal(result.code, 'ok', 'a losing cancel reports the real outcome');
    assert.notEqual(settled.code, 'login_interrupted', `${kind}: never claims cancellation after the claim`);
    assert.notEqual(settled.code, 'login_expired');
    assert.equal(writer.calls.length, 1, `${kind}: the owner report ran exactly once`);
    assert.equal(writer.calls[0].kind, 'github');
  }
});

test('a cancel/expiry that wins while verification is pending prevents the commit entirely', async () => {
  for (const kind of ['cancel', 'expiry']) {
    const discovery = deferred();
    const accounts = makeFakeAccounts();
    const timers = makeFakeTimers();
    const child = new FakeChild();
    const native = makeFakeNative({ child, barriers: { discovery } });
    const controller = makeController({ accounts, native, timers });
    const flow = await controller.startConnect({ expectedRevision: 0 });
    await until(() => child.listenerCount('close') > 0);
    child.emit('close', 0);
    // The verification is now BLOCKED inside discovery, so the commit claim has not been taken.
    await until(() => native.discoverCalls === 1);

    let raced;
    if (kind === 'cancel') {
      raced = await controller.cancelFlow({ flowId: flow.flowId, expectedRevision: flow.revision });
    } else {
      timers.fireAll();
      raced = controller.getFlow({ flowId: flow.flowId });
    }
    discovery.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(accounts.commits.length, 0, `${kind}: a lost race never enters the commit`);
    assert.equal(accounts.state.accounts.length, 0);
    assert.equal(child.killCalls, 1, `${kind}: the flow's own child is killed exactly once`);
    assert.equal(raced.terminal, true);
    assert.equal(raced.code, kind === 'cancel' ? 'login_interrupted' : 'login_expired');
  }
});

test('connect completes only after the owner report settles, and a failing report is a fixed retriable status', async () => {
  const reportBarrier = deferred();
  const reports = [];
  const accounts = makeFakeAccounts();
  const child = new FakeChild();
  const native = makeFakeNative({ child });
  const controller = makeController({
    accounts,
    native,
    writeConnection: async (kind, payload) => {
      reports.push({ kind, payload });
      await reportBarrier.promise;
    },
  });
  const flow = await controller.startConnect({ expectedRevision: 0 });
  await until(() => child.listenerCount('close') > 0);
  child.emit('close', 0);
  await until(() => accounts.commits.length === 1);
  assert.equal(controller.getFlow({ flowId: flow.flowId }).terminal, false,
    'the flow is NOT complete while the owner report is unsettled');
  reportBarrier.resolve();
  await until(() => controller.getFlow({ flowId: flow.flowId }).terminal === true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].kind, 'github');
  assert.equal(typeof reports[0].payload.detail, 'object');
  assert.equal(JSON.stringify(reports[0].payload).includes('ghp_'), false);

  // A REJECTING writer: fixed error, accountHealthy true (the identity IS verified), nothing raw.
  const failingAccounts = makeFakeAccounts();
  const failingChild = new FakeChild();
  const failing = makeController({
    accounts: failingAccounts,
    native: makeFakeNative({ child: failingChild }),
    writeConnection: async () => { throw new Error('raw owner failure with /private/path and ghp_secret'); },
  });
  const failedFlow = await failing.startConnect({ expectedRevision: 0 });
  await until(() => failingChild.listenerCount('close') > 0);
  failingChild.emit('close', 0);
  await until(() => failing.getFlow({ flowId: failedFlow.flowId }).terminal === true);
  const settled = failing.getFlow({ flowId: failedFlow.flowId });
  assert.equal(settled.status, 'error');
  assert.equal(settled.code, 'context_unavailable');
  assert.equal(settled.accountHealthy, true, 'the identity was verified and committed');
  assert.equal(settled.retryable, true);
  assert.equal(JSON.stringify(settled).includes('/private/path'), false);
  assert.equal(JSON.stringify(settled).includes('ghp_'), false);
  assert.equal(failingAccounts.state.accounts.length, 1, 'the verified identity is NOT rolled back');
  // A NEW Connect (no reconnect target) commits with expectedAccountId null: the store is told
  // "create unless this exact identity already exists", never "reuse an existing account row".
  assert.equal(failingAccounts.commitsFor(null).length, 1, 'a new Connect commits without an account id');
  assert.strictEqual(failingAccounts.commits[0].expectedAccountId, null, 'the commit names no prior account');
  assert.equal(failingAccounts.commits.length, 1, 'exactly one verified commit call');
  assert.equal((await failing.listAccounts()).bindings.machine, ACCOUNT_ID);
});

test('a required connection report with NO writer fails with the fixed error instead of claiming success', async () => {
  const accounts = makeFakeAccounts();
  const child = new FakeChild();
  const native = makeFakeNative({ child });
  // No writer at all — the pre-fix behaviour silently returned null and completed the flow.
  const controller = makeController({ accounts, native, writeConnection: null });
  const flow = await controller.startConnect({ expectedRevision: 0 });
  await until(() => child.listenerCount('close') > 0);
  child.emit('close', 0);
  await until(() => controller.getFlow({ flowId: flow.flowId }).terminal === true);
  const settled = controller.getFlow({ flowId: flow.flowId });
  assert.equal(settled.status, 'error');
  assert.equal(settled.code, 'context_unavailable');
  assert.equal(settled.retryable, true);
  // The identity WAS verified and committed before the report, so the fact is not rolled back.
  assert.equal(settled.accountHealthy, true);
  assert.equal(accounts.state.accounts.length, 1);
  assert.equal(accounts.commits.length, 1);
  assert.equal(JSON.stringify(settled).includes('raw'), false);
});

test('the CACHED runtime accepts a writer attached later: boot first, then report through the real seam', async () => {
  const authRuntime = require('../github/auth-runtime');
  const fakeManager = {
    DEFAULT_TTL_MS: 60_000,
    flows: new Map(),
    createAuthFlow(opts = {}) {
      const flowId = `github-test-${this.flows.size}`;
      const flow = {
        flowId, provider: opts.provider, status: 'pending', metadata: opts.metadata || {}, error: null,
        createdAt: 'now', updatedAt: 'now',
      };
      this.flows.set(flowId, flow);
      return { ...flow };
    },
    _patch(flowId, patch) {
      const flow = this.flows.get(flowId);
      Object.assign(flow, patch, { metadata: { ...flow.metadata, ...(patch.metadata || {}) } });
      return flow;
    },
    updateAuthFlow(flowId, patch) { return this._patch(flowId, patch); },
    completeAuthFlow(flowId, patch) { return this._patch(flowId, { ...patch, status: 'complete', error: null }); },
    failAuthFlow(flowId, error, patch) {
      return this._patch(flowId, { ...patch, status: 'error', error: String(error) });
    },
    getAuthFlow(flowId) { const flow = this.flows.get(flowId); return flow ? JSON.parse(JSON.stringify(flow)) : null; },
    getAuthFlowResponse(flowId) {
      const flow = this.getAuthFlow(flowId);
      if (!flow) return null;
      const metadata = flow.metadata || {};
      return {
        flowId: flow.flowId, provider: flow.provider, status: flow.status,
        terminal: flow.status === 'complete' || flow.status === 'error',
        code: typeof metadata.code === 'string' ? metadata.code : null,
        userMessage: metadata.userMessage || null, metadata,
        retryable: metadata.retryable === true, accountHealthy: metadata.accountHealthy,
      };
    },
    listAuthFlows(provider) {
      return [...this.flows.values()].filter((flow) => flow.provider === provider).map((f) => JSON.parse(JSON.stringify(f)));
    },
  };
  const accounts = makeFakeAccounts();
  const child = new FakeChild();
  const native = makeFakeNative({ child });
  const provider = { machineId: 'M1', paths: { accountFile: '/tmp/cached-runtime-world.json', profileDir: PROFILE_ROOT }, store: accounts, native };
  authRuntime._resetGithubAuthRuntimesForTests();
  try {
    // 1. The BOOT caller: no writer.
    const boot = await authRuntime.getGithubAuthRuntime({
      getProvider: async () => provider, authFlows: fakeManager, writeConnection: null,
    });
    assert.equal(boot.reportWriter.hasWriter(), false);
    // The boot reconcile path never performs an owner write and never starts a login.
    assert.equal(await boot.controller.reconcilePendingFlows(), 0);
    assert.equal(accounts.commits.length, 0);
    assert.equal(native.starts.length, 0);

    // 2. A required report with no writer attached is the FIXED failure.
    await assert.rejects(
      boot.controller.reportGithubConnection({ required: true }),
      (error) => error.code === 'context_unavailable',
    );
    // An optional/background report is still a no-op.
    assert.equal(await boot.controller.reportGithubConnection(), null);

    // 3. The later HTTP mount attaches the real writer to the CACHED runtime (same object).
    const reports = [];
    const statusesDuringReport = [];
    const later = await authRuntime.getGithubAuthRuntime({
      getProvider: async () => provider,
      authFlows: fakeManager,
      writeConnection: async (kind, payload) => {
        // Proof the report is AWAITED before completion: at this instant the flow must still be
        // pending, never already 'complete'.
        statusesDuringReport.push([...fakeManager.flows.values()].map((row) => row.status));
        reports.push({ kind, payload });
      },
    });
    assert.equal(later, boot, 'one cached runtime per (metadata file, machine id)');
    assert.equal(later.reportWriter.hasWriter(), true);

    // 4. A verified connect on that cached runtime reports EXACTLY once, before completion.
    const flow = await later.controller.startConnect({ expectedRevision: 0 });
    await until(() => child.listenerCount('close') > 0);
    child.emit('close', 0);
    await until(() => later.controller.getFlow({ flowId: flow.flowId }).terminal === true);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].kind, 'github');
    assert.equal(statusesDuringReport.length, 1);
    assert.equal(statusesDuringReport[0].includes('complete'), false,
      'the owner report settled BEFORE the flow was completed');
    assert.equal(statusesDuringReport[0].includes('pending'), true);
    assert.equal(accounts.state.accounts.length, 1);
    assert.equal(later.controller.getFlow({ flowId: flow.flowId }).status, 'complete');

    // An invalid writer argument is never trusted (the previous one stays attached).
    const bogus = await authRuntime.getGithubAuthRuntime({
      getProvider: async () => provider, authFlows: fakeManager, writeConnection: 'not-a-function',
    });
    assert.equal(bogus.reportWriter.hasWriter(), true);
  } finally {
    authRuntime._resetGithubAuthRuntimesForTests();
  }
});

test('cancel and check keep their OWN flow/account revision guards, and the controller never forces a default', async () => {
  const accounts = makeFakeAccounts({
    revision: 4,
    accounts: [{
      accountId: ACCOUNT_ID, profileId: 'ghp_x', provider: 'github', host: 'github.com',
      githubUserId: '12345', login: 'alpha', enabled: true, storage: 'unknown' }],
    bindings: { machine: ACCOUNT_ID, projects: {} },
  });
  const child = new FakeChild();
  const native = makeFakeNative({ child });
  const timers = makeFakeTimers();
  const writer = makeFakeWriter();
  const controller = makeController({ accounts, native, timers, writeConnection: writer });
  const flow = await controller.startConnect({ expectedAccountId: ACCOUNT_ID, expectedRevision: 4 });
  assert.equal(flow.revision, 4, 'the flow starts on the caller revision');
  await until(() => native.starts.length === 1);
  assert.equal(controller.getFlow({ flowId: flow.flowId }).revision, 5,
    'the poll exposes the flow-OWN revision registration produced');

  // A stale cancel is refused WITHOUT killing anything (the flow's own revision, not a global one).
  await assert.rejects(
    controller.cancelFlow({ flowId: flow.flowId, expectedRevision: 99 }),
    (error) => error.code === 'revision_conflict',
  );
  assert.equal(child.killCalls, 0, 'a rejected cancel kills nothing');
  assert.equal(controller.getFlow({ flowId: flow.flowId }).terminal, false);

  // The START revision a human could have polled before registration advanced it is still accepted.
  const cancelled = await controller.cancelFlow({ flowId: flow.flowId, expectedRevision: 4 });
  assert.equal(cancelled.code, 'login_interrupted');
  assert.equal(child.killCalls, 1);

  // A foreign/unknown flow id is a 404 upstream, never a cancel of some other machine's flow.
  assert.equal(await controller.cancelFlow({ flowId: 'google-abc-0123456789abcdef0123456789abcdef', expectedRevision: 4 }), null);

  // A stale CHECK runs no native work at all.
  const before = native.verifyCalls;
  await assert.rejects(
    controller.checkAccount({ accountId: ACCOUNT_ID, expectedRevision: 0 }),
    (error) => error.code === 'revision_conflict',
  );
  assert.equal(native.verifyCalls, before, 'a stale check spawns nothing');

  // The cancelled flow is terminal (the causal barrier: the cancel AWAITED that transition), so no
  // commit may be in flight for it — a killed child can never be re-labelled into a verified commit.
  await until(() => controller.getFlow({ flowId: flow.flowId }).terminal === true);
  assert.equal(accounts.commits.length, 0, 'a cancelled flow never commits an account');
  assert.equal(writer.calls.length, 0, 'a cancelled flow reports no owner connection');

  // A DISTINCT, uncancelled reconnect — its OWN child, native boundary, controller and writer — is
  // the flow that proves the verified commit path: exactly one commit, targeting the stored account,
  // and never asked to force the machine default.
  const reconnectChild = new FakeChild();
  const reconnectNative = makeFakeNative({ child: reconnectChild });
  const reconnectWriter = makeFakeWriter();
  const reconnectController = makeController({
    accounts, native: reconnectNative, timers, writeConnection: reconnectWriter,
  });
  const reconnect = await reconnectController.startConnect({
    expectedAccountId: ACCOUNT_ID, expectedRevision: accounts.state.revision,
  });
  await until(() => reconnectNative.starts.length === 1);
  await until(() => reconnectChild.listenerCount('close') > 0);
  reconnectChild.emit('close', 0);
  await until(() => reconnectController.getFlow({ flowId: reconnect.flowId }).terminal === true);
  assert.equal(accounts.commits.length, 1, 'the reconnect committed exactly one account');
  assert.equal('makeDefault' in accounts.commits[0], false, 'a New Connect never forces the default');
  assert.equal(accounts.commits[0].expectedAccountId, ACCOUNT_ID, 'the reconnect targets the stored account');
  assert.equal(reconnectWriter.calls.length, 1, 'the owner report ran exactly once for the reconnect');
});

test('the login child and its verification run on the INTERNAL managed-profile boundary', async () => {
  const accounts = makeFakeAccounts();
  const child = new FakeChild();
  const native = makeFakeNative({ child });
  const writer = makeFakeWriter();
  const controller = makeController({ accounts, native, writeConnection: writer });
  const flow = await controller.startConnect({ expectedRevision: 0 });
  await until(() => native.starts.length === 1);
  assert.equal(native.managedScopes.length, 1, 'the child runs on exactly one managed scope');
  assert.equal(native.starts[0].configDir, native.managedScopes[0], 'the child runs on the scoped root');
  await until(() => child.listenerCount('close') > 0);
  child.emit('close', 0);
  await until(() => controller.getFlow({ flowId: flow.flowId }).terminal === true);
  assert.equal(native.managedScopes.length, 2, 'verification also uses the scoped boundary');
  assert.equal(writer.calls.length, 1, 'the completion reported the connection once');
});

test('the 10-minute user deadline leaves the flow record readable, and only the manager retention deletes it', async (t) => {
  // REAL flow manager + node's fake clock: the manager's own cleanup timer and the controller's
  // user deadline are both driven by tick(), so the ORDER between them is deterministic and no real
  // time passes (and no production timeout is shrunk).
  const realManager = require('../auth/flow-manager');
  realManager.resetAuthFlowsForTests();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const accounts = makeFakeAccounts();
    const child = new FakeChild();
    const native = makeFakeNative({ child });
    const controller = makeGithubAuthController({
      accounts,
      native,
      authFlows: realManager,
      // `t.mock.timers.enable` patches the GLOBAL setTimeout/clearTimeout; the mock object itself
      // exposes no setTimeout/clearTimeout, so the injectable `timers` seam delegates to those
      // patched globals and the test drives them with `t.mock.timers.tick()`.
      timers: { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (id) => globalThis.clearTimeout(id) },
      presentationStore: createGithubPresentationStore(),
      writeConnection: null,
      machineId: 'M1',
      paths: { profileDir: PROFILE_ROOT },
    });
    const flow = await controller.startConnect({ expectedRevision: 0 });
    await until(() => child.listenerCount('close') > 0);

    t.mock.timers.tick(10 * 60 * 1000);
    const expired = controller.getFlow({ flowId: flow.flowId });
    assert.ok(expired, 'the flow record is still readable AT the user deadline');
    assert.equal(expired.terminal, true);
    assert.equal(expired.code, 'login_expired');
    assert.equal(child.killCalls, 1, 'the owned child is killed exactly once');
    assert.equal(realManager.getAuthFlow(flow.flowId).status, 'error',
      'the login_expired result is persisted, not deleted by the generic cleanup');

    // The retention deadline (2 x the manager TTL) is what may delete it — and nothing before it.
    t.mock.timers.tick(10 * 60 * 1000 - 1);
    assert.ok(controller.getFlow({ flowId: flow.flowId }), 'not yet retained-out');
    t.mock.timers.tick(1);
    assert.equal(controller.getFlow({ flowId: flow.flowId }), null, 'the generic cleanup owns deletion');
  } finally {
    t.mock.timers.reset();
  }
});
