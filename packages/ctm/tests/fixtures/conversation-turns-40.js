'use strict';

// Conversation-view turn-addressed history: a synthetic 40-turn Claude Code
// transcript, ingested through the REAL parser (_parseJsonlIntoMessages) and the REAL
// provider-adapter v2 commit path (commitProviderSnapshot) into a cloned temp DB.
//
// Shapes: turn 7 has 900 assistant text rows; turn 20 is a typed
// `/compact` prompt followed by an isCompactSummary user row; turns 30 and 31 are two human
// prompts 3 s apart whose answers all follow the second (queued second prompt); every other
// turn has 2-6 assistant text rows, a thinking block with empty content (reasoning_hidden)
// and one task-notification user row. Turn 12 also holds an AUTOMATIC compaction summary row
// (a human turn that contains a summary stays 'human'). Synthetic text only.
//
// The returned db is the raw handle; the caller must call require('../../db').closeDb() (and remove tmpDir).

const fs = require('node:fs');
const path = require('node:path');
const { cloneDb } = require('../helpers/temp-db');
const { _parseJsonlIntoMessages } = require('../../lib/jsonl-conversation-parser');
const { commitProviderSnapshot } = require('../../lib/conversation-provider-adapters');

const TURN_COUNT = 40;
const BASE_MS = Date.parse('2026-09-20T10:00:00.000Z');

function buildEntries(sessionId) {
  const entries = [];
  let seq = 0;
  let clock = BASE_MS;
  let parent = null;
  const uuid = () => `fx-${String(++seq).padStart(6, '0')}`;
  const stamp = (advanceMs) => { clock += advanceMs; return new Date(clock).toISOString(); };
  const base = (type, advanceMs) => {
    const id = uuid();
    const entry = { uuid: id, parentUuid: parent, sessionId, type, timestamp: stamp(advanceMs), isSidechain: false };
    parent = id;
    return entry;
  };
  const user = (text, advanceMs, extra = {}) => {
    entries.push({ ...base('user', advanceMs), message: { role: 'user', content: [{ type: 'text', text }] }, ...extra });
  };
  const assistant = (text, advanceMs, { thinking = false } = {}) => {
    const content = [];
    if (thinking) content.push({ type: 'thinking', thinking: '', signature: 'sig-fixture' });
    content.push({ type: 'text', text });
    entries.push({
      ...base('assistant', advanceMs),
      message: { role: 'assistant', model: 'claude-fixture', content },
    });
  };
  const notification = (turn) => user(
    `<task-notification><task-id>task-${turn}</task-id><summary>background step ${turn} finished</summary></task-notification>`,
    500,
  );

  for (let turn = 0; turn < TURN_COUNT; turn += 1) {
    if (turn === 20) {
      user('/compact', 60_000);
      user('This session is being continued from a previous conversation. Summary: synthetic fixture history.', 1000, { isCompactSummary: true });
      assistant(`Answer 1 to turn ${turn}.`, 1000, { thinking: true });
      notification(turn);
      continue;
    }
    user(`Synthetic prompt for turn ${turn}.`, turn === 31 ? 3000 : 60_000);
    if (turn === 30) continue; // queued second prompt: turn 30's answers follow turn 31's prompt
    const answers = turn === 7 ? 900 : (turn === 31 ? 4 : 2 + (turn % 5));
    for (let n = 0; n < answers; n += 1) {
      assistant(`Answer ${n + 1} to turn ${turn}.`, 800, { thinking: n === 0 });
    }
    // Turn 12: the session was AUTO-compacted mid-turn: a summary row inside a real human turn.
    if (turn === 12) {
      user('This session is being continued from a previous conversation. Summary: synthetic auto-compaction.', 1000, { isCompactSummary: true });
      assistant(`Answer after auto-compaction to turn ${turn}.`, 800);
    }
    notification(turn);
  }
  return entries;
}

async function buildTurnsFixture({ tmpDir } = {}) {
  if (!tmpDir) throw new Error('buildTurnsFixture requires { tmpDir }');
  fs.mkdirSync(tmpDir, { recursive: true });
  const sessionId = 'fixture-turns-40';
  const entries = buildEntries(sessionId);
  const jsonlPath = path.join(tmpDir, `${sessionId}.jsonl`);
  fs.writeFileSync(jsonlPath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');

  const messages = [];
  _parseJsonlIntoMessages(fs.readFileSync(jsonlPath, 'utf8'), messages, { sourceFile: jsonlPath });

  const dbModule = require('../../db');
  const db = cloneDb(tmpDir); // raw better-sqlite3 handle of the cloned db.js singleton
  const options = {
    storageAuthority: 'v2',
    sourceId: `claude:${sessionId}`,
    provider: 'claude',
    adapterKind: 'jsonl',
    canonicalSessionId: sessionId,
    parserVersion: 2,
    messages,
    observedHwm: { jsonlBytes: fs.statSync(jsonlPath).size },
    snapshotComplete: true,
    memberId: `${sessionId}.jsonl`,
    memberOrder: 1,
  };
  await commitProviderSnapshot(dbModule, options);

  const turnIds = db.prepare(
    `SELECT t.turn_id AS turn_id FROM conversation_text_items_v2 t
       JOIN conversation_item_placement_v2 p ON p.session_id = t.session_id AND p.stable_key = t.stable_key
      WHERE t.session_id = ? AND t.kind = 'user_prompt' AND t.provenance = 'human'
      ORDER BY p.position_key`,
  ).all(sessionId).map((row) => row.turn_id);
  return { db, sessionId, turnCount: TURN_COUNT, turnIds, jsonlPath };
}

module.exports = { buildTurnsFixture, buildEntries, TURN_COUNT };
