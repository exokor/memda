'use strict';

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { rebuildTurnIndexForSessions } = require('../lib/conversation-turn-index');
const { ensureSessionDurabilitySchema } = require('../lib/migrations/v33-session-durability');
const { buildResumeContext, renderPreface } = require('../lib/resume-from-store');
const { READ_POOL_OPS } = require('../lib/read-pool-op-registry');

const dbs = [];
let Database;
before(() => { Database = loadSqliteDriver({ source: 'resume-from-store-test' }); });
after(() => { for (const d of dbs) { try { d.close(); } catch { /* expected: already closed */ } } });

function freshDb() {
  const db = new Database(':memory:');
  dbs.push(db);
  ensureConversationStoreV2(db);
  db.exec(`CREATE TABLE IF NOT EXISTS conversation_sources (
    source_id TEXT PRIMARY KEY, canonical_session_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'active')`);
  return db;
}

// rows: [{ turn, kind, provenance?, text, at? }] in placement order.
function seed(db, sessionId, rows) {
  const ins = db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const place = db.prepare(`INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
    VALUES (?,?,?,1)`);
  db.transaction(() => {
    rows.forEach((r, i) => {
      const key = `${sessionId}:${i}`;
      ins.run(key, sessionId, r.turn, r.kind, r.text, Buffer.from(key), r.provenance || '', 'claude', r.at || (1_700_000_000_000 + i * 1000));
      place.run(sessionId, key, String(i + 1).padStart(8, '0'));
    });
  })();
  rebuildTurnIndexForSessions(db, [sessionId]);
}

const P = (turn, text, provenance = 'human') => ({ turn, kind: 'user_prompt', provenance, text });
const F = (turn, text) => ({ turn, kind: 'assistant_final', text });

test('only user/assistant roles, alternating, no reasoning/harness/subagent text; summary is not a message', () => {
  const db = freshDb();
  const rows = [
    P('t1', 'first human prompt'),
    { turn: 't1', kind: 'assistant_reasoning', text: 'SECRET-REASONING' },
    { turn: 't1', kind: 'reasoning_hidden', text: '' },
    { turn: 't1', kind: 'assistant_progress', text: 'progress-in-final-turn' },
    F('t1', 'final answer one'),
    { turn: 't1', kind: 'assistant_progress_summary', text: 'PROGRESS-SUMMARY' },
    { turn: 't1', kind: 'assistant_context_summary', text: 'COMPACTION-SUMMARY-TEXT' },
    { turn: 't1', kind: 'context_note', provenance: 'compaction', text: 'OLD-COMPACTION-NOTE' },
    ...['harness_context', 'local_command', 'skill_load', 'task_notification', 'peer', 'interrupted', 'subagent']
      .map((p) => ({ turn: 't1', kind: 'context_note', provenance: p, text: `NOTE-${p}` })),
    P('t1', 'HARNESS-PROMPT', 'harness_context'),
    P('t1', 'SUBAGENT-PROMPT', 'subagent'),
    P('t2', 'second human prompt'),
    { turn: 't2', kind: 'assistant_progress', text: 'progress-only turn answer' },
    P('t3', 'third prompt'),
    F('t3', 'final three'),
    F('t3', 'final three b'),
  ];
  seed(db, 's1', rows);
  const out = buildResumeContext(db, { ctmSessionId: 's1' });
  const roles = out.messages.map((m) => m.role);
  assert.ok(roles.every((r) => r === 'user' || r === 'assistant'));
  roles.forEach((r, i) => { if (i) assert.notEqual(r, roles[i - 1]); });
  assert.equal(out.messages[0].role, 'user');
  assert.ok(out.messages[0].text.startsWith('[CTM] This session continues "first human prompt"'), 'preface first, title from first prompt');
  const all = out.messages.slice(1).map((m) => m.text).join('\n') + out.messages[0].text.split('Summary of earlier work:')[0];
  for (const banned of ['SECRET-REASONING', 'PROGRESS-SUMMARY', 'COMPACTION-SUMMARY-TEXT', 'OLD-COMPACTION-NOTE',
    'NOTE-', 'HARNESS-PROMPT', 'SUBAGENT-PROMPT', 'progress-in-final-turn']) {
    assert.ok(!all.includes(banned), `${banned} must not be written`);
  }
  assert.ok(all.includes('progress-only turn answer'), 'progress is written when the turn has no final');
  assert.ok(all.includes('final three\n\nfinal three b'), 'same-role rows merge');
  assert.equal(out.coverage.summary, 'present');
  assert.ok(out.messages[0].text.includes('\n\nSummary of earlier work:\nCOMPACTION-SUMMARY-TEXT'));
  assert.equal(out.messages.filter((m) => m.text.includes('COMPACTION-SUMMARY-TEXT')).length, 1);
  assert.ok(out.messages[0].text.includes('first human prompt'), 'preface merged with the first user message');
  assert.equal(out.coverage.turnsTotal, 3);
  assert.equal(out.coverage.turnsIncluded, 3);
});

