'use strict';

const { afterEach, beforeEach, describe, it } = require('node:test');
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

const accounts = [{
  email: 'dev@example.com',
  accountKind: 'work',
  profileId: 'helper-work',
  profileLabel: 'Work helper',
  hasAccessToken: true,
  hasRefreshToken: true,
  reauthRequired: false,
}];

let originalExecFile;
let originalSetupCache;
let originalLocalToolsCache;
let originalHttpsRequest;
let tmpDir;
let calls;

function b64url(text) {
  return Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function gmailMessage(id = 'msg-1') {
  return {
    id,
    threadId: `thread-${id}`,
    labelIds: ['INBOX'],
    snippet: 'message with files',
    payload: {
      headers: [
        { name: 'From', value: 'Test Sender <sender@example.com>' },
        { name: 'To', value: 'dev@example.com' },
        { name: 'Cc', value: 'assistant@example.com' },
        { name: 'Subject', value: 'Tree assessment' },
        { name: 'Date', value: 'Tue, 05 May 2026 12:00:00 -0700' },
        { name: 'Message-ID', value: '<source-message@example.com>' },
        { name: 'References', value: '<root-message@example.com>' },
      ],
      parts: [
        { partId: '0', mimeType: 'text/plain', body: { data: b64url('Body text') } },
        {
          partId: '1',
          filename: 'assessment.pdf',
          mimeType: 'application/pdf',
          headers: [{ name: 'Content-Disposition', value: 'attachment; filename="assessment.pdf"' }],
          body: { attachmentId: 'att-1', size: 9 },
        },
        {
          partId: '2',
          filename: 'logo.png',
          mimeType: 'image/png',
          headers: [
            { name: 'Content-Disposition', value: 'inline; filename="logo.png"' },
            { name: 'Content-ID', value: '<logo>' },
          ],
          body: { attachmentId: 'inline-1', size: 5 },
        },
        {
          partId: '3',
          filename: '../notes.txt',
          mimeType: 'text/plain',
          headers: [{ name: 'Content-Disposition', value: 'attachment; filename="../notes.txt"' }],
          body: { data: b64url('small notes'), size: 11 },
        },
      ],
    },
  };
}

function installFakes() {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gws-live-files-'));
  calls = [];
  originalExecFile = childProcess.execFile;
  originalHttpsRequest = https.request;
  originalSetupCache = require.cache[setupPath];
  originalLocalToolsCache = require.cache[localToolsPath];
  delete require.cache[localToolsPath];
  require.cache[setupPath] = {
    id: setupPath,
    filename: setupPath,
    loaded: true,
    exports: {
      listAccounts: () => accounts,
      getCredentials: async email => ({ access_token: `token:${email}` }),
    },
  };

  // Every Google call reaches REST over HTTPS — there is no gws binary on this
  // path. Any execFile is unexpected; record it so a test can prove no shell-out.
  const fakeExecFile = (file, args, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    calls.push({ kind: 'execFile', file, args, env: opts && opts.env });
    return cb(new Error(`unexpected execFile: ${file} ${args.join(' ')}`), '', '');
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
    req.destroy = (err) => {
      if (err) process.nextTick(() => req.emit('error', err));
      return req;
    };
    req.end = (chunk) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      process.nextTick(() => {
        const parsed = new URL(String(url));
        const method = opts.method || 'GET';
        const bodyText = Buffer.concat(chunks).toString('utf8');
        calls.push({ kind: 'https', method, url: parsed.toString(), headers: opts.headers || {} });
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        const respond = (payload) => {
          cb(res);
          res.emit('data', Buffer.from(payload));
          res.emit('end');
        };
        let body;
        if (parsed.hostname === 'gmail.googleapis.com' && parsed.pathname.endsWith('/attachments/att-1')) {
          body = JSON.stringify({ data: b64url('pdf bytes') });
        } else if (parsed.hostname === 'gmail.googleapis.com' && parsed.pathname === '/gmail/v1/users/me/messages/send' && method === 'POST') {
          const sent = bodyText ? JSON.parse(bodyText) : {};
          calls.push({ kind: 'gmailSend', body: sent });
          return respond(JSON.stringify({ id: 'reply-msg', threadId: sent.threadId || 'thread-msg-1' }));
        } else if (parsed.hostname === 'gmail.googleapis.com' && parsed.pathname.startsWith('/gmail/v1/users/me/messages/')) {
          const id = decodeURIComponent(parsed.pathname.split('/').pop());
          // One source thread: a reply's sent-message verification compares the threadId
          // it posted against the one messages.get reports back.
          body = JSON.stringify({ ...gmailMessage(id), threadId: 'thread-msg-1' });
        } else if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/calendar/v3/users/me/calendarList') {
          body = JSON.stringify({
            items: [
              { id: 'primary', summary: 'Personal', primary: true, accessRole: 'owner' },
              { id: 'work-cal', summary: 'Work', accessRole: 'writer' },
              { id: 'read-only', summary: 'Subscribed', accessRole: 'reader' },
            ],
          });
        } else if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/calendar/v3/calendars/primary/events' && method === 'POST') {
          const sent = bodyText ? JSON.parse(bodyText) : {};
          calls.push({ kind: 'calendarInsert', params: { calendarId: 'primary' }, body: sent });
          return respond(JSON.stringify({ id: 'event-1', iCalUID: 'uid-1', htmlLink: 'https://calendar.google.com/event?eid=event-1' }));
        } else if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/drive/v3/files') {
          body = JSON.stringify({
            files: [{
              id: 'file-doc',
              name: 'Tree Assessment',
              mimeType: 'application/vnd.google-apps.document',
              modifiedTime: '2026-05-05T19:00:00.000Z',
              webViewLink: 'https://docs.google.com/document/d/file-doc',
              owners: [{ displayName: 'Test User', emailAddress: 'owner@example.com' }],
            }],
          });
        } else if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/drive/v3/files/file-doc') {
          body = JSON.stringify({
            id: 'file-doc',
            name: 'Tree Assessment',
            mimeType: 'application/vnd.google-apps.document',
            modifiedTime: '2026-05-05T19:00:00.000Z',
            webViewLink: 'https://docs.google.com/document/d/file-doc',
            owners: [{ displayName: 'Test User', emailAddress: 'owner@example.com' }],
          });
        } else if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/drive/v3/files/file-pdf') {
          body = JSON.stringify({
            id: 'file-pdf',
            name: 'Tree Assessment.pdf',
            mimeType: 'application/pdf',
            size: '12345',
            modifiedTime: '2026-05-05T19:00:00.000Z',
            webViewLink: 'https://drive.google.com/file/d/file-pdf',
            owners: [{ displayName: 'Test User', emailAddress: 'owner@example.com' }],
          });
        } else if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/drive/v3/files/file-doc/export') {
          res.headers = { 'content-type': 'text/plain; charset=utf-8' };
          body = 'exported assessment text';
        } else if (parsed.hostname === 'www.googleapis.com' && parsed.pathname === '/calendar/v3/calendars/primary/events/event-1') {
          body = JSON.stringify({
            id: 'event-1',
            summary: 'Tree treatment',
            htmlLink: 'https://calendar.google.com/event?eid=event-1',
            start: { dateTime: '2026-05-26T11:00:00-07:00' },
            end: { dateTime: '2026-05-26T11:30:00-07:00' },
          });
        } else {
          res.statusCode = 404;
          body = JSON.stringify({ error: { message: `unhandled ${method} ${parsed}` } });
        }
        respond(body);
      });
    };
    return req;
  };
}

