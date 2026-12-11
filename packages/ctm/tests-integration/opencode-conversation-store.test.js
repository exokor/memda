'use strict';

// lib/opencode-conversation-store reads OpenCode's single SQLite DB (session/message/part) and
// reconstructs a session's conversation as the normalized {role,text,timestamp,metadata} array the
// renderer expects — text, reasoning, and tool parts in time order. Asserts the store reader,
// the cwd resolution query, and the cheap per-session signature gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const store = require('../lib/opencode-conversation-store');

// Build a minimal opencode.db with the real schema subset the reader touches.
function writeOpencodeDb(dbPath, { sessionId, directory, model, messages }) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, slug TEXT, title TEXT, model TEXT, agent TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
    `);
    const times = messages.map((_, i) => 1782503672000 + i * 1000);
    db.prepare('INSERT INTO session (id, directory, slug, title, model, agent, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?)')
      .run(sessionId, directory, 'slug', 'A Title', JSON.stringify(model), 'build', times[0], times[times.length - 1] + 5000);
    const insM = db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)');
    const insP = db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)');
    messages.forEach((m, mi) => {
      const mid = `msg_${mi}`;
      const data = { role: m.role };
      if (m.tokens) data.tokens = m.tokens;
      if (m.cost != null) data.cost = m.cost;
      insM.run(mid, sessionId, times[mi], JSON.stringify(data));
      (m.parts || []).forEach((p, pi) => {
        insP.run(`prt_${mi}_${pi}`, mid, sessionId, times[mi] + pi, JSON.stringify(p));
      });
    });
  } finally { db.close(); }
}

test('loadOpencodeSession normalizes text, reasoning, and tool parts in order', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-store-')));
  const dbPath = path.join(tmp, 'opencode.db');
  try {
    writeOpencodeDb(dbPath, {
      sessionId: 'ses_abc',
      directory: '/work/proj',
      model: { id: 'kimi-k2.7-code-highspeed', providerID: 'moonshotai' },
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'fix the bug' }] },
        { role: 'assistant', parts: [
          { type: 'reasoning', text: 'thinking about it' },
          { type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { cmd: 'ls' }, output: 'a.js\nb.js' } },
          { type: 'step-finish', tokens: { total: 5 } },
          { type: 'text', text: 'done' },
        ] },
      ],
    });

    const s = store.loadOpencodeSession(dbPath, 'ses_abc');
    assert.ok(s, 'session loads');
    assert.equal(s.model_provider, 'moonshotai');
    assert.equal(s.model_id, 'kimi-k2.7-code-highspeed');
    assert.equal(s.directory, '/work/proj');

    const kinds = s.messages.map(m => (m.metadata && m.metadata.kind) || m.role);
    // user text, reasoning, tool_call, tool_result, assistant text
    assert.deepEqual(kinds, ['user', 'reasoning', 'tool_call', 'tool_result', 'assistant']);
    assert.equal(s.messages[0].text, 'fix the bug');
    assert.equal(s.messages[4].text, 'done');
    assert.match(s.messages[2].text, /bash/);
    assert.match(s.messages[3].text, /a\.js/);

    const fields = store.opencodeSessionToConversationFields(s);
    assert.equal(fields.user_msg_count, 1);
    assert.equal(fields.assistant_msg_count, 1, 'only the real assistant text counts, not tool/reasoning system rows');
    assert.equal(fields.first_message, 'fix the bug');
    assert.equal(fields.first_assistant_text, 'done');
    assert.equal(fields.model_provider, 'moonshotai');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('loadOpencodeSession carries assistant token usage and cost metadata', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-usage-')));
  const dbPath = path.join(tmp, 'opencode.db');
  try {
    writeOpencodeDb(dbPath, {
      sessionId: 'ses_usage_a',
      directory: '/work/proj',
      model: { id: 'claude-opus-4-8', providerID: 'anthropic' },
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'one' }] },
        { role: 'assistant',
          tokens: { input: 100, output: 40, reasoning: 7, cache: { read: 300, write: 20 } },
          cost: 0.0123,
          parts: [{ type: 'text', text: 'two' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'usage-less assistant' }] },
      ],
    });

    const db = new Database(dbPath);
    try {
      db.prepare('INSERT INTO session (id, directory, slug, title, model, agent, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?)')
        .run('ses_usage_b', '/work/proj', 'slug-b', 'Other', JSON.stringify({ id: 'm', providerID: 'p' }), 'build', 1782503679000, 1782503680000);
      const insM = db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)');
      const insP = db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)');
      insM.run('msg_b0', 'ses_usage_b', 1782503679000, JSON.stringify({ role: 'user' }));
      insP.run('prt_b0', 'msg_b0', 'ses_usage_b', 1782503679000, JSON.stringify({ type: 'text', text: 'other one' }));
      insM.run('msg_b1', 'ses_usage_b', 1782503680000, JSON.stringify({
        role: 'assistant',
        tokens: { input: 3, output: 4, reasoning: 0, cache: { read: 5, write: 6 } },
        cost: 0.0002,
      }));
      insP.run('prt_b1', 'msg_b1', 'ses_usage_b', 1782503680000, JSON.stringify({ type: 'text', text: 'other two' }));
      insM.run('msg_b2', 'ses_usage_b', 1782503681000, JSON.stringify({ role: 'assistant' }));
      insP.run('prt_b2', 'msg_b2', 'ses_usage_b', 1782503681000, JSON.stringify({ type: 'text', text: 'other three' }));
    } finally {
      db.close();
    }

    const s = store.loadOpencodeSession(dbPath, 'ses_usage_a');
    assert.ok(s, 'session loads');
    assert.equal(s.messages.length, 3, 'usage-less assistant message still imports normally');
    const usage = s.messages[1].metadata && s.messages[1].metadata.usage;
    assert.deepEqual(usage, {
      input_tokens: 100,
      output_tokens: 40,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 20,
      reasoning_output_tokens: 7,
    });
    assert.equal(s.messages[1].metadata.costUsd, 0.0123);
    assert.equal(s.messages[2].metadata.usage, undefined, 'missing OpenCode usage is tolerated per message');

    const other = store.loadOpencodeSession(dbPath, 'ses_usage_b');
    assert.ok(other);
    assert.equal(other.messages.length, 3, 'second fixture session also loads');
    assert.equal(other.messages[1].metadata.usage.input_tokens, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('listOpencodeSessionsForCwd + sessionSignature resolve and gate freshness', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-sig-')));
  const dbPath = path.join(tmp, 'opencode.db');
  try {
    writeOpencodeDb(dbPath, {
      sessionId: 'ses_xyz',
      directory: '/work/proj',
      model: { id: 'm', providerID: 'p' },
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    });

    const found = store.listOpencodeSessionsForCwd(dbPath, '/work/proj');
    assert.equal(found.length, 1);
    assert.equal(found[0].id, 'ses_xyz');
    assert.equal(store.listOpencodeSessionsForCwd(dbPath, '/no/such').length, 0);

    const sig1 = store.sessionSignature(dbPath, 'ses_xyz');
    assert.ok(sig1, 'signature computed');
    assert.equal(store.sessionSignature(dbPath, 'ses_xyz'), sig1, 'stable when unchanged');

    // Append a part → signature must change.
    const db = new Database(dbPath);
    db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)')
      .run('prt_new', 'msg_0', 'ses_xyz', 1782503699000, JSON.stringify({ type: 'text', text: 'more' }));
    db.close();
    assert.notEqual(store.sessionSignature(dbPath, 'ses_xyz'), sig1, 'signature bumps after a new part');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
