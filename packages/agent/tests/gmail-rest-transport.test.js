'use strict';

// Gmail and Calendar tool calls must go straight to Google REST over HTTPS,
// never through a local `gws` binary. This file runs with PATH pointed at an
// empty directory and stubs `https.request`, so every assertion below fails if a
// call site still shells out to the CLI (ENOENT on a box with no `gws`).

const { after, afterEach, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');

const localToolsPath = require.resolve('../tools/local-tools');
const setupPath = require.resolve('../skills/_bundled/gws-workspace/setup');

const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1';
const CALENDAR_BASE = 'https://www.googleapis.com/calendar/v3';

const accounts = [{
  email: 'user@example.test',
  accountKind: 'work',
  profileId: 'helper-work',
  profileLabel: 'Work helper',
  hasAccessToken: true,
  hasRefreshToken: true,
  reauthRequired: false,
}];

let emptyPathDir;
let originalPath;
let originalHttpsRequest;
let originalSetupCache;
let originalLocalToolsCache;
let requests;

function b64urlDecode(value) {
  return Buffer.from(String(value).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function gmailMessage(id = 'msg-1') {
  return {
    id,
    threadId: `thread-${id}`,
    labelIds: ['INBOX'],
    snippet: 'snippet',
    payload: {
      headers: [
        { name: 'From', value: 'Test Sender <sender@example.test>' },
        { name: 'To', value: 'user@example.test' },
        { name: 'Cc', value: 'assistant@example.test' },
        { name: 'Subject', value: 'Tree assessment' },
        { name: 'Date', value: 'Tue, 05 May 2026 12:00:00 -0700' },
        { name: 'Message-ID', value: '<source-message@example.test>' },
        { name: 'References', value: '<root-message@example.test>' },
      ],
      parts: [{ partId: '0', mimeType: 'text/plain', body: { data: Buffer.from('Body text').toString('base64url') } }],
    },
  };
}

function respond(res, statusCode, body, contentType = 'application/json') {
  res.statusCode = statusCode;
  res.headers = { 'content-type': contentType };
  res.emit('data', Buffer.from(body));
  res.emit('end');
}

function installFakes() {
  requests = [];
  originalPath = process.env.PATH;
  process.env.PATH = emptyPathDir;

  originalHttpsRequest = https.request;
  originalSetupCache = require.cache[setupPath];
  originalLocalToolsCache = require.cache[localToolsPath];
  delete require.cache[localToolsPath];
  // Minimal setup surface: a token source and the account list. No getGwsBinary —
  // a binary path is exactly what the REST path removes.
  require.cache[setupPath] = {
    id: setupPath,
    filename: setupPath,
    loaded: true,
    exports: {
      listAccounts: () => accounts,
      getCredentials: async () => ({ access_token: 'fake-token-abc123' }),
    },
  };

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
        requests.push({
          method: opts.method || 'GET',
          url: parsed.toString(),
          pathname: parsed.pathname,
          searchParams: parsed.searchParams,
          headers: opts.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const res = new EventEmitter();
        cb(res);
        const key = `${opts.method || 'GET'} ${parsed.pathname}`;
        switch (key) {
          case 'GET /gmail/v1/users/me/messages':
            return respond(res, 200, JSON.stringify({ messages: [{ id: 'msg-1' }], resultSizeEstimate: 1 }));
          case 'GET /gmail/v1/users/me/messages/msg-1':
            return respond(res, 200, JSON.stringify(gmailMessage()));
          case 'POST /gmail/v1/users/me/messages/send':
            return respond(res, 200, JSON.stringify({ id: 'sent-1', threadId: 'thread-msg-1', labelIds: ['SENT'] }));
          case 'GET /gmail/v1/users/me/messages/forbidden':
            return respond(res, 401, JSON.stringify({ error: { message: 'Invalid Credentials' } }));
          case 'GET /calendar/v3/users/me/calendarList':
            return respond(res, 200, JSON.stringify({
              items: [{ id: 'primary', summary: 'Personal', primary: true, accessRole: 'owner' }],
            }));
          case 'POST /calendar/v3/calendars/primary/events':
            return respond(res, 200, JSON.stringify({
              id: 'event-1',
              iCalUID: 'uid-1',
              htmlLink: 'https://calendar.google.com/event?eid=event-1',
              summary: 'Tree treatment',
            }));
          case 'GET /calendar/v3/calendars/primary/events/event-1':
            return respond(res, 200, JSON.stringify({
              id: 'event-1',
              summary: 'Tree treatment',
              htmlLink: 'https://calendar.google.com/event?eid=event-1',
            }));
          default:
            return respond(res, 404, JSON.stringify({ error: { message: `unhandled ${key}` } }));
        }
      });
    };
    return req;
  };
}

function restoreFakes() {
  https.request = originalHttpsRequest;
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalSetupCache) require.cache[setupPath] = originalSetupCache;
  else delete require.cache[setupPath];
  if (originalLocalToolsCache) require.cache[localToolsPath] = originalLocalToolsCache;
  else delete require.cache[localToolsPath];
}

