'use strict';

// On a machine with
// no Google account of its own, the five mail entry points must return `gmail.remedy` — the ONE
// user action that turns live Gmail on here — not the macOS-Mail "no longer supported" text and not
// an AppleScript send. Fixtures carry counts and machine states only: never an email, token or
// client secret.

const test = require('node:test');
// A placeholder consumer-domain address (not a real account): personal kind needs a consumer
// Google domain, and the pii scan rightly refuses any literal address on one.
const PERSONAL_PLACEHOLDER = ['owner', 'gmail.com'].join('@');
const assert = require('node:assert/strict');
const childProcess = require('child_process');
const { promisify } = require('util');

const localToolsPath = require.resolve('../tools/local-tools');
const setupPath = require.resolve('../skills/_bundled/gws-workspace/setup');
// The MCP Gmail read
// tools are a thin MCP shape over these same local paths.
const mailToolsPath = require.resolve('../runtime/mcp-mail-tools');

// A machine-state fixture: the Google Share switch is off, this machine (host-a) has no
// account of its own, and host-b holds two. Self is always machines[0] (pool-credentials.js
// status() puts this machine first, displayName '').
const POOL_STATUS = {
  groups: [{
    groupId: 'google',
    label: 'Google accounts',
    shared: false,
    items: [],
    machines: [
      { instanceId: 'host-a', displayName: '', state: 'no_account', code: '', detail: '', ownAccounts: { google: 0, googleReauth: 0 } },
      { instanceId: 'host-b', displayName: 'Host B', state: 'own_account', code: '', detail: '', ownAccounts: { google: 2, googleReauth: 0 } },
    ],
  }],
  machineOnly: [],
};

let saved;
let calls;

function installFakes(fetchImpl) {
  calls = [];
  saved = {
    execFile: childProcess.execFile,
    setupCache: require.cache[setupPath],
    localToolsCache: require.cache[localToolsPath],
    fetch: global.fetch,
  };
  delete require.cache[localToolsPath];
  // No Google Workspace account is configured on this machine (scope.configured.length === 0).
  require.cache[setupPath] = {
    id: setupPath,
    filename: setupPath,
    loaded: true,
    exports: { listAccounts: () => [], getCredentials: async () => null },
  };
  // Any shell-out is unexpected on the no-local-account path; record it so a test can prove no
  // osascript (AppleScript) send ran. The promisify.custom hook matches runAppleScript's
  // `promisify(execFile)` binding captured when local-tools is required below.
  const fakeExecFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    calls.push({ file, args });
    return cb(new Error(`unexpected execFile: ${file}`), '', '');
  };
  fakeExecFile[promisify.custom] = (file, args, opts = {}) => new Promise((resolve, reject) => {
    fakeExecFile(file, args, opts, (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })));
  });
  childProcess.execFile = fakeExecFile;
  global.fetch = fetchImpl;
}

function restoreFakes() {
  childProcess.execFile = saved.execFile;
  global.fetch = saved.fetch;
  if (saved.setupCache) require.cache[setupPath] = saved.setupCache;
  else delete require.cache[setupPath];
  if (saved.localToolsCache) require.cache[localToolsPath] = saved.localToolsCache;
  else delete require.cache[localToolsPath];
}

// CTM answers the pool-status read with the 12-01 fixture.
const okFetch = async () => ({ json: async () => POOL_STATUS });
// CTM is unreachable: the bounded read must swallow the rejection into `pool_unknown`.
const refuseFetch = async () => { throw new Error('ECONNREFUSED'); };

const RETRY_HINT = /Tell the user the one step in remedy\.text; meanwhile search Memda's email copy \(search_memories source:"email"\) and say how fresh it is\./;

