'use strict';

// the gws-workspace sync job must reach Google over REST, never through a local
// `gws` binary. This file runs PATH at an empty directory and stubs https.request,
// so a sync run that still shelled out would ENOENT.

const { after, afterEach, before, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');

const runPath = require.resolve('../skills/_bundled/gws-workspace/run');
const setupPath = require.resolve('../skills/_bundled/gws-workspace/setup');

let emptyPathDir;
let originalPath;
let originalHttpsRequest;
let originalSetupCache;
let originalRunCache;
let originalConfig;
let originalDriveDocFlag;
let requests;
let tmpDir;
let brain;

const ACCOUNT = { email: 'user@example.test', profileId: 'system' };

function respond(cb, res, statusCode, payload, contentType = 'application/json') {
  res.statusCode = statusCode;
  res.headers = { 'content-type': contentType };
  cb(res);
  res.emit('data', Buffer.from(payload));
  res.emit('end');
}

function installFakes() {
  requests = [];
  originalPath = process.env.PATH;
  process.env.PATH = emptyPathDir;
  originalHttpsRequest = https.request;
  originalSetupCache = require.cache[setupPath];
  originalRunCache = require.cache[runPath];
  originalConfig = process.env.MEMDA_SKILL_CONFIG;
  originalDriveDocFlag = process.env.MEMDA_DRIVE_DOC_TEXT;
  process.env.MEMDA_SKILL_CONFIG = JSON.stringify({ services: 'calendar,gmail,drive' });
  process.env.MEMDA_DRIVE_DOC_TEXT = '0';
  require.cache[setupPath] = {
    id: setupPath,
    filename: setupPath,
    loaded: true,
    exports: {
      listAccounts: () => [ACCOUNT],
      getCredentials: async () => ({ access_token: 'fake-token-sync-1' }),
    },
  };
  delete require.cache[runPath];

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
        const key = `${opts.method || 'GET'} ${parsed.pathname}`;
        switch (key) {
          case 'GET /calendar/v3/users/me/calendarList':
            return respond(cb, res, 200, JSON.stringify({ items: [{ id: 'primary', summary: 'Personal', primary: true, accessRole: 'owner' }] }));
          case 'GET /calendar/v3/calendars/primary/events':
            return respond(cb, res, 200, JSON.stringify({
              items: [{
                id: 'evt-1',
                summary: 'Standup',
                start: { dateTime: '2026-12-01T17:00:00.000Z' },
                end: { dateTime: '2026-12-01T17:30:00.000Z' },
              }],
            }));
          case 'GET /gmail/v1/users/me/messages':
            return respond(cb, res, 200, JSON.stringify({ messages: [{ id: 'msg-1' }] }));
          case 'GET /gmail/v1/users/me/messages/msg-1':
            return respond(cb, res, 200, JSON.stringify({
              id: 'msg-1',
              threadId: 'thread-msg-1',
              labelIds: ['INBOX'],
              snippet: 'hello',
              payload: {
                headers: [
                  { name: 'From', value: 'Alice <alice@example.test>' },
                  { name: 'To', value: 'user@example.test' },
                  { name: 'Subject', value: 'Hi' },
                  { name: 'Date', value: 'Mon, 01 Dec 2026 09:00:00 -0800' },
                ],
              },
            }));
          case 'GET /drive/v3/files':
            return respond(cb, res, 200, JSON.stringify({
              files: [{
                id: 'file-1',
                name: 'Report',
                mimeType: 'application/pdf',
                modifiedTime: '2026-12-01T08:00:00.000Z',
                owners: [{ displayName: 'Owner', emailAddress: 'owner@example.test' }],
              }],
            }));
          default:
            return respond(cb, res, 404, JSON.stringify({ error: { message: `unhandled ${key}` } }));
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
  if (originalRunCache) require.cache[runPath] = originalRunCache;
  else delete require.cache[runPath];
  if (originalConfig === undefined) delete process.env.MEMDA_SKILL_CONFIG;
  else process.env.MEMDA_SKILL_CONFIG = originalConfig;
  if (originalDriveDocFlag === undefined) delete process.env.MEMDA_DRIVE_DOC_TEXT;
  else process.env.MEMDA_DRIVE_DOC_TEXT = originalDriveDocFlag;
}

function loadRun() {
  return require('../skills/_bundled/gws-workspace/run');
}

before(() => {
  emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sync-empty-path-'));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-sync-rest-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));
});

after(() => {
  try { brain.closeDb(); } catch { /* expected: best-effort close */ }
  try { fs.rmSync(emptyPathDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

beforeEach(installFakes);
afterEach(restoreFakes);

describe('gws-workspace sync runs over Google REST, not the gws binary', () => {
  it('one sync run writes calendar, email and drive rows from fixtures', async () => {
    const run = loadRun();

    const results = await run._internal.syncAccount(brain, {
      getCredentials: async () => ({ access_token: 'fake-token-sync-1' }),
      listAccounts: () => [ACCOUNT],
    }, ACCOUNT.email, ACCOUNT.profileId);

    // Every call left over HTTPS with the account token (PATH is empty, so a
    // remaining exec would have ENOENT'd the run).
    assert.ok(requests.length > 0, 'expected HTTPS requests, not a gws exec');
    assert.ok(requests.every(r => r.headers.Authorization === 'Bearer fake-token-sync-1'));
    for (const url of [
      'https://www.googleapis.com/calendar/v3/users/me/calendarList',
      'https://www.googleapis.com/calendar/v3/calendars/primary/events',
      'https://gmail.googleapis.com/gmail/v1/users/me/messages',
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-1',
      'https://www.googleapis.com/drive/v3/files',
    ]) {
      assert.ok(requests.some(r => r.url.startsWith(url)), `expected a request to ${url}`);
    }

    const rows = brain.getDb().prepare('SELECT source, source_id FROM memories').all();
    const sources = rows.map(r => r.source);
    assert.ok(sources.includes('calendar'), 'a calendar row was written');
    assert.ok(sources.includes('email'), 'an email row was written');
    assert.ok(sources.includes('drive'), 'a drive row was written');
    assert.strictEqual(results.calendar.inserted, 1);
    assert.strictEqual(results.gmail.inserted, 1);
    assert.strictEqual(results.drive.inserted, 1);
  });

  // A script-skill child is
  // spawned with a read-only brain (MEMDA_BRAIN_OPEN='readonly'), so EVERY write the sync
  // makes must cross the owner IPC bridge. `ownerClient.isAvailable()` is the switch the
  // bundled skill's write seam reads; the two tests below drive it both ways against the real
  // skill code, with the owner stubbed by this process (which owns the writable brain, as the
  // daemon does). A direct `brain.insertMemory` call while the bridge is up is exactly the
  // write that would `SQLITE_READONLY` in the child, so it is counted and asserted to be zero.
  function spyOnBrainWrites() {
    const ownerClient = require('../lib/parent-brain-owner-client');
    const original = {
      isAvailable: ownerClient.isAvailable,
      insertMemoryBatch: ownerClient.insertMemoryBatch,
      brainCall: ownerClient.brainCall,
      insertMemory: brain.insertMemory,
    };
    const ownerOps = [];
    const state = { directWrites: 0, ownerOps };
    brain.insertMemory = (...callArgs) => {
      state.directWrites += 1;
      return original.insertMemory.apply(brain, callArgs);
    };
    ownerClient.insertMemoryBatch = async (mems) => {
      ownerOps.push({ op: 'insertMemoryBatch', n: mems.length });
      return mems.map((mem) => original.insertMemory.call(brain, mem));
    };
    ownerClient.brainCall = async (method, callArgs) => {
      ownerOps.push({ op: method });
      return brain[method](...callArgs);
    };
    return {
      state,
      restore() {
        ownerClient.isAvailable = original.isAvailable;
        ownerClient.insertMemoryBatch = original.insertMemoryBatch;
        ownerClient.brainCall = original.brainCall;
        brain.insertMemory = original.insertMemory;
      },
    };
  }

  const seedAccount = {
    getCredentials: async () => ({ access_token: 'fake-token-sync-1' }),
    listAccounts: () => [ACCOUNT],
  };

  it('with the owner bridge up, one sync writes calendar, email and drive rows through the owner and never touches the brain directly', async () => {
    brain.getDb().exec('DELETE FROM memories'); // this file shares one brain across tests
    const run = loadRun();
    const ownerClient = require('../lib/parent-brain-owner-client');
    const spy = spyOnBrainWrites();
    ownerClient.isAvailable = () => true; // stand in for MEMDA_PROCESS_ROLE='memda-tool-process'
    try {
      const results = await run._internal.syncAccount(brain, seedAccount, ACCOUNT.email, ACCOUNT.profileId);

      assert.strictEqual(spy.state.directWrites, 0,
        'a bridged sync must route every write through the owner, never write the read-only brain');
      const batches = spy.state.ownerOps.filter((o) => o.op === 'insertMemoryBatch').length;
      assert.ok(batches >= 3, `calendar, gmail and drive inserts should each cross the owner (saw ${batches})`);

      const sources = brain.getDb().prepare('SELECT source FROM memories').all().map((r) => r.source);
      assert.ok(sources.includes('calendar') && sources.includes('email') && sources.includes('drive'));
      assert.strictEqual(results.calendar.inserted, 1);
      assert.strictEqual(results.gmail.inserted, 1);
      assert.strictEqual(results.drive.inserted, 1);
    } finally {
      spy.restore();
    }
  });

  it('with no bridge (the hand-run / owner-process case) the same sync writes the brain directly', async () => {
    brain.getDb().exec('DELETE FROM memories');
    const run = loadRun();
    const ownerClient = require('../lib/parent-brain-owner-client');
    const spy = spyOnBrainWrites();
    ownerClient.isAvailable = () => false; // no MEMDA_PROCESS_ROLE / no channel ⇒ no bridge
    try {
      const results = await run._internal.syncAccount(brain, seedAccount, ACCOUNT.email, ACCOUNT.profileId);

      assert.strictEqual(spy.state.ownerOps.length, 0, 'with no bridge nothing may cross the owner channel');
      assert.ok(spy.state.directWrites >= 3, `an unbridged sync writes the brain itself (saw ${spy.state.directWrites})`);
      const sources = brain.getDb().prepare('SELECT source FROM memories').all().map((r) => r.source);
      assert.ok(sources.includes('calendar') && sources.includes('email') && sources.includes('drive'));
      assert.strictEqual(results.calendar.inserted, 1);
      assert.strictEqual(results.gmail.inserted, 1);
      assert.strictEqual(results.drive.inserted, 1);
    } finally {
      spy.restore();
    }
  });

  it('run.js has no gws precheck and neither file execs a binary for Google calls', () => {
    const runSource = fs.readFileSync(runPath, 'utf8');
    const driveDocsSource = fs.readFileSync(require.resolve('../memory/drive-docs'), 'utf8');
    assert.ok(!/execFileSync\s*\(/.test(runSource), 'run.js must not execFileSync for a Google call');
    assert.ok(!/execFileSync\s*\(/.test(driveDocsSource), 'drive-docs.js must not execFileSync for a Google call');
    assert.ok(!/--version/.test(runSource), 'the gws --version precheck is gone');
    assert.ok(!/gws CLI not found/.test(runSource), 'a missing binary no longer aborts the run');
  });

  it('drive-doc export and revisions reach the Drive REST endpoints', async () => {
    const run = loadRun();
    const runner = run._internal.makeDriveDocsRunner('fake-token-sync-1');
    const outPath = path.join(tmpDir, 'export.txt');
    // The stub answers the export path with plain text below; point it there.
    const original = https.request;
    https.request = (url, opts, cb) => {
      const parsed = new URL(String(url));
      requests.push({ method: opts.method || 'GET', url: parsed.toString(), pathname: parsed.pathname, searchParams: parsed.searchParams, headers: opts.headers || {} });
      const req = new EventEmitter();
      req.setTimeout = () => req;
      req.write = () => true;
      req.destroy = (err) => { if (err) process.nextTick(() => req.emit('error', err)); return req; };
      req.end = () => {
        process.nextTick(() => {
          const res = new EventEmitter();
          if (parsed.pathname === '/drive/v3/files/file-1/export') {
            respond(cb, res, 200, 'exported text', 'text/plain; charset=utf-8');
          } else if (parsed.pathname === '/drive/v3/files/file-1/revisions') {
            respond(cb, res, 200, JSON.stringify({ revisions: [{ lastModifyingUser: { me: true } }] }));
          } else {
            respond(cb, res, 404, JSON.stringify({ error: { message: `unhandled ${parsed.pathname}` } }));
          }
        });
      };
      return req;
    };
    try {
      const exported = await runner([
        'drive', 'files', 'export',
        '--params', JSON.stringify({ fileId: 'file-1', mimeType: 'text/plain' }),
        '-o', outPath,
        '--format', 'json',
      ], { timeout: 120000 });
      assert.strictEqual(exported.file, outPath);
      assert.strictEqual(fs.readFileSync(outPath, 'utf8'), 'exported text');

      const revisions = await runner([
        'drive', 'revisions', 'list',
        '--params', JSON.stringify({ fileId: 'file-1', fields: 'nextPageToken,revisions(lastModifyingUser(me))', pageSize: 1000 }),
        '--format', 'json',
      ], { timeout: 60000 });
      assert.strictEqual(revisions.revisions.length, 1);
    } finally {
      https.request = original;
    }

    const exportReq = requests.find(r => r.pathname === '/drive/v3/files/file-1/export');
    assert.ok(exportReq, 'expected GET /drive/v3/files/file-1/export');
    assert.strictEqual(exportReq.searchParams.get('mimeType'), 'text/plain');
    const revisionsReq = requests.find(r => r.pathname === '/drive/v3/files/file-1/revisions');
    assert.ok(revisionsReq, 'expected GET /drive/v3/files/file-1/revisions');
    assert.strictEqual(revisionsReq.searchParams.get('fileId'), null, 'fileId is in the path, not the query');
  });
});
