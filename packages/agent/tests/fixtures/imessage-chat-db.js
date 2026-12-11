'use strict';

/*
 * Fixture builder -- creates a minimal chat.db-shaped sqlite database for
 * lib/imessage/chat-db-reader.js tests. Only fake data (555 numbers,
 * example.com); this is not a copy of anyone's real Messages history.
 */

const path = require('node:path');
const Database = require('better-sqlite3');
const { encodeAttributedBodyForTest } = require('../../lib/imessage/typedstream-text');

const FULL_MESSAGE_COLUMNS = `
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT,
  text TEXT,
  attributedBody BLOB,
  date INTEGER,
  is_from_me INTEGER DEFAULT 0,
  service TEXT,
  item_type INTEGER DEFAULT 0,
  associated_message_type INTEGER DEFAULT 0,
  date_edited INTEGER DEFAULT 0,
  is_empty INTEGER DEFAULT 0,
  date_retracted INTEGER DEFAULT 0,
  thread_originator_guid TEXT,
  cache_has_attachments INTEGER DEFAULT 0,
  handle_id INTEGER,
  message_summary_info BLOB
`;

const LEGACY_MESSAGE_COLUMNS = `
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
  guid TEXT,
  text TEXT,
  attributedBody BLOB,
  date INTEGER,
  is_from_me INTEGER DEFAULT 0,
  service TEXT,
  item_type INTEGER DEFAULT 0,
  associated_message_type INTEGER DEFAULT 0,
  cache_has_attachments INTEGER DEFAULT 0,
  handle_id INTEGER
`;