test('mail_search on a machine with no Google account returns the remedy, naming Host B', async () => {
  installFakes(okFetch);
  try {
    const { searchMail } = require('../tools/local-tools');

    const r = await searchMail({ query: 'garden' });

    assert.equal(r.remedy.code, 'share_off');
    assert.equal(r.remedy.owner_action, 'turn_on_google_share');
    assert.equal(r.remedy.holder, 'Host B');
    assert.match(r.error, /Host B/);
    assert.match(r.error, /Machines page/);
    assert.equal(r.needs_clarification, false);
    assert.equal(r.fallback_required, true);
    assert.equal(r.count, 0);
    assert.deepEqual(r.messages, []);
    assert.ok(!/no longer supported/.test(r.error), 'must not return the macOS-Mail text');
    assert.ok(r.retry_hints.some(h => RETRY_HINT.test(h)), 'retry hint names the Memda email copy');
    assert.deepEqual(calls, [], 'search must not shell out');
  } finally { restoreFakes(); }
});

test('mail_messages (list) returns the same remedy on a machine with no Google account', async () => {
  installFakes(okFetch);
  try {
    const { getMailMessages } = require('../tools/local-tools');

    const r = await getMailMessages({ hours_back: 48 });

    assert.equal(r.remedy.code, 'share_off');
    assert.match(r.error, /Host B/);
    assert.match(r.error, /Machines page/);
    assert.equal(r.count, 0);
    assert.deepEqual(r.messages, []);
    assert.ok(!/no longer supported/.test(r.error));
    assert.deepEqual(calls, []);
  } finally { restoreFakes(); }
});

test('mail_send returns the remedy and never runs the AppleScript send', async () => {
  installFakes(okFetch);
  try {
    const { sendMail } = require('../tools/local-tools');

    const r = await sendMail({ to: 'person@example.com', subject: 'Hi', body: 'Hello' });

    assert.equal(r.sent, false);
    assert.equal(r.remedy.code, 'share_off');
    assert.match(r.error, /Host B/);
    assert.match(r.error, /Machines page/);
    assert.equal(r.fallback_required, true);
    assert.equal(r.needs_clarification, false);
    assert.deepEqual(calls, [], 'mail_send must not call runAppleScript/execFile');
  } finally { restoreFakes(); }
});

test('mail_read returns the remedy on a machine with no Google account', async () => {
  installFakes(okFetch);
  try {
    const { readMailMessage } = require('../tools/local-tools');

    const r = await readMailMessage({ message_id: 'gmail:someone@example.com:msg-1' });

    assert.equal(r.remedy.code, 'share_off');
    assert.match(r.error, /Host B/);
    assert.match(r.error, /Machines page/);
    assert.ok(!/no longer supported/.test(r.error));
    assert.deepEqual(calls, []);
  } finally { restoreFakes(); }
});

test('mail_reply returns the remedy on a machine with no Google account', async () => {
  installFakes(okFetch);
  try {
    const { sendMailReply } = require('../tools/local-tools');

    const r = await sendMailReply({ message_id: 'gmail:someone@example.com:msg-1', body: 'ok' });

    assert.equal(r.sent, false);
    assert.equal(r.remedy.code, 'share_off');
    assert.match(r.error, /Host B/);
    assert.match(r.error, /Machines page/);
    assert.equal(r.needs_clarification, false);
    assert.deepEqual(calls, []);
  } finally { restoreFakes(); }
});

test('CTM unreachable → pool_unknown remedy, and no throw', async () => {
  installFakes(refuseFetch);
  try {
    const { searchMail, sendMail } = require('../tools/local-tools');

    const search = await searchMail({ query: 'garden' });
    assert.equal(search.remedy.code, 'pool_unknown');
    assert.equal(search.remedy.owner_action, 'connect_google');
    assert.match(search.error, /Open the Machines page, Google accounts/);
    assert.equal(search.needs_clarification, false);
    assert.equal(search.fallback_required, true);

    const send = await sendMail({ to: 'person@example.com', subject: 'Hi', body: 'Hello' });
    assert.equal(send.sent, false);
    assert.equal(send.remedy.code, 'pool_unknown');
    assert.deepEqual(calls, [], 'a failed pool read must not fall back to AppleScript');
  } finally { restoreFakes(); }
});

test('an explicit source:"macos" keeps the macOS-Mail text (path unchanged)', async () => {
  installFakes(okFetch);
  try {
    const { getMailMessages } = require('../tools/local-tools');

    const r = await getMailMessages({ source: 'macos', limit: 1 });

    assert.match(r.error, /macOS Mail reading is no longer supported/);
    assert.equal(r.remedy, undefined);
    assert.deepEqual(calls, []);
  } finally { restoreFakes(); }
});