function restoreFakes() {
  childProcess.execFile = originalExecFile;
  https.request = originalHttpsRequest;
  if (originalSetupCache) require.cache[setupPath] = originalSetupCache;
  else delete require.cache[setupPath];
  if (originalLocalToolsCache) require.cache[localToolsPath] = originalLocalToolsCache;
  else delete require.cache[localToolsPath];
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

function loadTools() {
  return require('../tools/local-tools');
}

beforeEach(installFakes);
afterEach(restoreFakes);

describe('Google Workspace live file tools', () => {
  it('registers Gmail attachment and Drive local tools', () => {
    const { LOCAL_TOOL_DEFINITIONS } = loadTools();
    for (const name of ['mail_attachments', 'mail_attachment_download', 'mail_reply', 'calendar_list', 'drive_search', 'drive_read']) {
      assert.ok(LOCAL_TOOL_DEFINITIONS.some(t => t.name === name), `${name} should be registered`);
    }
  });

  it('lists Gmail attachments and skips inline parts by default', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('mail_attachments', {
      message_id: 'gmail:dev@example.com:msg-1',
    });

    assert.strictEqual(result.count, 2);
    assert.deepStrictEqual(result.attachments.map(a => a.filename), ['assessment.pdf', 'notes.txt']);
    assert.strictEqual(result.attachments[0].attachmentId, 'att-1');
    assert.strictEqual(result.message.attachment_count, 2);
  });

  it('can include inline Gmail parts when requested', () => {
    const { _collectGmailAttachments } = loadTools();

    const withoutInline = _collectGmailAttachments(gmailMessage().payload);
    const withInline = _collectGmailAttachments(gmailMessage().payload, { includeInline: true });

    assert.strictEqual(withoutInline.length, 2);
    assert.strictEqual(withInline.length, 3);
    assert.ok(withInline.some(a => a.filename === 'logo.png' && a.inline));
  });

  it('derives Gmail reply recipients and RFC thread headers from the source message', () => {
    const { _deriveGmailReplyEnvelope } = loadTools();

    const reply = _deriveGmailReplyEnvelope(gmailMessage(), { email: 'dev@example.com' }, {
      body: 'Tuesday at 11 works.',
    });

    assert.deepStrictEqual(reply.to, ['sender@example.com']);
    assert.deepStrictEqual(reply.cc, ['assistant@example.com']);
    assert.strictEqual(reply.threadId, 'thread-msg-1');
    assert.match(reply.rawMessage, /In-Reply-To: <source-message@example\.com>/);
    assert.match(reply.rawMessage, /References: <root-message@example\.com> <source-message@example\.com>/);
    assert.match(reply.rawMessage, /Subject: Re: Tree assessment/);
  });

  it('builds a Gmail reply dry run without sending', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('mail_reply', {
      message_id: 'gmail:dev@example.com:msg-1',
      body: 'Tuesday at 11 works.',
      dry_run: true,
    });

    assert.strictEqual(result.dry_run, true);
    assert.strictEqual(result.sent, false);
    assert.deepStrictEqual(result.to, ['sender@example.com']);
    assert.strictEqual(result.threadId, 'thread-msg-1');
    assert.ok(!calls.some(c => c.kind === 'gmailSend'));
  });

  it('sends Gmail replies with threadId and raw RFC message payload', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('mail_reply', {
      message_id: 'gmail:dev@example.com:msg-1',
      body: 'Tuesday at 11 works.',
    });

    assert.strictEqual(result.sent, true);
    assert.strictEqual(result.verified, true);
    assert.strictEqual(result.verification.ok, true);
    assert.strictEqual(result.reply, true);
    assert.strictEqual(result.threadId, 'thread-msg-1');
    const send = calls.find(c => c.kind === 'gmailSend');
    assert.ok(send, 'expected Gmail messages.send to be called');
    assert.strictEqual(send.body.threadId, 'thread-msg-1');
    const raw = Buffer.from(send.body.raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    assert.match(raw, /To: sender@example\.com/);
    assert.match(raw, /In-Reply-To: <source-message@example\.com>/);
  });

  it('lists Google calendars and marks writable calendars', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('calendar_list', { account: 'dev@example.com' });

    assert.strictEqual(result.count, 3);
    assert.deepStrictEqual(result.writable_calendars.map(c => c.name), ['Personal', 'Work']);
  });

  it('resolves natural Work and Personal calendar aliases to primary account calendars', () => {
    const { _resolveCalendarTarget } = loadTools();
    const calendars = [
      { name: 'user@work.example.com', id: 'work-primary', account: 'user@work.example.com', accountKind: 'work', primary: true, writable: true },
      { name: 'user@personal.example.com', id: 'personal-primary', account: 'user@personal.example.com', accountKind: 'personal', primary: true, writable: true },
      { name: 'Family', id: 'family', account: 'user@personal.example.com', accountKind: 'personal', primary: false, writable: true },
    ];

    assert.strictEqual(_resolveCalendarTarget(calendars, 'Work').match.id, 'work-primary');
    assert.strictEqual(_resolveCalendarTarget(calendars, 'Personal').match.id, 'personal-primary');
    assert.strictEqual(_resolveCalendarTarget(calendars, 'Family').match.id, 'family');
  });

  it('creates Google Calendar events only after resolving the requested calendar', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('calendar_create', {
      account: 'dev@example.com',
      calendar: 'Personal',
      title: 'Tree treatment',
      start_date: 'May 26, 2026 11:00 AM',
      end_date: 'May 26, 2026 11:30 AM',
      location: '123 Test Ave',
      notes: 'Preventive treatment for Bronze Birch Borer.',
    });

    assert.strictEqual(result.created, true);
    assert.strictEqual(result.verified, true);
    assert.strictEqual(result.verification.ok, true);
    assert.strictEqual(result.calendar.id, 'primary');
    const insert = calls.find(c => c.kind === 'calendarInsert');
    assert.ok(insert, 'expected Calendar events.insert to be called');
    assert.strictEqual(insert.params.calendarId, 'primary');
    assert.strictEqual(insert.body.summary, 'Tree treatment');
  });

  it('returns available calendars instead of creating in a guessed calendar', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('calendar_create', {
      account: 'dev@example.com',
      calendar: 'Missing Calendar',
      title: 'Tree treatment',
      start_date: 'May 26, 2026 11:00 AM',
      end_date: 'May 26, 2026 11:30 AM',
    });

    assert.strictEqual(result.created, false);
    assert.strictEqual(result.needs_clarification, true);
    assert.match(result.error, /Missing Calendar/);
    assert.deepStrictEqual(result.available_calendars.map(c => c.name), ['Personal', 'Work']);
    assert.ok(!calls.some(c => c.kind === 'calendarInsert'));
  });

  it('downloads a Gmail API attachment to a safe path', async () => {
    const { executeLocalTool } = loadTools();
    const outputPath = path.join(tmpDir, 'assessment.pdf');

    const result = await executeLocalTool('mail_attachment_download', {
      message_id: 'gmail:dev@example.com:msg-1',
      attachment_id: 'att-1',
      output_path: outputPath,
    });

    assert.strictEqual(result.saved, true);
    assert.strictEqual(fs.readFileSync(outputPath, 'utf8'), 'pdf bytes');
    assert.ok(calls.some(c => c.kind === 'https' && c.url.includes('/attachments/att-1')));
  });

  it('downloads embedded Gmail part data by part_id', async () => {
    const { executeLocalTool } = loadTools();
    const outputPath = path.join(tmpDir, 'notes.txt');

    const result = await executeLocalTool('mail_attachment_download', {
      message_id: 'gmail:dev@example.com:msg-1',
      part_id: '3',
      output_path: outputPath,
    });

    assert.strictEqual(result.saved, true);
    assert.strictEqual(fs.readFileSync(outputPath, 'utf8'), 'small notes');
    assert.strictEqual(result.original_filename, 'notes.txt');
  });

  it('escapes Drive search queries and defaults to non-trashed files', () => {
    const { _buildDriveSearchQuery } = loadTools();

    const query = _buildDriveSearchQuery({ query: "Owner's PDF", mime_type: 'application/pdf' });

    assert.strictEqual(
      query,
      "(name contains 'Owner\\'s PDF' or fullText contains 'Owner\\'s PDF') and mimeType = 'application/pdf' and trashed = false"
    );
  });

  it('searches Google Drive and returns account-qualified file refs', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('drive_search', {
      query: 'tree assessment',
      account: 'dev@example.com',
      limit: 5,
    });

    assert.strictEqual(result.count, 1);
    assert.strictEqual(result.files[0].fileId, 'drive:dev@example.com:file-doc');
    assert.match(calls.find(c => c.kind === 'https' && c.url.includes('/drive/v3/files')).url, /tree\+assessment|tree%20assessment/);
  });

  it('exports Google Docs as text through drive_read', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('drive_read', {
      file_id: 'drive:dev@example.com:file-doc',
    });

    assert.strictEqual(result.file.name, 'Tree Assessment');
    assert.strictEqual(result.export_mime_type, 'text/plain');
    assert.strictEqual(result.content, 'exported assessment text');
  });

  it('does not download binary Drive files without output_path', async () => {
    const { executeLocalTool } = loadTools();

    const result = await executeLocalTool('drive_read', {
      file_id: 'drive:dev@example.com:file-pdf',
    });

    assert.strictEqual(result.needs_output_path, true);
    assert.match(result.error, /output_path/);
    assert.ok(!calls.some(c => c.kind === 'https' && c.url.includes('alt=media')));
  });
});