test('a compaction context_note is the summary when no assistant_context_summary exists', () => {
  const db = freshDb();
  seed(db, 's1', [P('t1', 'hi'), F('t1', 'yo'), { turn: 't1', kind: 'context_note', provenance: 'compaction', text: 'NOTE-SUMMARY' }]);
  const out = buildResumeContext(db, { ctmSessionId: 's1' });
  assert.ok(out.messages[0].text.includes('Summary of earlier work:\nNOTE-SUMMARY'));
  assert.equal(out.messages.filter((m) => m.text.includes('NOTE-SUMMARY')).length, 1);
});

test('400 turns / >2 MB of prose stays inside the budget with whole turns, newest and first prompt kept', () => {
  const db = freshDb();
  const rows = [];
  const prose = (n) => `${'lorem ipsum dolor sit amet '.repeat(80)}#${n}`;
  for (let t = 0; t < 400; t += 1) {
    const id = `t${String(t).padStart(3, '0')}`;
    rows.push(P(id, `PROMPT-${t} ${prose(t)}`), { turn: id, kind: 'assistant_final', text: `ANSWER-${t}-a ${prose(t)}` },
      { turn: id, kind: 'assistant_final', text: `ANSWER-${t}-b ${prose(t)}` });
  }
  seed(db, 's1', rows);
  const total = rows.reduce((s, r) => s + Buffer.byteLength(r.text), 0);
  assert.ok(total >= 2 * 1024 * 1024, `fixture is ${total} bytes`);
  const out = buildResumeContext(db, { ctmSessionId: 's1' });
  const text = out.messages.map((m) => m.text).join('\n\n');
  assert.ok(text.startsWith('[CTM] This session continues'));
  const outBytes = Buffer.byteLength(text);
  assert.ok(out.coverage.estimatedTokens <= 120000);
  assert.ok(outBytes <= 2 * (1 << 20));
  assert.ok(text.includes('PROMPT-399 '), 'newest turn included');
  assert.ok(text.includes('PROMPT-0 '), 'first human prompt included');
  // Every included turn is whole; included turns are contiguous from the newest.
  const nums = [...text.replace(/^[^]*?Before editing/, '').matchAll(/PROMPT-(\d+) /g)].map((m) => Number(m[1]));
  assert.deepEqual(nums, [...nums].sort((a, b) => a - b), 'chronological');
  const wholeTurns = nums.filter((n) => n !== 0 || out.coverage.turnsIncluded === 400);
  for (const n of nums) {
    if (n === 0 && out.coverage.turnsIncluded < 400) continue; // the pinned first prompt is a lone prompt
    assert.ok(text.includes(`ANSWER-${n}-a `) && text.includes(`ANSWER-${n}-b `), `turn ${n} is whole`);
  }
  assert.equal(wholeTurns.length, out.coverage.turnsIncluded);
  assert.ok(out.coverage.turnsIncluded > 0 && out.coverage.turnsIncluded < 400);
  const stamps = out.messages.map((m) => m.timestamp);
  assert.deepEqual(stamps, [...stamps].sort());
});