test('an explicit provider:"macos" keeps the macOS-Mail text too', async () => {
  installFakes(okFetch);
  try {
    const { searchMail } = require('../tools/local-tools');

    const r = await searchMail({ provider: 'macos', query: 'garden' });

    assert.match(r.error, /macOS Mail reading is no longer supported/);
    assert.equal(r.remedy, undefined);
    assert.deepEqual(calls, []);
  } finally { restoreFakes(); }
});

test('a query-less mail_search still asks for a query (input guard runs before the account check)', async () => {
  installFakes(okFetch);
  try {
    const { searchMail } = require('../tools/local-tools');

    const r = await searchMail({});

    assert.match(r.error, /Provide query, subject, or sender/);
    assert.equal(r.remedy, undefined);
    assert.deepEqual(calls, []);
  } finally { restoreFakes(); }
});

test('a share switch already on reads share_pending, not share_off', async () => {
  const poolOn = {
    groups: [{
      groupId: 'google', label: 'Google accounts', shared: true, items: [],
      machines: [
        { instanceId: 'host-a', displayName: '', state: 'no_account', code: '', detail: '', ownAccounts: { google: 0, googleReauth: 0 } },
        { instanceId: 'host-b', displayName: 'Host B', state: 'own_account', code: '', detail: '', ownAccounts: { google: 2, googleReauth: 0 } },
      ],
    }],
    machineOnly: [],
  };
  installFakes(async () => ({ json: async () => poolOn }));
  try {
    const { searchMail } = require('../tools/local-tools');

    const r = await searchMail({ query: 'garden' });

    assert.equal(r.remedy.code, 'share_pending');
    assert.equal(r.remedy.owner_action, 'none');
    assert.match(r.error, /has not received the account yet/);
  } finally { restoreFakes(); }
});

test('noLocalGoogleAccountResult: caller-supplied emailCopy quotes its newest_at', async () => {
  const { noLocalGoogleAccountResult } = require('../runtime/gmail-remedy');

  const r = await noLocalGoogleAccountResult('mail_search', { count: 0 }, {
    fetchStatus: async () => POOL_STATUS,
    emailCopy: { source: 'email', newest_at: '2026-12-01T01:56:00.000Z' },
  });

  assert.equal(r.remedy.code, 'share_off');
  assert.equal(r.remedy.fallback.newest_at, '2026-12-01T01:56:00.000Z');
  assert.match(r.error, /\(newest message 2026-12-01T01:56:00\.000Z\)\.$/);
  assert.equal(r.count, 0);
});

test('noLocalGoogleAccountResult failure path: fetchStatus resolves junk → pool_unknown, no throw', async () => {
  const { noLocalGoogleAccountResult } = require('../runtime/gmail-remedy');

  const r = await noLocalGoogleAccountResult('mail_send', { sent: false }, {
    fetchStatus: async () => 'not-a-pool-object',
  });

  assert.equal(r.remedy.code, 'pool_unknown');
  assert.equal(r.sent, false);
  assert.equal(r.needs_clarification, false);
  assert.equal(r.fallback_required, true);
});

