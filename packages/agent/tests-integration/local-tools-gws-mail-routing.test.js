'use strict';

const { after, afterEach, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert');
const childProcess = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');

const localToolsPath = require.resolve('../tools/local-tools');
const setupPath = require.resolve('../skills/_bundled/gws-workspace/setup');

const defaultAccounts = [
  {
    email: 'dev@example.com',
    accountKind: 'work',
    profileId: 'helper-work',
    profileLabel: 'Work helper',
    hasAccessToken: true,
    hasRefreshToken: true,
    reauthRequired: false,
  },
  {
    email: 'personal@example.net',
    accountKind: 'personal',
    profileId: 'system',
    profileLabel: 'Generic gws',
    hasAccessToken: true,
    hasRefreshToken: true,
    reauthRequired: false,
  },
];

let originalExecFile;
let originalHttpsRequest;
let originalSetupCache;
let originalLocalToolsCache;
let calls;
let accounts;
let tmpDir;
let brain;

function gmailMessage(id, accountEmail) {
  return {
    id,
    threadId: `thread-${id}`,
    labelIds: ['INBOX'],
    snippet: `snippet ${accountEmail}`,
    payload: {
      headers: [
        { name: 'From', value: 'sender@example.com' },
        { name: 'To', value: accountEmail },
        { name: 'Subject', value: `Subject ${id}` },
        { name: 'Date', value: 'Tue, 05 May 2026 12:00:00 -0700' },
      ],
    },
  };
}

function installFakes() {
  calls = [];
  accounts = defaultAccounts.map(a => ({ ...a }));
  originalExecFile = childProcess.execFile;
  originalHttpsRequest = https.request;
  originalSetupCache = require.cache[setupPath];
  originalLocalToolsCache = require.cache[localToolsPath];
  delete require.cache[localToolsPath];
  // Mail now reaches Google over HTTPS, so the setup module only needs to
  // supply the account list and a token — there is no gws binary to resolve.
  require.cache[setupPath] = {
    id: setupPath,
    filename: setupPath,
    loaded: true,
    exports: {
      listAccounts: () => accounts,
      getCredentials: async email => ({ access_token: `token:${email}` }),
    },
  };
  // Any execFile is unexpected on the mail path now; record it so tests can prove
  // no shell-out (and no osascript fallback) happened.
  const fakeExecFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    calls.push({ kind: 'execFile', file, args, env: opts && opts.env });
    return cb(new Error(`unexpected execFile: ${file}`), '', '');
  };
  fakeExecFile[promisify.custom] = (file, args, opts = {}) => new Promise((resolve, reject) => {
    fakeExecFile(file, args, opts, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout, stderr });
    });
  });
  childProcess.execFile = fakeExecFile;

  https.request = (url, opts, cb) => {
    const req = new EventEmitter();
    const chunks = [];
    req.setTimeout = () => req;
    req.write = (chunk) => { chunks.push(Buffer.from(chunk)); return true; };
    req.destroy = (err) => { if (err) process.nextTick(() => req.emit('error', err)); return req; };
    req.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      process.nextTick(() => {
        const parsed = new URL(String(url));
        const email = String((opts.headers || {}).Authorization || '').replace(/^Bearer token:/, '');
        calls.push({
          kind: 'https',
          method: opts.method || 'GET',
          url: parsed.toString(),
          pathname: parsed.pathname,
          searchParams: parsed.searchParams,
          headers: opts.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const res = new EventEmitter();
        const respond = (status, payload) => {
          res.statusCode = status;
          res.headers = { 'content-type': 'application/json' };
          cb(res);
          res.emit('data', Buffer.from(payload));
          res.emit('end');
        };
        const q = parsed.searchParams.get('q') || '';
        if (parsed.pathname === '/gmail/v1/users/me/messages') {
          if (q.includes('fail-gws')) return respond(500, JSON.stringify({ error: { message: `gws failure for ${email}` } }));
          if (q.includes('missing-personal')) return respond(200, JSON.stringify({ messages: [] }));
          return respond(200, JSON.stringify({ messages: [{ id: `msg-${email}` }] }));
        }
        if (parsed.pathname.startsWith('/gmail/v1/users/me/messages/')) {
          const id = decodeURIComponent(parsed.pathname.split('/').pop());
          return respond(200, JSON.stringify(gmailMessage(id, email)));
        }
        return respond(404, JSON.stringify({ error: { message: `unhandled ${parsed.pathname}` } }));
      });
    };
    return req;
  };
}

