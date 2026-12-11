'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  probeChatDb,
  openChatDb,
  appleDateToIso,
  selectMessagesAfter,
  selectEditedSince,
  resolveText,
  isOtpOrShortCode,
  chatLabel,
} = require('../lib/imessage/chat-db-reader');
const { seedDefault, buildLegacyFixture, buildChatDbFixture } = require('./fixtures/imessage-chat-db');
const { encodeAttributedBodyForTest } = require('../lib/imessage/typedstream-text');
const chatDbServe = require('../lib/imessage/chat-db-serve');
const { PassThrough } = require('node:stream');

let tmpDir;
let db;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-imessage-reader-test-'));
  db = new Database(path.join(tmpDir, 'chat.db'));
  seedDefault(db);
});

after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('appleDateToIso', () => {
  it('nanosecond timestamp converts to a 2026 ISO date', () => {
    assert.ok(appleDateToIso(789243282335460608).startsWith('2026-'));
  });

  it('second timestamp converts correctly', () => {
    assert.ok(appleDateToIso(700000000).startsWith('2023-'));
  });

  it('0 returns null', () => {
    assert.strictEqual(appleDateToIso(0), null);
  });

  it('null returns null', () => {
    assert.strictEqual(appleDateToIso(null), null);
  });

  it('undefined returns null', () => {
    assert.strictEqual(appleDateToIso(undefined), null);
  });
});

describe('selectMessagesAfter', () => {
  it('excludes tapback, tapback removal, item_type=6, unsend, retracted, junk-chat, and wrong-service rows; includes a no-chat-join row', () => {
    const rows = selectMessagesAfter(db, { afterRowid: 0, limit: 100, services: ['iMessage'] });
    const rowids = rows.map(r => r.rowid);

    assert.ok(!rowids.includes(3), 'tapback (2000) must be excluded');
    assert.ok(!rowids.includes(4), 'tapback removal (3001) must be excluded');
    assert.ok(!rowids.includes(5), 'item_type=6 must be excluded');
    assert.ok(!rowids.includes(6), 'unsend (date_edited>0, is_empty=1) must be excluded');
    assert.ok(!rowids.includes(7), 'retracted message must be excluded');
    assert.ok(!rowids.includes(8), 'junk (is_filtered=2) chat message must be excluded');
    assert.ok(!rowids.includes(9), 'SMS-service row must be excluded when only iMessage requested');

    assert.ok(rowids.includes(10), 'a message with no chat join must be included');
    assert.ok(rowids.includes(1), 'plain DM message must be included');
  });

  it('returns rows in ROWID order across a gap and a late (higher ROWID, older date) row; honours afterRowid and limit', () => {
    const rows = selectMessagesAfter(db, { afterRowid: 0, limit: 100, services: ['iMessage', 'SMS'] });
    const rowids = rows.map(r => r.rowid);
    for (let i = 1; i < rowids.length; i += 1) {
      assert.ok(rowids[i] > rowids[i - 1], 'rows must be strictly increasing by ROWID');
    }
    assert.ok(rowids.includes(13), 'the late row (higher ROWID, older date) must still be returned');

    const afterCursor = selectMessagesAfter(db, { afterRowid: 10, limit: 100, services: ['iMessage', 'SMS'] });
    assert.ok(afterCursor.every(r => r.rowid > 10), 'afterRowid cursor must be honoured');

    const limited = selectMessagesAfter(db, { afterRowid: 0, limit: 1, services: ['iMessage', 'SMS'] });
    assert.strictEqual(limited.length, 1, 'limit must be honoured');
  });
});