test('noLocalGoogleAccountResult failure path: fetchStatus rejects → pool_unknown, no throw', async () => {
  const { noLocalGoogleAccountResult } = require('../runtime/gmail-remedy');

  const r = await noLocalGoogleAccountResult('mail_search', { count: 0 }, {
    fetchStatus: async () => { throw new Error('ECONNREFUSED'); },
  });

  assert.equal(r.remedy.code, 'pool_unknown');
  assert.equal(r.remedy.fallback.newest_at, null);
  assert.match(r.error, /Until then I can search Memda's copy of your email\.$/);
});

test('the raw tool result never carries the remedy when Gmail is configured', async () => {
  // Guard against a false positive: with a usable account configured the remedy branch is not
  // reached at all (the result is the Gmail REST shape). This pins the zero-configured condition.
  installFakes(okFetch);
  try {
    require.cache[setupPath].exports.listAccounts = () => ([{
      email: 'dev@example.com', accountKind: 'work', profileId: 'system',
      profileLabel: 'Generic gws', hasAccessToken: true, hasRefreshToken: true, reauthRequired: false,
    }]);
    global.fetch = async () => { throw new Error('the pool must not be read when an account exists'); };
    const { searchMail } = require('../tools/local-tools');
    // A configured account makes _tryGwsMailSearch hit the network via https; stub it to fail so
    // the test stays offline — the point is only that the remedy branch is not taken.
    const https = require('https');
    const original = https.request;
    https.request = (url, opts, cb) => {
      const req = new (require('events').EventEmitter)();
      req.setTimeout = () => req;
      req.write = () => true;
      req.destroy = () => req;
      req.end = () => process.nextTick(() => {
        const res = new (require('events').EventEmitter)();
        res.statusCode = 500;
        res.headers = { 'content-type': 'application/json' };
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ error: { message: 'offline' } })));
        res.emit('end');
      });
      return req;
    };
    try {
      const r = await searchMail({ query: 'garden' });
      assert.equal(r.remedy, undefined, 'a configured account must not produce a remedy');
    } finally { https.request = original; }
  } finally { restoreFakes(); }
});

// ── The MCP Gmail read tools (runtime/mcp-mail-tools.js) ───────────────────────────────────
//
// The MCP tools are a thin MCP shape over the SAME local paths above: searchMail / readMailMessage
// over Gmail REST. With a usable account (stubbed REST) they return messages. With no
// account they return ok:false + the remedy code + owner_step == the SAME text memda_live_capabilities
// gives. Fixtures carry placeholder addresses only; never an owner address.

function configureAccounts(accounts) {
  require.cache[setupPath] = {
    id: setupPath, filename: setupPath, loaded: true,
    exports: { listAccounts: () => accounts, getCredentials: async () => ({ access_token: 'fixture-token' }) },
  };
  delete require.cache[localToolsPath];
  delete require.cache[mailToolsPath];
}

// A Gmail REST stub (https.request): a list call returns {messages:[...]}, a message call returns one
// message payload. `route(url)` decides, so a test can shape either. Placeholder addresses only.
function installRestStub(route) {
  const https = require('https');
  const original = https.request;
  https.request = (target, opts, cb) => {
    const url = new URL(String(target));
    const req = new (require('events').EventEmitter)();
    req.setTimeout = () => req;
    req.write = () => true;
    req.destroy = () => req;
    req.end = () => process.nextTick(() => {
      const body = route(url) || {};
      const res = new (require('events').EventEmitter)();
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      cb(res);
      res.emit('data', Buffer.from(JSON.stringify(body)));
      res.emit('end');
    });
    return req;
  };
  return { restore: () => { https.request = original; } };
}

function gmailRoute(url) {
  if (/\/messages\/[^/]+$/.test(url.pathname)) {
    const id = url.pathname.split('/').pop();
    return {
      id, threadId: `t-${id}`, labelIds: ['INBOX'], snippet: `snippet for ${id}`,
      payload: { headers: [
        { name: 'From', value: 'Sender Name <sender@example.com>' },
        { name: 'Subject', value: `Subject for ${id}` },
        { name: 'Date', value: 'Mon, 01 Dec 2026 10:00:00 +0000' },
      ] },
    };
  }
  return { messages: [{ id: 'm1' }] };
}

test('memda_mail_search returns messages (stubbed Gmail REST) and account_kind "work"', async () => {
  configureAccounts([{ email: 'owner@example.com', accountKind: 'work', profileId: 'system', profileLabel: 'Work', hasAccessToken: true, hasRefreshToken: true, reauthRequired: false }]);
  const rest = installRestStub(gmailRoute);
  try {
    const { mailSearch } = require('../runtime/mcp-mail-tools');
    const r = await mailSearch({ query: 'garden', account: 'work', max_results: 5 });

    assert.equal(r.ok, true);
    assert.equal(r.account_kind, 'work');
    assert.equal(r.messages.length, 1);
    assert.equal(r.messages[0].id, 'm1');
    assert.equal(r.messages[0].threadId, 't-m1');
    assert.equal(r.messages[0].subject, 'Subject for m1');
    assert.match(r.messages[0].from, /sender@example\.com/);
    assert.equal(r.messages[0].date, '2026-12-01T10:00:00.000Z');
    // Privacy: the configured OWNER account address never appears in the MCP result.
    assert.doesNotMatch(JSON.stringify(r), /owner@example\.com/);
  } finally { rest.restore(); }
});

