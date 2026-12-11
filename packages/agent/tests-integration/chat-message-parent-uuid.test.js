'use strict';

// The default chat's chat_messages get a durable parent_uuid edge so the conversation
// is a branchable parentUuid tree (the same model the session view uses).
// insertChatMessage defaults parent_uuid to the session's current head (linear append),
// honors an explicit parent (incl. null root / sibling), upserts by id, and
// listChatMessages surfaces the edge.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');

let tmpDir;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-chat-parent-'));
  brain.initDb(path.join(tmpDir, 'brain.db'));
});

afterEach(() => {
  try { brain.closeDb(true); } catch (_) {}
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('migration 20 adds the parent_uuid column to chat_messages', () => {
  const cols = brain.getDb().prepare("PRAGMA table_info(chat_messages)").all().map((c) => c.name);
  assert.ok(cols.includes('parent_uuid'), 'chat_messages has a parent_uuid column');
});

// Ids are monotonic (m1<m2<m3…) so that for same-second inserts the display order
// (listChatMessages: created_at ASC, id ASC) == insertion order — i.e. the head default
// chains messages in the order the user sees them. Real ids are uuids, but the same id
// tiebreak governs both the display and the head lookup, so the tree always matches the
// rendered thread.
test('insertChatMessage defaults parent_uuid to the session head (linear append)', () => {
  const m1 = brain.insertChatMessage({ id: 'm1', role: 'user', content: 'one', session_id: 's', channel: 'memda' });
  assert.equal(m1.parent_uuid, null, 'first message has no parent (root)');
  const m2 = brain.insertChatMessage({ id: 'm2', role: 'assistant', content: 'ans one', session_id: 's', channel: 'memda' });
  assert.equal(m2.parent_uuid, 'm1', 'assistant parents to the prior user message');
  const m3 = brain.insertChatMessage({ id: 'm3', role: 'user', content: 'two', session_id: 's', channel: 'memda' });
  assert.equal(m3.parent_uuid, 'm2', 'next user parents to the prior assistant');

  const byId = Object.fromEntries(brain.listChatMessages({ session_id: 's', channel: 'memda' }).map((r) => [r.id, r.parent_uuid]));
  assert.deepEqual(byId, { m1: null, m2: 'm1', m3: 'm2' });
});

test('insertChatMessage honors an explicit parent_uuid (an edit-resend sibling)', () => {
  brain.insertChatMessage({ id: 'm1', role: 'user', content: 'one', session_id: 's', channel: 'memda' });
  brain.insertChatMessage({ id: 'm2', role: 'assistant', content: 'ans one', session_id: 's', channel: 'memda' });
  brain.insertChatMessage({ id: 'm3', role: 'user', content: 'two', session_id: 's', channel: 'memda' });
  // Edit-resend: the new prompt is a SIBLING of m3 — same parent (m2), not the current head (m3).
  const m3b = brain.insertChatMessage({ id: 'm4', role: 'user', content: 'two edited', session_id: 's', channel: 'memda', parent_uuid: 'm2' });
  assert.equal(m3b.parent_uuid, 'm2', 'explicit parent wins over the head default');

  const byId = Object.fromEntries(brain.listChatMessages({ session_id: 's', channel: 'memda' }).map((r) => [r.id, r.parent_uuid]));
  assert.equal(byId.m3, 'm2');
  assert.equal(byId.m4, 'm2', 'm3 and m4 are siblings under m2');
});

test('insertChatMessage upserts by id (a re-sent same-id is not a duplicate)', () => {
  brain.insertChatMessage({ id: 'u1', role: 'user', content: 'hello', session_id: 's', channel: 'memda', parent_uuid: null });
  brain.insertChatMessage({ id: 'u1', role: 'user', content: 'hello (resent)', session_id: 's', channel: 'memda', parent_uuid: null });
  const rows = brain.listChatMessages({ session_id: 's', channel: 'memda' });
  assert.equal(rows.length, 1, 'same id collapses to one row');
  assert.equal(rows[0].content, 'hello (resent)', 'the latest write wins');
});

test('explicit null parent_uuid marks a root even when the session already has messages', () => {
  brain.insertChatMessage({ id: 'u1', role: 'user', content: 'one', session_id: 's', channel: 'memda' });
  brain.insertChatMessage({ id: 'a1', role: 'assistant', content: 'ans', session_id: 's', channel: 'memda' });
  const root2 = brain.insertChatMessage({ id: 'u2', role: 'user', content: 'fresh root', session_id: 's', channel: 'memda', parent_uuid: null });
  assert.equal(root2.parent_uuid, null, 'explicit null is honored as a root, not defaulted to the head');
});

// Migration 22: an upgrading user's pre-tree chat_messages have NO parent_uuid (the
// column was just added). backfillChatMessageParents chains each session in insertion
// order so the history renders as a (linear) tree instead of a pile of roots.
test('backfillChatMessageParents links pre-tree rows into a linear per-session chain', () => {
  const db = brain.getDb();
  // Simulate pre-migration rows: insert directly with parent_uuid NULL, two sessions.
  const ins = db.prepare("INSERT INTO chat_messages (id, role, content, channel, session_id, parent_uuid, created_at) VALUES (?, ?, ?, 'memda', ?, NULL, datetime('now'))");
  ins.run('a1', 'user', 'A one', 'A');
  ins.run('a2', 'assistant', 'A ans', 'A');
  ins.run('a3', 'user', 'A two', 'A');
  ins.run('b1', 'user', 'B one', 'B');
  ins.run('b2', 'assistant', 'B ans', 'B');

  brain.backfillChatMessageParents();

  const byId = Object.fromEntries(db.prepare('SELECT id, parent_uuid FROM chat_messages').all().map((r) => [r.id, r.parent_uuid]));
  // Each session is chained in insertion order; the first row of each stays a root.
  assert.equal(byId.a1, null, 'first of session A is a root');
  assert.equal(byId.a2, 'a1');
  assert.equal(byId.a3, 'a2');
  assert.equal(byId.b1, null, 'first of session B is a root (sessions do not cross-link)');
  assert.equal(byId.b2, 'b1');
});

test('backfillChatMessageParents({overwrite}) re-chains same-second rows into DISPLAY order', () => {
  const db = brain.getDb();
  // Reproduce the real bug: 4 rows in ONE session, same created_at, inserted in an order
  // (rowid) that disagrees with id (display) order. Seed parents the WRONG way (insertion
  // chain z<-y<-x where the display order is a<b<c<d) — a spurious fork.
  const ins = db.prepare("INSERT INTO chat_messages (id, role, content, channel, session_id, parent_uuid, created_at) VALUES (?, 'user', ?, 'memda', 'D', ?, '2026-01-01 00:00:00')");
  // insertion (rowid) order: d, b, a, c  → wrong chain d(root)<-b<-a<-c
  ins.run('d_id', 'd', null);
  ins.run('b_id', 'b', 'd_id');
  ins.run('a_id', 'a', 'b_id');
  ins.run('c_id', 'c', 'a_id');

  brain.backfillChatMessageParents(undefined, { overwrite: true });

  const byId = Object.fromEntries(db.prepare("SELECT id, parent_uuid FROM chat_messages WHERE session_id='D'").all().map((r) => [r.id, r.parent_uuid]));
  // Display order is id ASC: a < b < c < d → chain a(root) <- b <- c <- d, NO fork.
  assert.equal(byId.a_id, null, 'the display-first row (a) is the only root');
  assert.equal(byId.b_id, 'a_id');
  assert.equal(byId.c_id, 'b_id');
  assert.equal(byId.d_id, 'c_id');
  // exactly one root → no spurious fork
  const roots = db.prepare("SELECT count(*) c FROM chat_messages WHERE session_id='D' AND parent_uuid IS NULL").get().c;
  assert.equal(roots, 1);
});

test('backfillChatMessageParents is idempotent and never overwrites an existing edge', () => {
  const db = brain.getDb();
  // A real tree edit: t4 is a SIBLING of t3 under t2 (explicit parent), already set.
  // Monotonic ids so the same-second display order == insertion order.
  brain.insertChatMessage({ id: 't1', role: 'user', content: 'one', session_id: 'T', channel: 'memda' });
  brain.insertChatMessage({ id: 't2', role: 'assistant', content: 'ans', session_id: 'T', channel: 'memda' });
  brain.insertChatMessage({ id: 't3', role: 'user', content: 'two', session_id: 'T', channel: 'memda' });
  brain.insertChatMessage({ id: 't4', role: 'user', content: 'two edited', session_id: 'T', channel: 'memda', parent_uuid: 't2' });

  brain.backfillChatMessageParents();
  brain.backfillChatMessageParents(); // run twice — must be a no-op the second time

  const byId = Object.fromEntries(db.prepare("SELECT id, parent_uuid FROM chat_messages WHERE session_id = 'T'").all().map((r) => [r.id, r.parent_uuid]));
  assert.equal(byId.t1, null, 'root preserved');
  assert.equal(byId.t2, 't1');
  assert.equal(byId.t3, 't2');
  assert.equal(byId.t4, 't2', 'the real sibling edge is NOT clobbered into a linear chain');
});