function loadTools() {
  return require('../tools/local-tools');
}

before(() => {
  emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-empty-path-'));
});

after(() => {
  try { fs.rmSync(emptyPathDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

beforeEach(installFakes);
afterEach(restoreFakes);

describe('Gmail and Calendar calls use Google REST, not the gws binary', () => {
  it('mail_search issues GET users.messages.list then messages.get', async () => {
    const { searchMail } = loadTools();

    const result = await searchMail({ query: 'garden', days_back: 7, limit: 5 });

    assert.ok(requests.length > 0, 'expected HTTPS requests, not a gws exec (PATH is empty)');
    const list = requests.find(r => r.method === 'GET' && r.pathname === '/gmail/v1/users/me/messages');
    assert.ok(list, 'expected GET /gmail/v1/users/me/messages');
    assert.strictEqual(list.url.startsWith(`${GMAIL_BASE}/users/me/messages`), true);
    assert.match(list.searchParams.get('q'), /garden/);
    assert.strictEqual(list.searchParams.get('maxResults'), '5');
    assert.strictEqual(list.headers.Authorization, 'Bearer fake-token-abc123');
    const get = requests.find(r => r.method === 'GET' && r.pathname === '/gmail/v1/users/me/messages/msg-1');
    assert.ok(get, 'expected GET /gmail/v1/users/me/messages/msg-1');
    assert.strictEqual(get.searchParams.get('format'), 'metadata');
    assert.strictEqual(result.mail_provider, 'google_workspace');
    assert.strictEqual(result.count, 1);
  });

  it('mail_messages issues GET users.messages.list with the mailbox label repeated', async () => {
    const { getMailMessages } = loadTools();

    const result = await getMailMessages({ mailbox: 'inbox', limit: 10 });

    assert.ok(requests.length > 0, 'expected HTTPS requests, not a gws exec');
    const list = requests.find(r => r.method === 'GET' && r.pathname === '/gmail/v1/users/me/messages');
    assert.ok(list, 'expected GET /gmail/v1/users/me/messages');
    assert.strictEqual(list.searchParams.get('labelIds'), 'INBOX');
    assert.strictEqual(result.mail_provider, 'google_workspace');
  });

  it('mail_send issues POST users.messages.send with a base64url raw message', async () => {
    const { sendMail } = loadTools();

    const result = await sendMail({
      to: 'recipient@example.test',
      cc: 'cc@example.test',
      bcc: 'bcc@example.test',
      subject: 'Ünïcode ☕ subject',
      body: 'Body text with émoji 🚀',
    });

    const send = requests.find(r => r.method === 'POST' && r.pathname === '/gmail/v1/users/me/messages/send');
    assert.ok(send, 'expected POST /gmail/v1/users/me/messages/send');
    assert.strictEqual(send.headers['Content-Type'], 'application/json');
    const body = JSON.parse(send.body);
    assert.ok(body.raw, 'expected a raw MIME message');

    const raw = b64urlDecode(body.raw);
    assert.match(raw, /^From: user@example\.test/m);
    assert.match(raw, /^To: recipient@example\.test/m);
    assert.match(raw, /^Cc: cc@example\.test/m);
    assert.match(raw, /^Bcc: bcc@example\.test/m);
    const subjectHeader = raw.split('\r\n').find(l => l.startsWith('Subject: '));
    assert.match(subjectHeader, /^Subject: =\?UTF-8\?B\?/);
    const encoded = subjectHeader.replace(/^Subject: =\?UTF-8\?B\?/, '').replace(/\?=$/, '');
    assert.strictEqual(Buffer.from(encoded, 'base64').toString('utf8'), 'Ünïcode ☕ subject');
    assert.match(raw, /Body text with émoji 🚀/);
    assert.strictEqual(result.sent, true);
  });

  it('mail_send keeps the recipient display name and case as given', async () => {
    const { sendMail } = loadTools();

    const result = await sendMail({
      to: 'Bob Example <Bob@Example.Test>',
      cc: 'Jöhn Döe <john@example.test>',
      subject: 'Hello',
      body: 'Hi',
    });

    const send = requests.find(r => r.method === 'POST' && r.pathname === '/gmail/v1/users/me/messages/send');
    assert.ok(send, 'expected POST /gmail/v1/users/me/messages/send');
    const raw = b64urlDecode(JSON.parse(send.body).raw);
    // The display name and mixed case survive verbatim — no lowercasing, no dropped name.
    assert.match(raw, /^To: Bob Example <Bob@Example\.Test>$/m);
    // A non-ASCII display name is RFC 2047-encoded, with the address still intact.
    const ccLine = raw.split('\r\n').find(l => l.startsWith('Cc: '));
    assert.match(ccLine, /^Cc: =\?UTF-8\?B\?/);
    assert.match(ccLine, /<john@example\.test>$/);
    const encoded = ccLine.replace(/^Cc: =\?UTF-8\?B\?/, '').replace(/\?= <john@example\.test>$/, '');
    assert.strictEqual(Buffer.from(encoded, 'base64').toString('utf8'), 'Jöhn Döe');
    assert.strictEqual(result.sent, true);
  });

  it('mail_reply dry_run builds the payload but does not POST send', async () => {
    const { sendMailReply } = loadTools();

    const result = await sendMailReply({ message_id: 'gmail:user@example.test:msg-1', body: 'Tuesday at 11 works.', dry_run: true });

    assert.ok(!requests.some(r => r.method === 'POST' && r.pathname === '/gmail/v1/users/me/messages/send'), 'dry_run must not POST a send');
    assert.strictEqual(result.dry_run, true);
    assert.strictEqual(result.sent, false);
    assert.deepStrictEqual(result.to, ['sender@example.test']);
    assert.strictEqual(result.threadId, 'thread-msg-1');
  });

  it('mail_reply POSTs users.messages.send with raw and threadId', async () => {
    const { sendMailReply } = loadTools();

    const result = await sendMailReply({ message_id: 'gmail:user@example.test:msg-1', body: 'Tuesday at 11 works.' });

    const send = requests.find(r => r.method === 'POST' && r.pathname === '/gmail/v1/users/me/messages/send');
    assert.ok(send, 'expected POST /gmail/v1/users/me/messages/send');
    const body = JSON.parse(send.body);
    assert.strictEqual(body.threadId, 'thread-msg-1');
    const raw = b64urlDecode(body.raw);
    assert.match(raw, /^In-Reply-To: <source-message@example\.test>/m);
    assert.strictEqual(result.sent, true);
    assert.strictEqual(result.reply, true);
  });

  it('calendar_list issues GET users.me.calendarList', async () => {
    const { listCalendars } = loadTools();

    const result = await listCalendars({ account: 'user@example.test' });

    const list = requests.find(r => r.method === 'GET' && r.pathname === '/calendar/v3/users/me/calendarList');
    assert.ok(list, 'expected GET /calendar/v3/users/me/calendarList');
    assert.strictEqual(list.url.startsWith(`${CALENDAR_BASE}/users/me/calendarList`), true);
    assert.strictEqual(result.count, 1);
    assert.deepStrictEqual(result.writable_calendars.map(c => c.name), ['Personal']);
  });

  it('calendar_create dry_run makes no events.insert call', async () => {
    const { createCalendarEvent } = loadTools();

    const result = await createCalendarEvent({
      account: 'user@example.test',
      calendar: 'Personal',
      title: 'Tree treatment',
      start_date: 'May 26, 2026 11:00 AM',
      end_date: 'May 26, 2026 11:30 AM',
      dry_run: true,
    });

    assert.ok(!requests.some(r => r.method === 'POST' && r.pathname === '/calendar/v3/calendars/primary/events'), 'dry_run must not POST events.insert');
    assert.strictEqual(result.dry_run, true);
    assert.strictEqual(result.created, false);
    assert.strictEqual(result.validated, true);
  });

  it('calendar_create POSTs events.insert and verifies via events.get', async () => {
    const { createCalendarEvent } = loadTools();

    const result = await createCalendarEvent({
      account: 'user@example.test',
      calendar: 'Personal',
      title: 'Tree treatment',
      start_date: 'May 26, 2026 11:00 AM',
      end_date: 'May 26, 2026 11:30 AM',
      location: '123 Test Ave',
      notes: 'Preventive treatment.',
    });

    const insert = requests.find(r => r.method === 'POST' && r.pathname === '/calendar/v3/calendars/primary/events');
    assert.ok(insert, 'expected POST /calendar/v3/calendars/primary/events');
    assert.strictEqual(insert.url.startsWith(`${CALENDAR_BASE}/calendars/primary/events`), true);
    assert.strictEqual(JSON.parse(insert.body).summary, 'Tree treatment');
    assert.ok(requests.some(r => r.method === 'GET' && r.pathname === '/calendar/v3/calendars/primary/events/event-1'), 'expected events.get verification');
    assert.strictEqual(result.created, true);
    assert.strictEqual(result.verified, true);
  });

  it('local-tools.js no longer references getGwsBinary( or _runGws', () => {
    const source = fs.readFileSync(require.resolve('../tools/local-tools'), 'utf8');
    assert.ok(!/getGwsBinary\s*\(/.test(source), 'local-tools.js must not call getGwsBinary(');
    assert.ok(!/_runGws/.test(source), 'local-tools.js must not reference _runGws / _runGwsGmail');
  });
});

describe('googleRestRequest shared transport', () => {
  const { googleRestRequest, GMAIL_BASE, CALENDAR_BASE } = require('../skills/_bundled/gws-workspace/google-rest');

  it('exposes the Gmail and Calendar base URLs', () => {
    assert.strictEqual(GMAIL_BASE, 'https://gmail.googleapis.com/gmail/v1');
    assert.strictEqual(CALENDAR_BASE, 'https://www.googleapis.com/calendar/v3');
  });

  it('rejects non-2xx with the Google Workspace API <code>: <detail> text', async () => {
    await assert.rejects(
      () => googleRestRequest({ token: 'fake-token-abc123', url: `${GMAIL_BASE}/users/me/messages/forbidden` }),
      (err) => {
        assert.strictEqual(err.message, 'Google Workspace API 401: Invalid Credentials');
        return true;
      },
    );
  });

  it('repeats array query keys as separate params', async () => {
    await googleRestRequest({
      token: 'fake-token-abc123',
      url: `${GMAIL_BASE}/users/me/messages`,
      query: { labelIds: ['A', 'B'], maxResults: 2 },
    });
    const req = requests.find(r => r.pathname === '/gmail/v1/users/me/messages');
    assert.deepStrictEqual(req.searchParams.getAll('labelIds'), ['A', 'B']);
    assert.strictEqual(req.searchParams.get('maxResults'), '2');
  });

  it('sets Content-Type and Content-Length for an object body', async () => {
    await googleRestRequest({
      token: 'fake-token-abc123',
      method: 'POST',
      url: `${GMAIL_BASE}/users/me/messages/send`,
      body: { raw: 'hello' },
    });
    const req = requests.find(r => r.method === 'POST');
    assert.strictEqual(req.headers['Content-Type'], 'application/json');
    assert.strictEqual(String(req.headers['Content-Length']), String(Buffer.byteLength('{"raw":"hello"}')));
    assert.strictEqual(req.body, '{"raw":"hello"}');
  });

  it('returns a raw buffer for responseType buffer', async () => {
    const res = await googleRestRequest({
      token: 'fake-token-abc123',
      url: `${GMAIL_BASE}/users/me/messages`,
      responseType: 'buffer',
    });
    assert.ok(Buffer.isBuffer(res.buffer));
    assert.strictEqual(res.statusCode, 200);
  });
});