test('a newest turn larger than the budget keeps its prompt and its last assistant rows', () => {
  const db = freshDb();
  const rows = [P('t1', 'older prompt'), F('t1', 'older answer'), P('t2', 'NEWEST-PROMPT')];
  for (let i = 0; i < 40; i += 1) rows.push(F('t2', `ROW-${String(i).padStart(2, '0')} ${'x'.repeat(2000)}`));
  seed(db, 's1', rows);
  const out = buildResumeContext(db, { ctmSessionId: 's1', budgetTokens: 5000 });
  const text = out.messages.map((m) => m.text).join('\n\n');
  assert.equal(out.coverage.turnsIncluded, 1);
  assert.ok(text.includes('NEWEST-PROMPT'));
  assert.ok(text.includes('ROW-39 '), 'last assistant row kept');
  assert.ok(!text.includes('ROW-00 '), 'middle rows trimmed');
  assert.ok(out.coverage.estimatedTokens <= 5000);
  assert.ok(!text.includes('older answer'), 'older turn not included');
});

test('storeComplete no / yes / unknown', () => {
  const cases = [
    ['no', [['a', 5, 10]], 'no'],
    ['yes', [['a', 10, 10], ['b', 7, 7]], 'yes'],
    ['unknown', [], 'unknown'],
    ['mixed missing cursor', [['a', 10, 10], ['b', null, null]], 'unknown'],
  ];
  for (const [label, sources, want] of cases) {
    const db = freshDb();
    seed(db, 's1', [P('t1', 'hi'), F('t1', 'yo')]);
    sources.forEach(([id, off, size]) => {
      db.prepare("INSERT INTO conversation_sources (source_id, canonical_session_id, state) VALUES (?,?, 'active')").run(id, 's1');
      if (off != null) {
        db.prepare(`INSERT INTO conversation_ingest_cursor_v2
          (source_id, provider, source_fingerprint, byte_offset, source_size, parser_version, accepted_digest, updated_at_ms)
          VALUES (?, 'claude', 'f', ?, ?, 1, x'00', 1)`).run(id, off, size);
      }
    });
    assert.equal(buildResumeContext(db, { ctmSessionId: 's1' }).coverage.storeComplete, want, label);
  }
});

test('an 8,192-character summary is truncated; 8,191 present; none absent', () => {
  for (const [len, want] of [[8192, 'truncated'], [8191, 'present'], [0, 'absent']]) {
    const db = freshDb();
    const rows = [P('t1', 'hi'), F('t1', 'yo')];
    if (len) rows.push({ turn: 't1', kind: 'assistant_context_summary', text: 'a'.repeat(len) });
    seed(db, 's1', rows);
    assert.equal(buildResumeContext(db, { ctmSessionId: 's1' }).coverage.summary, want, `len ${len}`);
  }
});

test('an empty session and a session with no human prompt return no messages without throwing', () => {
  const db = freshDb();
  const empty = buildResumeContext(db, { ctmSessionId: 'nope' });
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.coverage.turnsIncluded, 0);
  seed(db, 's2', [{ turn: 't1', kind: 'assistant_final', text: 'orphan' }]);
  const noPrompt = buildResumeContext(db, { ctmSessionId: 's2' });
  assert.deepEqual(noPrompt.messages, []);
  assert.equal(noPrompt.coverage.turnsIncluded, 0);
  assert.equal(noPrompt.coverage.turnsTotal, 1);
});

test('an agent id maps to the CTM owner id through the core handle and records which was used', () => {
  const db = freshDb();
  seed(db, 'ctm-1', [P('t1', 'hi'), F('t1', 'yo')]);
  const core = new Database(':memory:');
  dbs.push(core);
  core.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT)');
  core.prepare('INSERT INTO agent_sessions VALUES (?,?)').run('agent-9', 'ctm-1');
  const viaAgent = buildResumeContext(db, { ctmSessionId: 'agent-9', coreDb: core });
  assert.equal(viaAgent.owner.resolvedFrom, 'agent');
  assert.equal(viaAgent.coverage.turnsIncluded, 1);
  assert.equal(buildResumeContext(db, { ctmSessionId: 'ctm-1', coreDb: core }).owner.resolvedFrom, 'ctm');
});