describe('resolveText', () => {
  it('prefers the text column when non-empty', () => {
    const { text, decode } = resolveText({ text: 'hi there', attributed_body: null });
    assert.strictEqual(text, 'hi there');
    assert.strictEqual(decode, 'text');
  });

  it('falls back to typedstream decode when text column is empty', () => {
    const blob = encodeAttributedBodyForTest('typed fallback');
    const { text, decode } = resolveText({ text: null, attributed_body: blob });
    assert.strictEqual(text, 'typed fallback');
    assert.strictEqual(decode, 'typedstream');
  });

  it('returns decode:none when neither text nor a decodable body is present', () => {
    const { text, decode } = resolveText({ text: null, attributed_body: null });
    assert.strictEqual(text, null);
    assert.strictEqual(decode, 'none');
  });
});

describe('isOtpOrShortCode', () => {
  it('true for a numeric short-code handle', () => {
    assert.strictEqual(isOtpOrShortCode({ handle_id: '12345' }, 'anything'), true);
  });

  it('true when the last line matches "@domain #code"', () => {
    const text = 'Your code is 747723\n@example.com #747723';
    assert.strictEqual(isOtpOrShortCode({ handle_id: '+15555550100' }, text), true);
  });

  it('false for an ordinary handle with ordinary text', () => {
    assert.strictEqual(isOtpOrShortCode({ handle_id: '+15555550100' }, 'just chatting about dinner'), false);
  });
});

describe('chatLabel', () => {
  it('display_name wins when present', () => {
    const { label } = chatLabel({ display_name: 'Team Chat', participant_count: 3, participant_ids: 'a\x1fb\x1fc', chat_identifier: 'x', handle_id: null });
    assert.strictEqual(label, 'Team Chat');
  });

  it('group with empty display_name joins participant handles with ", "', () => {
    const { label, isGroup, participants } = chatLabel({ display_name: '', participant_count: 2, participant_ids: '+15555550100\x1ffriend@example.com', chat_identifier: 'group-chat', handle_id: null });
    assert.strictEqual(label, '+15555550100, friend@example.com');
    assert.strictEqual(isGroup, true);
    assert.deepStrictEqual(participants, ['+15555550100', 'friend@example.com']);
  });

  it('a DM (no display_name, no participants list) falls back to the handle', () => {
    const { label, isGroup } = chatLabel({ display_name: null, participant_count: 0, participant_ids: '', chat_identifier: null, handle_id: '+15555550100' });
    assert.strictEqual(label, '+15555550100');
    assert.strictEqual(isGroup, false);
  });

  it('falls back to chat_identifier when nothing else is present', () => {
    const { label } = chatLabel({ display_name: null, participant_count: 0, participant_ids: '', chat_identifier: 'some-chat-id', handle_id: null });
    assert.strictEqual(label, 'some-chat-id');
  });
});

describe('openChatDb', () => {
  it('opens with exactly { readonly: true, fileMustExist: true, timeout: 5000 }', () => {
    let capturedArgs = null;
    class FakeDatabase {
      constructor(dbPath, opts) {
        capturedArgs = [dbPath, opts];
      }
    }
    openChatDb({ dbPath: '/fake/chat.db', Database: FakeDatabase });
    assert.strictEqual(capturedArgs[0], '/fake/chat.db');
    assert.deepStrictEqual(capturedArgs[1], { readonly: true, fileMustExist: true, timeout: 5000 });
  });

  it('no source file under lib/imessage/ mentions "immutable"', () => {
    const dir = path.join(__dirname, '..', 'lib', 'imessage');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
    assert.ok(files.length > 0, 'expected at least one file under lib/imessage/');
    for (const f of files) {
      const contents = fs.readFileSync(path.join(dir, f), 'utf8');
      assert.ok(!/immutable/i.test(contents), `${f} must not mention "immutable"`);
    }
  });
});