function loadTools() {
  return require('../tools/local-tools');
}

function serviceAlerts() {
  return require('../skills/skill-planner').getServiceAlerts();
}

function listCalls() {
  return calls.filter(c => c.kind === 'https' && c.method === 'GET' && c.pathname === '/gmail/v1/users/me/messages');
}

function restoreFakes() {
  childProcess.execFile = originalExecFile;
  https.request = originalHttpsRequest;
  if (originalSetupCache) require.cache[setupPath] = originalSetupCache;
  else delete require.cache[setupPath];
  if (originalLocalToolsCache) require.cache[localToolsPath] = originalLocalToolsCache;
  else delete require.cache[localToolsPath];
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-local-tools-gws-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));
});

after(() => {
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
  installFakes();
  brain.setKv('service_alerts', JSON.stringify([]));
});
afterEach(restoreFakes);

describe('local mail tools prefer Google Workspace Gmail', () => {
  it('searches configured work Gmail through REST before macOS Mail', async () => {
    const { searchMail } = loadTools();

    const result = await searchMail({ query: 'garden', account: 'work', days_back: 7, limit: 1 });

    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.messages[0].account, 'dev@example.com');
    const listCall = calls.find(c => c.kind === 'https' && c.pathname === '/gmail/v1/users/me/messages');
    assert.ok(listCall, 'expected a REST messages.list call');
    assert.match(listCall.searchParams.get('q'), /garden/);
    assert.match(listCall.searchParams.get('q'), /newer_than:7d/);
    assert.ok(!calls.some(c => c.kind === 'execFile'));
  });

  it('reads recent messages from all configured Gmail accounts by default', async () => {
    const { getMailMessages } = loadTools();

    const result = await getMailMessages({ limit: 10 });

    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.deepStrictEqual(result.accounts.sort(), accounts.map(a => a.email).sort());
    assert.strictEqual(result.count, 2);
    assert.ok(!calls.some(c => c.kind === 'execFile'));
  });

  it('searches all usable Gmail accounts by default', async () => {
    const { searchMail } = loadTools();

    const result = await searchMail({ query: 'garden', days_back: 7, limit: 10 });

    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.deepStrictEqual(result.accounts.sort(), accounts.map(a => a.email).sort());
    assert.strictEqual(result.count, 2);
    assert.strictEqual(listCalls().length, 2);
    assert.ok(!calls.some(c => c.kind === 'execFile'));
  });

  it('reports unavailable configured Gmail accounts when search has no matches', async () => {
    accounts.push({
      email: 'paused@example.org',
      accountKind: 'personal',
      profileId: 'system',
      profileLabel: 'Personal Gmail',
      hasAccessToken: false,
      hasRefreshToken: true,
      reauthRequired: true,
    });
    const { searchMail } = loadTools();

    const result = await searchMail({ query: 'missing-personal', days_back: 90, limit: 10 });

    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.deepStrictEqual(result.accounts.sort(), defaultAccounts.map(a => a.email).sort());
    assert.strictEqual(result.count, 0);
    assert.strictEqual(result.needs_clarification, true);
    assert.match(result.account_scope_warning, /paused@example\.org/);
    assert.ok(result.retry_hints.some(h => /unavailable account/i.test(h)));
    assert.deepStrictEqual(result.unavailable_accounts.map(a => a.email), ['paused@example.org']);
    const alert = serviceAlerts().find(a => a.action === 'gws_reauth' && a.account_email === 'paused@example.org');
    assert.ok(alert, 'reauth-required unavailable account should create a service alert');
    assert.strictEqual(alert.profile_id, 'system');
    assert.strictEqual(alert.type, 'auth_expired');
    assert.strictEqual(listCalls().length, 2);
    assert.ok(!calls.some(c => c.kind === 'execFile'));
  });

  it('returns an actionable error when a requested Gmail account needs reauth', async () => {
    accounts = [{
      email: 'personal@example.net',
      accountKind: 'personal',
      profileId: 'system',
      profileLabel: 'Personal Gmail',
      hasAccessToken: false,
      hasRefreshToken: true,
      reauthRequired: true,
    }];
    const { searchMail } = loadTools();

    const result = await searchMail({ query: 'tree assessment', account: 'personal@example.net', days_back: 365 });

    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.strictEqual(result.count, 0);
    assert.match(result.error, /No usable Google Workspace Gmail account/);
    assert.match(result.error, /reauth_required/);
    assert.strictEqual(result.needs_clarification, true);
    assert.deepStrictEqual(result.accounts, []);
    assert.deepStrictEqual(result.unavailable_accounts.map(a => a.email), ['personal@example.net']);
    const alert = serviceAlerts().find(a => a.action === 'gws_reauth' && a.account_email === 'personal@example.net');
    assert.ok(alert, 'requested reauth-required account should create a service alert');
    assert.match(alert.message, /personal@example\.net/);
    assert.strictEqual(calls.length, 0);
  });

  it('dedupes reauth service alerts per Google account', async () => {
    accounts.push({
      email: 'paused@example.org',
      accountKind: 'personal',
      profileId: 'system',
      profileLabel: 'Personal Gmail',
      hasAccessToken: false,
      hasRefreshToken: true,
      reauthRequired: true,
    });
    const { searchMail } = loadTools();

    await searchMail({ query: 'missing-personal', days_back: 90, limit: 10 });
    await searchMail({ query: 'missing-personal', days_back: 90, limit: 10 });

    const alerts = serviceAlerts().filter(a => a.action === 'gws_reauth' && a.account_email === 'paused@example.org');
    assert.strictEqual(alerts.length, 1);
  });

  it('clears stale reauth service alerts once a Google account is usable', async () => {
    const planner = require('../skills/skill-planner');
    planner.addServiceAlert({
      service: 'google_workspace:system:personal@example.net',
      type: 'auth_expired',
      action: 'gws_reauth',
      account_email: 'personal@example.net',
      message: 'old alert',
    });
    const { searchMail } = loadTools();

    await searchMail({ query: 'garden', account: 'personal@example.net', days_back: 7, limit: 1 });

    const alerts = serviceAlerts().filter(a => a.action === 'gws_reauth' && a.account_email === 'personal@example.net');
    assert.strictEqual(alerts.length, 0);
  });

  it('does not guess sender when multiple Gmail accounts are configured', async () => {
    const { sendMail } = loadTools();

    const result = await sendMail({ to: 'person@example.com', subject: 'Hi', body: 'Hello' });

    assert.strictEqual(result.sent, false);
    assert.match(result.error, /Multiple Google mail accounts/);
    assert.strictEqual(calls.length, 0);
  });

  it('does not silently fall back to macOS Mail after a configured Gmail failure', async () => {
    const { searchMail } = loadTools();

    const result = await searchMail({ query: 'fail-gws', account: 'work', days_back: 7, limit: 1 });

    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.strictEqual(result.count, 0);
    assert.match(result.error, /Google Workspace Gmail failed/);
    assert.ok(calls.some(c => c.kind === 'https' && c.pathname === '/gmail/v1/users/me/messages'));
    assert.ok(!calls.some(c => c.kind === 'execFile'));
  });

  it('preserves account scope when Gmail API fails', async () => {
    accounts.push({
      email: 'paused@example.org',
      accountKind: 'personal',
      profileId: 'system',
      profileLabel: 'Personal Gmail',
      hasAccessToken: false,
      hasRefreshToken: true,
      reauthRequired: true,
    });
    const { searchMail } = loadTools();

    const result = await searchMail({ query: 'fail-gws', days_back: 7, limit: 1 });

    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.strictEqual(result.count, 0);
    assert.match(result.error, /Google Workspace Gmail failed/);
    assert.strictEqual(result.needs_clarification, true);
    assert.match(result.account_scope_warning, /paused@example\.org/);
    assert.deepStrictEqual(result.accounts.sort(), defaultAccounts.map(a => a.email).sort());
    assert.deepStrictEqual(result.unavailable_accounts.map(a => a.email), ['paused@example.org']);
    assert.ok(!calls.some(c => c.kind === 'execFile'));
  });

  it('rejects explicit macOS Mail source without touching Mail.app', async () => {
    const { getMailMessages } = loadTools();

    const result = await getMailMessages({ source: 'macos', limit: 1 });

    assert.strictEqual(result.count, 0);
    assert.match(result.error, /macOS Mail reading is no longer supported/);
    assert.ok(!calls.some(c => c.kind === 'execFile'));
    assert.strictEqual(calls.length, 0);
  });
});