test('renderPreface matches section 6.4 byte for byte for all variants', () => {
  const base = { turnsIncluded: 3, turnsTotal: 9, firstIncludedAt: '2026-09-01T00:00:00.000Z', lastIncludedAt: '2026-09-02T00:00:00.000Z' };
  const expected = (sentence, block) => `[CTM] This session continues "My task" from history stored by CTM. The original transcript
is not available, so this is a reconstruction.

Included below: 3 of 9 turns, verbatim, from 2026-09-01T00:00:00.000Z to 2026-09-02T00:00:00.000Z.
Not included: tool outputs, images, and reasoning. ${sentence}

Before editing anything: re-read the files you intend to change and check \`git status\` and
\`git log -5\`. Treat statements below about file contents or test results as unverified.${block}`;
  const sentences = {
    yes: 'The stored copy is complete.',
    no: 'The stored copy is known to be incomplete.',
    unknown: 'Whether the stored copy is complete is unknown.',
  };
  for (const [key, sentence] of Object.entries(sentences)) {
    assert.equal(renderPreface({ title: 'My task', coverage: { ...base, storeComplete: key }, summaryText: '' }), expected(sentence, ''));
  }
  assert.equal(
    renderPreface({ title: 'My task', coverage: { ...base, storeComplete: 'yes' }, summaryText: 'did A and B' }),
    expected(sentences.yes, '\n\nSummary of earlier work:\ndid A and B'),
  );
});

test('the read-pool op is declared with fixed byte bounds', () => {
  const op = READ_POOL_OPS.buildResumeContext;
  assert.ok(op);
  assert.equal(op.class, 'service');
  assert.equal(op.expectedMs, 3000);
  assert.equal(op.maxInputBytes, 4 * 1024);
  assert.equal(op.maxOutputBytes, 2 * 1024 * 1024 + 64 * 1024);
  assert.equal(op.interactiveEligible, true);
});

test('the title comes from ctm_sessions on the core handle, capped at 200 characters; missing table falls back to the prompt', () => {
  const db = freshDb();
  seed(db, 'ctm-1', [P('t1', 'fallback prompt words'), F('t1', 'yo')]);
  const core = new Database(':memory:');
  dbs.push(core);
  core.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT)');
  assert.ok(buildResumeContext(db, { ctmSessionId: 'ctm-1', coreDb: core }).messages[0].text.includes('continues "fallback prompt words"'));
  core.exec('CREATE TABLE ctm_sessions (id TEXT, title TEXT)');
  core.prepare('INSERT INTO ctm_sessions VALUES (?,?)').run('ctm-1', 'T'.repeat(300));
  assert.ok(buildResumeContext(db, { ctmSessionId: 'ctm-1', coreDb: core }).messages[0].text.includes(`continues "${'T'.repeat(200)}" from`));
});

test('turnsTotal counts only human turns', () => {
  const db = freshDb();
  seed(db, 's1', [
    { turn: 'setup', kind: 'context_note', provenance: 'harness_context', text: 'setup note' },
    P('t1', 'hi'), F('t1', 'yo'),
    P('t2', '/compact'), { turn: 't2', kind: 'assistant_context_summary', text: 'sum' },
  ]);
  const out = buildResumeContext(db, { ctmSessionId: 's1' });
  assert.equal(out.coverage.turnsTotal, 1);
  assert.equal(out.coverage.turnsIncluded, 1);
});

test('a read-only handle with visible rows but no index rows throws turn_index_missing', () => {
  const db = freshDb();
  seed(db, 's1', [P('t1', 'hi'), F('t1', 'yo')]);
  db.exec("DELETE FROM conversation_turn_index_v2 WHERE session_id = 's1'");
  const ro = Object.create(db, { readonly: { value: true } });
  assert.throws(() => buildResumeContext(ro, { ctmSessionId: 's1' }), (e) => e.code === 'turn_index_missing');
  assert.equal(buildResumeContext(db, { ctmSessionId: 's1' }).coverage.turnsIncluded, 1, 'a writable handle heals');
});