describe('probeChatDb', () => {
  it('returns not_darwin on a non-darwin platform', () => {
    const result = probeChatDb({ dbPath: '/fake/chat.db', platform: 'linux' });
    assert.deepStrictEqual(result, { ok: false, path: '/fake/chat.db', code: 'not_darwin' });
  });

  it('classifies ENOENT as missing, and never touches sqlite', () => {
    let sqliteOpened = false;
    const fakeFs = {
      statSync() {
        const err = new Error('no such file');
        err.code = 'ENOENT';
        throw err;
      },
      accessSync() {
        sqliteOpened = true; // would only be reached if statSync succeeded
      },
      constants: { R_OK: 4 },
    };
    const result = probeChatDb({ dbPath: '/fake/chat.db', platform: 'darwin', fs: fakeFs });
    assert.strictEqual(result.code, 'missing');
    assert.strictEqual(sqliteOpened, false);
  });

  it('classifies EPERM (from statSync) as eperm', () => {
    const fakeFs = {
      statSync() {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      },
      accessSync() {},
      constants: { R_OK: 4 },
    };
    const result = probeChatDb({ dbPath: '/fake/chat.db', platform: 'darwin', fs: fakeFs });
    assert.strictEqual(result.code, 'eperm');
  });

  it('classifies EACCES (from accessSync) as eperm', () => {
    const fakeFs = {
      statSync() {
        return { size: 42 };
      },
      accessSync() {
        const err = new Error('permission denied');
        err.code = 'EACCES';
        throw err;
      },
      constants: { R_OK: 4 },
    };
    const result = probeChatDb({ dbPath: '/fake/chat.db', platform: 'darwin', fs: fakeFs });
    assert.strictEqual(result.code, 'eperm');
  });

  it('returns ok:true with sizeBytes when stat and access both succeed', () => {
    const fakeFs = {
      statSync() {
        return { size: 12345 };
      },
      accessSync() {},
      constants: { R_OK: 4 },
    };
    const result = probeChatDb({ dbPath: '/fake/chat.db', platform: 'darwin', fs: fakeFs });
    assert.deepStrictEqual(result, { ok: true, path: '/fake/chat.db', sizeBytes: 12345 });
  });
});

describe('selectEditedSince', () => {
  let editedDir;
  let editedDb;
  let legacyProbeDir;
  let legacyProbeDb;

  before(() => {
    legacyProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-imessage-edited-legacy-'));
    legacyProbeDb = buildLegacyFixture({ dir: legacyProbeDir }).db;

    editedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-imessage-edited-test-'));
    const rows = [
      // plain, untouched row -- never returned regardless of window.
      { rowid: 1, guid: 'plain-1', text: 'hi', date: 700000000, handle_id: 1, chatRowid: 10 },
      // edited row, well inside the window.
      { rowid: 2, guid: 'edited-1', text: 'old text', date: 700000100, date_edited: 800000000, handle_id: 1, chatRowid: 10, message_summary_info: Buffer.from([1, 2, 3]) },
      // unsent row (date_edited>0, is_empty=1), well inside the window.
      { rowid: 3, guid: 'unsent-1', text: null, date: 700000200, date_edited: 800000100, is_empty: 1, handle_id: 1, chatRowid: 10 },
      // edited row OUTSIDE the window (older date_edited than the cutoff below).
      { rowid: 4, guid: 'edited-old', text: 'stale edit', date: 700000300, date_edited: 100, handle_id: 1, chatRowid: 10 },
    ];
    const chats = [{ rowid: 10, guid: 'chat-edited', chat_identifier: '+15555550100', participantHandleRowids: [1] }];
    const handles = [{ rowid: 1, id: '+15555550100', service: 'iMessage' }];
    const built = buildChatDbFixture({ dir: editedDir, rows, chats, handles });
    editedDb = built.db;
  });

  after(() => {
    editedDb.close();
    fs.rmSync(editedDir, { recursive: true, force: true });
    legacyProbeDb.close();
    fs.rmSync(legacyProbeDir, { recursive: true, force: true });
  });

  it('returns [] on a legacy fixture without date_edited', () => {
    const rows = selectEditedSince(legacyProbeDb, { editedAfterAppleNs: 0, services: ['iMessage'] });
    assert.deepStrictEqual(rows, []);
  });

  it('window filter: editedAfterAppleNs excludes rows edited at or before the cutoff', () => {
    const rows = selectEditedSince(editedDb, { editedAfterAppleNs: 799999999, services: ['iMessage'] });
    const guids = rows.map(r => r.guid).sort();
    assert.deepStrictEqual(guids, ['edited-1', 'unsent-1'], 'only rows edited after the cutoff, excluding the untouched and stale-edit rows');
  });

  it('returns both an unsend row (is_empty=1) and a text-edit row, carrying summary_info/is_empty', () => {
    const rows = selectEditedSince(editedDb, { editedAfterAppleNs: 0, services: ['iMessage'] });
    const byGuid = Object.fromEntries(rows.map(r => [r.guid, r]));
    assert.ok(byGuid['unsent-1'], 'unsent row must be returned');
    assert.equal(byGuid['unsent-1'].is_empty, 1);
    assert.ok(byGuid['edited-1'], 'edited row must be returned');
    assert.ok(Buffer.from(byGuid['edited-1'].summary_info).equals(Buffer.from([1, 2, 3])));
    assert.ok(!('plain-1' in byGuid), 'never-edited row must not be returned');
  });
});