// ── AppleScript string literals: every interpolated value escapes `\` before `"`, so an
// input that tries to end the literal (`x\" & (do shell script …) & \"`) stays one
// literal. osascript is the stub above: nothing is executed.
const HOSTILE = 'x\\" & (do shell script "touch /tmp/p") & \\"';
const HOSTILE_ESCAPED = 'x\\\\\\" & (do shell script \\"touch /tmp/p\\") & \\\\\\"';

function codeOutsideLiterals(script) {
  let out = '';
  let inString = false;
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i];
    if (inString) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    out += ch;
  }
  assert.strictEqual(inString, false, 'every string literal is closed');
  return out;
}

function osascriptScripts() {
  return calls.filter((call) => call.file === 'osascript').map((call) => call.args[call.args.indexOf('-e') + 1]);
}

describe('AppleScript literals escape backslashes before quotes', () => {
  it('the shared escaper turns the hostile input into one literal body', () => {
    const { escapeAppleScriptString } = require('../lib/applescript-string');
    assert.strictEqual(escapeAppleScriptString(HOSTILE), HOSTILE_ESCAPED);
    assert.strictEqual(escapeAppleScriptString('a\\b"c'), 'a\\\\b\\"c');
  });

  it('sendNotification keeps message, title and subtitle inside their literals', async () => {
    const previous = process.env.MEMDA_NOTIFICATIONS;
    delete process.env.MEMDA_NOTIFICATIONS;
    try {
      // The execFile stub above records the osascript call and then rejects by design (it
      // proves the mail path shells out to nothing); the script is already in `calls`.
      await loadTools().sendNotification(HOSTILE, HOSTILE, { subtitle: HOSTILE, sound: 'default' }).catch(() => {});
    } finally {
      if (previous === undefined) delete process.env.MEMDA_NOTIFICATIONS;
      else process.env.MEMDA_NOTIFICATIONS = previous;
    }
    const scripts = osascriptScripts();
    assert.strictEqual(scripts.length, 1);
    assert.strictEqual(
      scripts[0],
      `display notification "${HOSTILE_ESCAPED}" with title "${HOSTILE_ESCAPED}" subtitle "${HOSTILE_ESCAPED}" sound name "default"`,
    );
    assert.doesNotMatch(codeOutsideLiterals(scripts[0]), /do shell script/);
  });

  it('createReminder keeps list, title and notes inside their literals', async () => {
    await loadTools().createReminder({ title: HOSTILE, notes: HOSTILE, list: HOSTILE }).catch(() => {});
    const scripts = osascriptScripts();
    assert.strictEqual(scripts.length, 1);
    assert.ok(scripts[0].includes(`tell list "${HOSTILE_ESCAPED}"`), scripts[0]);
    assert.ok(scripts[0].includes(`{name:"${HOSTILE_ESCAPED}", body:"${HOSTILE_ESCAPED}"}`), scripts[0]);
    assert.doesNotMatch(codeOutsideLiterals(scripts[0]), /do shell script/);
  });

  it('sendMail (macOS Mail path) keeps addresses, account, subject and body inside their literals', async () => {
    accounts = [];
    // source:"macos" is what selects the Mail.app send path now (a Gmail account is tried
    // first otherwise); the execFile stub records the osascript call and rejects by design.
    await loadTools().sendMail({
      to: [HOSTILE], cc: HOSTILE, bcc: HOSTILE, account: HOSTILE, source: 'macos', subject: HOSTILE, body: `${HOSTILE}\nsecond line`,
    }).catch(() => {});
    const scripts = osascriptScripts();
    assert.strictEqual(scripts.length, 1, 'the macOS Mail script ran once');
    const script = scripts[0];
    assert.ok(script.includes(`{subject:"${HOSTILE_ESCAPED}", content:"${HOSTILE_ESCAPED}\\nsecond line", sender:"${HOSTILE_ESCAPED}", visible:false}`), script);
    for (const kind of ['to', 'cc', 'bcc']) {
      assert.ok(script.includes(`make new ${kind} recipient at end of ${kind} recipients with properties {address:"${HOSTILE_ESCAPED}"}`), kind);
    }
    assert.doesNotMatch(codeOutsideLiterals(script), /do shell script/);
  });
});