function createSchema(db, { legacy = false } = {}) {
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE message (${legacy ? LEGACY_MESSAGE_COLUMNS : FULL_MESSAGE_COLUMNS})`);
  db.exec(`CREATE TABLE handle (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT,
    service TEXT
  )`);
  db.exec(`CREATE TABLE chat (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
    guid TEXT,
    chat_identifier TEXT,
    display_name TEXT,
    is_filtered INTEGER DEFAULT 0,
    style INTEGER
  )`);
  db.exec(`CREATE TABLE chat_message_join (
    chat_id INTEGER,
    message_id INTEGER
  )`);
  db.exec(`CREATE TABLE chat_handle_join (
    chat_id INTEGER,
    handle_id INTEGER
  )`);
}

/**
 * @param {{dir:string, rows?:Array, chats?:Array, handles?:Array, legacy?:boolean}} opts
 * @returns {{dbPath:string, db:object}}
 */
function buildChatDbFixture({ dir, rows = [], chats = [], handles = [], legacy = false }) {
  const dbPath = path.join(dir, 'chat.db');
  const db = new Database(dbPath);
  createSchema(db, { legacy });

  const insertHandle = db.prepare('INSERT INTO handle (ROWID, id, service) VALUES (?, ?, ?)');
  for (const h of handles) insertHandle.run(h.rowid, h.id, h.service || 'iMessage');

  const insertChat = db.prepare('INSERT INTO chat (ROWID, guid, chat_identifier, display_name, is_filtered, style) VALUES (?, ?, ?, ?, ?, ?)');
  for (const c of chats) insertChat.run(c.rowid, c.guid, c.chat_identifier, c.display_name || null, c.is_filtered || 0, c.style || 45);

  const insertHandleJoin = db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)');
  for (const c of chats) {
    for (const handleRowid of c.participantHandleRowids || []) {
      insertHandleJoin.run(c.rowid, handleRowid);
    }
  }

  const messageCols = legacy
    ? ['ROWID', 'guid', 'text', 'attributedBody', 'date', 'is_from_me', 'service', 'item_type', 'associated_message_type', 'cache_has_attachments', 'handle_id']
    : ['ROWID', 'guid', 'text', 'attributedBody', 'date', 'is_from_me', 'service', 'item_type', 'associated_message_type', 'date_edited', 'is_empty', 'date_retracted', 'thread_originator_guid', 'cache_has_attachments', 'handle_id', 'message_summary_info'];
  const placeholders = messageCols.map(() => '?').join(', ');
  const insertMessage = db.prepare(`INSERT INTO message (${messageCols.join(', ')}) VALUES (${placeholders})`);
  const insertChatMessageJoin = db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)');

  for (const row of rows) {
    const values = {
      ROWID: row.rowid,
      guid: row.guid || `msg-${row.rowid}`,
      text: row.text === undefined ? null : row.text,
      attributedBody: row.attributedBody === undefined ? null : row.attributedBody,
      date: row.date === undefined ? 0 : row.date,
      is_from_me: row.is_from_me || 0,
      service: row.service || 'iMessage',
      item_type: row.item_type === undefined ? 0 : row.item_type,
      associated_message_type: row.associated_message_type === undefined ? 0 : row.associated_message_type,
      date_edited: row.date_edited === undefined ? 0 : row.date_edited,
      is_empty: row.is_empty === undefined ? 0 : row.is_empty,
      date_retracted: row.date_retracted === undefined ? 0 : row.date_retracted,
      thread_originator_guid: row.thread_originator_guid === undefined ? null : row.thread_originator_guid,
      cache_has_attachments: row.cache_has_attachments || 0,
      handle_id: row.handle_id === undefined ? null : row.handle_id,
      message_summary_info: row.message_summary_info === undefined ? null : row.message_summary_info,
    };
    insertMessage.run(...messageCols.map(col => values[col]));
    if (row.chatRowid !== undefined && row.chatRowid !== null) {
      insertChatMessageJoin.run(row.chatRowid, row.rowid);
    }
  }

  return { dbPath, db };
}

/**
 * Deterministic small world covering every exclusion/inclusion case.
 * Handles: 1=+15555550100, 2=friend@example.com, 3=12345 (short code)
 * Chats: 10=DM (handle 1), 11=group (handles 1,2, empty display_name), 12=junk (is_filtered=2)
 */
function seedDefault(db) {
  createSchema(db);

  db.prepare('INSERT INTO handle (ROWID, id, service) VALUES (?, ?, ?)').run(1, '+15555550100', 'iMessage');
  db.prepare('INSERT INTO handle (ROWID, id, service) VALUES (?, ?, ?)').run(2, 'friend@example.com', 'iMessage');
  db.prepare('INSERT INTO handle (ROWID, id, service) VALUES (?, ?, ?)').run(3, '12345', 'SMS');

  db.prepare('INSERT INTO chat (ROWID, guid, chat_identifier, display_name, is_filtered) VALUES (?, ?, ?, ?, ?)')
    .run(10, 'chat-dm', '+15555550100', null, 0);
  db.prepare('INSERT INTO chat (ROWID, guid, chat_identifier, display_name, is_filtered) VALUES (?, ?, ?, ?, ?)')
    .run(11, 'chat-group', 'group-chat', '', 0);
  db.prepare('INSERT INTO chat (ROWID, guid, chat_identifier, display_name, is_filtered) VALUES (?, ?, ?, ?, ?)')
    .run(12, 'chat-junk', 'junk-chat', null, 2);

  const joinHandle = db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)');
  joinHandle.run(10, 1);
  joinHandle.run(11, 1);
  joinHandle.run(11, 2);
  joinHandle.run(12, 1);

  const messageCols = ['ROWID', 'guid', 'text', 'attributedBody', 'date', 'is_from_me', 'service', 'item_type', 'associated_message_type', 'date_edited', 'is_empty', 'date_retracted', 'thread_originator_guid', 'cache_has_attachments', 'handle_id'];
  const placeholders = messageCols.map(() => '?').join(', ');
  const insertMessage = db.prepare(`INSERT INTO message (${messageCols.join(', ')}) VALUES (${placeholders})`);
  const insertChatMessageJoin = db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)');

  function addMessage(row) {
    const values = {
      ROWID: row.rowid,
      guid: row.guid || `msg-${row.rowid}`,
      text: row.text === undefined ? null : row.text,
      attributedBody: row.attributedBody === undefined ? null : row.attributedBody,
      date: row.date === undefined ? 0 : row.date,
      is_from_me: row.is_from_me || 0,
      service: row.service || 'iMessage',
      item_type: row.item_type === undefined ? 0 : row.item_type,
      associated_message_type: row.associated_message_type === undefined ? 0 : row.associated_message_type,
      date_edited: row.date_edited === undefined ? 0 : row.date_edited,
      is_empty: row.is_empty === undefined ? 0 : row.is_empty,
      date_retracted: row.date_retracted === undefined ? 0 : row.date_retracted,
      thread_originator_guid: row.thread_originator_guid === undefined ? null : row.thread_originator_guid,
      cache_has_attachments: row.cache_has_attachments || 0,
      handle_id: row.handle_id === undefined ? null : row.handle_id,
    };
    insertMessage.run(...messageCols.map(col => values[col]));
    if (row.chatRowid !== undefined && row.chatRowid !== null) {
      insertChatMessageJoin.run(row.chatRowid, row.rowid);
    }
  }

  // 1: plain DM message, included.
  addMessage({ rowid: 1, text: 'hey there', date: 700000000, handle_id: 1, chatRowid: 10 });
  // 2: typedstream-only message (no text column), included.
  addMessage({ rowid: 2, text: null, attributedBody: encodeAttributedBodyForTest('typed text'), date: 700000100, handle_id: 1, chatRowid: 10 });
  // 3: tapback (associated_message_type 2000), excluded.
  addMessage({ rowid: 3, text: 'Loved "hey there"', associated_message_type: 2000, date: 700000200, handle_id: 1, chatRowid: 10 });
  // 4: tapback removal (3001), excluded.
  addMessage({ rowid: 4, text: 'Removed a like', associated_message_type: 3001, date: 700000300, handle_id: 1, chatRowid: 10 });
  // 5: item_type=6 (e.g. group action), excluded.
  addMessage({ rowid: 5, text: 'added someone', item_type: 6, date: 700000400, handle_id: 1, chatRowid: 10 });
  // 6: unsent message (date_edited>0, is_empty=1), excluded.
  addMessage({ rowid: 6, text: null, date_edited: 700000500, is_empty: 1, date: 700000500, handle_id: 1, chatRowid: 10 });
  // 7: retracted message, excluded.
  addMessage({ rowid: 7, text: 'oops', date_retracted: 700000600, date: 700000600, handle_id: 1, chatRowid: 10 });
  // 8: message in the junk (filtered) chat, excluded.
  addMessage({ rowid: 8, text: 'junk chat message', date: 700000700, handle_id: 1, chatRowid: 12 });
  // 9: message on a service not requested by the caller (excluded by service filter in tests).
  addMessage({ rowid: 9, text: 'sms only', service: 'SMS', date: 700000800, handle_id: 3, chatRowid: null });
  // 10: message with no chat join at all, included.
  addMessage({ rowid: 10, text: 'no chat join', date: 700000900, handle_id: 2, chatRowid: null });
  // 11: group chat message, included.
  addMessage({ rowid: 11, text: 'group hello', date: 700001000, handle_id: 2, chatRowid: 11 });
  // 12: OTP-style message (last line "@example.com #747723"), included.
  addMessage({ rowid: 12, text: 'Your code is 747723\n@example.com #747723', date: 700001100, handle_id: 3, chatRowid: null, service: 'SMS' });
  // 13: late row -- higher ROWID but an older date than row 1, to prove ROWID ordering.
  addMessage({ rowid: 13, text: 'late arrival, old date', date: 1, handle_id: 1, chatRowid: 10 });

  return db;
}

/** Variant WITHOUT date_edited/date_retracted/thread_originator_guid/is_empty, for the column-probing test. */
function buildLegacyFixture({ dir }) {
  const dbPath = path.join(dir, 'chat-legacy.db');
  const db = new Database(dbPath);
  createSchema(db, { legacy: true });

  db.prepare('INSERT INTO handle (ROWID, id, service) VALUES (?, ?, ?)').run(1, '+15555550100', 'iMessage');
  db.prepare('INSERT INTO chat (ROWID, guid, chat_identifier, display_name, is_filtered) VALUES (?, ?, ?, ?, ?)')
    .run(10, 'chat-dm', '+15555550100', null, 0);
  db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)').run(10, 1);

  const messageCols = ['ROWID', 'guid', 'text', 'attributedBody', 'date', 'is_from_me', 'service', 'item_type', 'associated_message_type', 'cache_has_attachments', 'handle_id'];
  const placeholders = messageCols.map(() => '?').join(', ');
  db.prepare(`INSERT INTO message (${messageCols.join(', ')}) VALUES (${placeholders})`)
    .run(1, 'legacy-msg-1', 'legacy hello', null, 700000000, 0, 'iMessage', 0, 0, 0, 1);
  db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)').run(10, 1);

  return { dbPath, db };
}

module.exports = { buildChatDbFixture, seedDefault, buildLegacyFixture };