// ---- The action digest block ----

function withDigest(db, sessionId, rows) {
  ensureSessionDurabilitySchema(db);
  const ins = db.prepare(`INSERT INTO session_action_digest (session_id, turn_id, source_path, source_size, started_at_ms, ended_at_ms,
    calls_total, errors_total, output_bytes, digest_json, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const r of rows) {
    const doc = { calls: { shell: 0, read: 0, edit: 0, search: 0, web: 0, mcp: 0, agent: 0, other: 0, ...(r.calls || {}) }, edited: r.edited || [], failed: r.failed || [], lastTest: r.lastTest || null, agents: [] };
    const total = Object.values(doc.calls).reduce((a, b) => a + b, 0);
    ins.run(sessionId, r.turn, '/p/x.jsonl', 1, 1, 2, total, r.errors || 0, 10, JSON.stringify(doc), 1);
  }
}
const DIGEST_HEADER = '\n\nActions recorded in the included turns:\n';

test('six turns whose prose never names the edited files: the preface lists both paths', () => {
  const db = freshDb();
  seed(db, 's1', [
    P('t1', 'please fix the prompts page'), F('t1', 'Done, the page is fixed.'),
    P('t2', 'now the chat'), F('t2', 'Chat updated.'),
    P('t3', 'run the tests'), F('t3', 'They pass.'),
    P('t4', 'tidy up'), F('t4', 'Tidied.'),
    P('t5', 'one more thing'), F('t5', 'Finished.'),
    P('t6', 'thanks'), F('t6', 'Welcome.'),
  ]);
  withDigest(db, 's1', [
    { turn: 't1', calls: { edit: 2, read: 3 }, edited: [{ path: 'public/prompts.html', n: 2, add: 14, rem: 3 }] },
    { turn: 't2', calls: { edit: 1, shell: 2 }, errors: 1, edited: [{ path: 'packages/agent/chat.js', n: 1, add: 5, rem: 5 }], failed: [{ cmd: 'npm test', exit: 1 }],
      lastTest: { cmd: 'node --test tests/chat.test.js', status: 'error' } },
  ]);
  const out = buildResumeContext(db, { ctmSessionId: 's1' });
  const preface = out.messages[0].text;
  assert.ok(preface.includes(`${DIGEST_HEADER}- please fix the prompts page: 5 calls (read=3, edit=2), 0 errors; edited public/prompts.html (+14/\u22123)\n`), preface);
  assert.ok(preface.includes('packages/agent/chat.js (+5/\u22125); failed: npm test (exit 1); last test: node --test tests/chat.test.js error'), preface);
  assert.equal(out.coverage.actionDigest, 'present');
  const prose = out.messages.slice(1).map((m) => m.text).join('\n');
  assert.ok(!prose.includes('prompts.html') && !prose.includes('chat.js'), 'the prose alone never named them');
});

test('actionDigest is absent without rows or without the table; rows of turns that are not included are not shown', () => {
  const db = freshDb();
  seed(db, 's1', [P('t1', 'hi'), F('t1', 'yo'), P('t2', 'again'), F('t2', 'sure')]);
  const plain = buildResumeContext(db, { ctmSessionId: 's1' });
  assert.equal(plain.coverage.actionDigest, 'absent');
  assert.ok(!plain.messages[0].text.includes('Actions recorded'));
  withDigest(db, 's1', [{ turn: 'elsewhere', calls: { edit: 1 }, edited: [{ path: 'never/shown.js', n: 1, add: 1, rem: 0 }] }]);
  const other = buildResumeContext(db, { ctmSessionId: 's1' });
  assert.equal(other.coverage.actionDigest, 'absent');
  assert.ok(!other.messages[0].text.includes('never/shown.js'));
});

test('a long path is truncated from the left with an ellipsis and no line exceeds 240 characters', () => {
  const db = freshDb();
  seed(db, 's1', [P('t1', 'big edit'), F('t1', 'done')]);
  const edited = Array.from({ length: 20 }, (_, i) => ({ path: `/very/long/${'d'.repeat(120)}/file-${i}.js`, n: 1, add: 1, rem: 1 }));
  withDigest(db, 's1', [{ turn: 't1', calls: { edit: 20, shell: 1 }, errors: 1, edited, failed: [{ cmd: 'x'.repeat(120), exit: 7 }],
    lastTest: { cmd: 'npm test '.repeat(20), status: 'error' } }]);
  const block = buildResumeContext(db, { ctmSessionId: 's1' }).messages[0].text.split(DIGEST_HEADER)[1];
  const line = block.split('\n')[0];
  assert.ok(line.length <= 240, `line is ${line.length} chars`);
  assert.ok(line.includes('\u2026') && line.includes('file-0.js (+1/\u22121)'), line);
  assert.ok(line.includes('failed: ') && line.includes('(exit 7)') && line.includes('last test: '), 'the failure and the test survive the path budget');
});

test('400 turns with a digest row for every turn: the block counts against the budget, total stays under 120,000 tokens', () => {
  const db = freshDb();
  const rows = [];
  const prose = (n) => `${'lorem ipsum dolor sit amet '.repeat(80)}#${n}`;
  const digest = [];
  for (let t = 0; t < 400; t += 1) {
    const id = `t${String(t).padStart(3, '0')}`;
    rows.push(P(id, `PROMPT-${t} ${prose(t)}`), F(id, `ANSWER-${t}-a ${prose(t)}`), F(id, `ANSWER-${t}-b ${prose(t)}`));
    digest.push({ turn: id, calls: { edit: 3, shell: 4, read: 5 }, errors: 1, edited: Array.from({ length: 6 }, (_, i) => ({ path: `src/module-${t}/file-${i}.js`, n: 2, add: 10, rem: 4 })),
      failed: [{ cmd: 'npm test', exit: 1 }], lastTest: { cmd: 'node --test tests/a.test.js', status: 'ok' } });
  }
  seed(db, 's1', rows);
  const without = buildResumeContext(db, { ctmSessionId: 's1' });
  withDigest(db, 's1', digest);
  const out = buildResumeContext(db, { ctmSessionId: 's1' });
  const text = out.messages.map((m) => m.text).join('\n\n');
  assert.equal(out.coverage.actionDigest, 'present');
  assert.ok(out.coverage.estimatedTokens <= 120000, `${out.coverage.estimatedTokens} tokens`);
  assert.ok(Buffer.byteLength(text) <= 120000 * 4 && Buffer.byteLength(text) <= 2 * (1 << 20));
  assert.ok(out.coverage.turnsIncluded <= without.coverage.turnsIncluded, 'the block took budget from the prose');
  assert.equal(text.split('Actions recorded in the included turns:').length, 2, 'one header');
  const lines = out.messages[0].text.split(DIGEST_HEADER)[1].split('\n\n')[0].split('\n').filter((l) => l.startsWith('- '));
  assert.ok(lines.length >= out.coverage.turnsIncluded - 1 && lines.every((l) => l.length <= 240));
  assert.ok(text.includes('PROMPT-399 ') && text.includes('PROMPT-0 '), 'newest turn and first prompt kept');
});

test('a newest turn larger than the budget still gets its digest line when there is room, and stays inside the budget', () => {
  const db = freshDb();
  const rows = [P('t1', 'older prompt'), F('t1', 'older answer'), P('t2', 'NEWEST-PROMPT')];
  for (let i = 0; i < 40; i += 1) rows.push(F('t2', `ROW-${String(i).padStart(2, '0')} ${'x'.repeat(2000)}`));
  seed(db, 's1', rows);
  withDigest(db, 's1', [{ turn: 't2', calls: { edit: 1 }, edited: [{ path: 'only/in/digest.js', n: 1, add: 1, rem: 0 }] }]);
  const out = buildResumeContext(db, { ctmSessionId: 's1', budgetTokens: 5000 });
  assert.equal(out.coverage.actionDigest, 'present');
  assert.ok(out.messages[0].text.includes('only/in/digest.js'));
  assert.ok(out.coverage.estimatedTokens <= 5000);
});