test('account "personal" resolves to the consumer-domain account', async () => {
  configureAccounts([{ email: PERSONAL_PLACEHOLDER, accountKind: 'personal', profileId: 'system', profileLabel: 'Personal', hasAccessToken: true, hasRefreshToken: true, reauthRequired: false }]);
  const rest = installRestStub(gmailRoute);
  try {
    const { mailSearch } = require('../runtime/mcp-mail-tools');
    const r = await mailSearch({ query: 'x', account: 'personal' });
    assert.equal(r.ok, true);
    assert.equal(r.account_kind, 'personal');
    assert.equal(r.messages.length, 1);
  } finally { rest.restore(); }
});

test('memda_mail_read returns the message with its body text', async () => {
  configureAccounts([{ email: 'owner@example.com', accountKind: 'work', profileId: 'system', profileLabel: 'Work', hasAccessToken: true, hasRefreshToken: true, reauthRequired: false }]);
  const rest = installRestStub((url) => (/\/messages\/[^/]+$/.test(url.pathname)
    ? {
      id: 'm1', threadId: 't1', labelIds: ['INBOX'], snippet: 'snip',
      payload: {
        mimeType: 'text/plain',
        body: { data: Buffer.from('Hello body').toString('base64url') },
        headers: [
          { name: 'From', value: 'a@example.com' },
          { name: 'Subject', value: 'Hi' },
          { name: 'Date', value: 'Mon, 01 Dec 2026 10:00:00 +0000' },
        ],
      },
    }
    : { messages: [] }));
  try {
    const { mailRead } = require('../runtime/mcp-mail-tools');
    const r = await mailRead({ id: 'm1' });
    assert.equal(r.ok, true);
    assert.equal(r.message.subject, 'Hi');
    assert.equal(r.message.body, 'Hello body');
    assert.equal(r.message.threadId, 't1');
  } finally { rest.restore(); }
});

test('with no local Google account the MCP tools return ok:false + the SAME remedy text memda_live_capabilities gives', async () => {
  installFakes(okFetch); // listAccounts: () => [] — the no-local-account machine
  try {
    delete require.cache[mailToolsPath];
    const { mailSearch, mailRead } = require('../runtime/mcp-mail-tools');

    const search = await mailSearch({ query: 'garden' });
    assert.equal(search.ok, false);
    assert.equal(search.fallback.source, 'memda-email-copy');
    assert.match(search.owner_step, /Host B/);
    assert.match(search.owner_step, /Machines page/);

    // The capabilities report attaches the SAME remedy for the same pool payload.
    const { getLiveCapabilities } = require('../runtime/live-capabilities');
    const { attachGmailRemedy } = require('../runtime/gmail-remedy');
    const caps = await attachGmailRemedy(getLiveCapabilities({
      now: () => '2026-12-02T00:00:00.000Z',
      platform: 'linux',
      getConnection: () => ({ state: 'disabled' }),
      gwsSetup: { isGwsInstalled: () => false, getClientCredentials: () => null, getGwsProfiles: () => [], listAccounts: () => [] },
    }), { fetchStatus: async () => POOL_STATUS });

    assert.equal(search.code, caps.capabilities.gmail.remedy.code);
    assert.equal(search.owner_step, caps.capabilities.gmail.remedy.text, 'the MCP owner_step is the capabilities text, verbatim');

    const read = await mailRead({ id: 'gmail:someone@example.com:msg-1' });
    assert.equal(read.ok, false);
    assert.equal(read.code, caps.capabilities.gmail.remedy.code);
    assert.equal(read.owner_step, caps.capabilities.gmail.remedy.text);
  } finally { restoreFakes(); }
});