describe('legacy schema (missing date_edited / date_retracted / thread_originator_guid / is_empty)', () => {
  let legacyDir;
  let legacyDb;

  before(() => {
    legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-imessage-legacy-test-'));
    const built = buildLegacyFixture({ dir: legacyDir });
    legacyDb = built.db;
  });

  after(() => {
    legacyDb.close();
    fs.rmSync(legacyDir, { recursive: true, force: true });
  });

  it('runs without error and substitutes literal 0/NULL for absent columns', () => {
    const rows = selectMessagesAfter(legacyDb, { afterRowid: 0, limit: 10, services: ['iMessage'] });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].date_edited, 0);
    assert.strictEqual(rows[0].date_retracted, 0);
    assert.strictEqual(rows[0].reply_to_guid, null);
  });
});

// SSH path — the stdio JSON-lines server that runs on the far side of the ssh hop.
// An unknown op and a bad JSON line are answered (never fatal), and a good op round-trips.
describe('chat-db-serve', () => {
  it('answers an unknown op with unknown_op, echoing the id', () => {
    const response = chatDbServe.handleLine(db, JSON.stringify({ id: 4, op: 'nope', args: {} }));
    assert.equal(response.id, 4);
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'unknown_op');
  });

  it('answers a bad JSON line with bad_request and a null id', () => {
    const response = chatDbServe.handleLine(db, 'this is not json');
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'bad_request');
    assert.equal(response.id, null);
  });

  it('answers a request with no op as bad_request', () => {
    const response = chatDbServe.handleLine(db, JSON.stringify({ id: 5 }));
    assert.equal(response.ok, false);
    assert.equal(response.error.code, 'bad_request');
  });

  it('serves selectMessagesAfter over the fixture db', () => {
    const response = chatDbServe.handleLine(db, JSON.stringify({
      id: 9,
      op: 'selectMessagesAfter',
      args: { afterRowid: 0, limit: 100, services: ['iMessage', 'SMS'] },
    }));
    assert.equal(response.ok, true);
    assert.ok(Array.isArray(response.result));
    assert.ok(response.result.some((row) => row.guid === 'msg-1'));
  });

  it('serve() stays up after a bad line and answers the next request', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let buffer = '';
    output.setEncoding('utf8');
    output.on('data', (chunk) => { buffer += chunk; });
    const rl = chatDbServe.serve({ db, input, output });

    input.write('not json\n');
    input.write(`${JSON.stringify({ id: 1, op: 'unknown' })}\n`);
    input.write(`${JSON.stringify({ id: 2, op: 'selectMessagesAfter', args: { afterRowid: 0, limit: 5, services: ['iMessage'] } })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const lines = buffer.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines[0].error.code, 'bad_request');
    assert.equal(lines[1].error.code, 'unknown_op');
    assert.equal(lines[2].id, 2);
    assert.equal(lines[2].ok, true);
    rl.close();
  });
});
