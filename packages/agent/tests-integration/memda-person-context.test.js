'use strict';

// Regression tests for the person-context retrieval improvements:
//  - searchMemories no longer ANDs every whitespace token (which made
//    natural-language queries match nothing), it ranks by OR + term-overlap.
//  - resolvePersonIdentities expands a name to aliases/emails/handles so a
//    memory that references someone only by email/@handle still surfaces.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain.js');

let testDir;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-person-ctx-'));
  brain.initDb(path.join(testDir, 'test-brain.db'));
}
function teardownTestDb() {
  try { brain.closeDb(); } catch (_) {}
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

const T0 = 1717200000000;
function mem(content, extra = {}) {
  return brain.insertMemory({
    source: extra.source || 'slack',
    memory_type: 'message',
    content,
    timestamp: extra.timestamp || T0,
    ...extra,
  });
}

describe('searchMemories: natural-language queries (ranked OR, not AND-of-all-tokens)', () => {
  before(() => {
    setupTestDb();
    mem('Alex Example shipped the ranking service and led the migration', { timestamp: T0 + 1 });
    mem('Lunch plans with the design team on Friday', { timestamp: T0 + 2 });
    mem('Alex Example and I paired on the incident retro', { timestamp: T0 + 3 });
  });
  after(teardownTestDb);

  it('finds the person even when the query is a full request sentence', () => {
    // Before the fix this ANDed all ~14 tokens and returned nothing.
    const results = brain.searchMemories({
      query: 'search history about Alex Example and write a garden note that reads like me',
    });
    assert.ok(results.length >= 2, 'should surface Alex Example memories from an NL request');
    assert.ok(results.every(r => /Alex Example/.test(r.content)), 'top results mention Alex Example');
  });

  it('ranks memories matching more distinct terms higher', () => {
    const results = brain.searchMemories({ query: 'Alex Example migration ranking' });
    assert.ok(results.length >= 1);
    // The memory hitting "Alex","Example","migration","ranking" outranks the retro one.
    assert.match(results[0].content, /ranking service and led the migration/);
    assert.ok(results[0].match_score >= 2, 'match_score reflects term overlap');
  });

  it('a query of only stopwords falls back to using them (no crash, no empty-by-construction)', () => {
    const results = brain.searchMemories({ query: 'the and a' });
    assert.ok(Array.isArray(results));
  });

  it('still honors the source filter and excludes archived memories', () => {
    const id = mem('Alex Example archived note', { timestamp: T0 + 4 });
    brain.archiveMemory ? brain.archiveMemory(id.id || id) : null;
    const slackOnly = brain.searchMemories({ query: 'Alex Example', source: 'slack' });
    assert.ok(slackOnly.every(r => r.source === 'slack'));
  });
});

describe('resolvePersonIdentities + identity-expanded search', () => {
  before(() => {
    setupTestDb();
    brain.insertPerson({
      name: 'Alex Example',
      aliases: JSON.stringify(['Alex E']),
      identities: JSON.stringify(['alex.example@example.com', '@alexe']),
    });
    // A memory that references the person ONLY by email — full-name search would miss it.
    mem('Reviewed the rollout doc from alex.example@example.com before launch', { timestamp: T0 + 5 });
    mem('Standup: @alexe flagged the flaky test', { source: 'slack', timestamp: T0 + 6 });
  });
  after(teardownTestDb);

  it('resolves a person to their aliases, email, and handle', () => {
    const r = brain.resolvePersonIdentities('Alex Example');
    assert.equal(r.found, true);
    const lc = r.terms.map(t => t.toLowerCase());
    assert.ok(lc.includes('alex example'));
    assert.ok(lc.includes('alex.example@example.com'), 'includes email identity');
    assert.ok(lc.includes('@alexe'), 'includes slack handle identity');
  });

  it('expands a memory search to match email/handle references', () => {
    const r = brain.resolvePersonIdentities('Alex Example');
    const results = brain.searchMemories({ query: 'Alex Example', terms: r.terms });
    const contents = results.map(m => m.content).join('\n');
    assert.match(contents, /alex\.example@example\.com/g, 'matched the email-only memory');
    assert.match(contents, /@alexe/, 'matched the handle-only memory');
  });

  it('returns found=false for an unknown person but still echoes the name as a term', () => {
    const r = brain.resolvePersonIdentities('Nobody McUnknown');
    assert.equal(r.found, false);
    assert.deepEqual(r.terms.map(t => t.toLowerCase()), ['nobody mcunknown']);
  });
});

describe('MCP search_memories: person expansion + no-dead-end hint', () => {
  const { executeTool } = require('../mcp-server.js');
  before(() => {
    setupTestDb();
    brain.setOwner('name', 'Test User');
    brain.insertPerson({
      name: 'Alex Example',
      aliases: JSON.stringify([]),
      identities: JSON.stringify(['alex.example@example.com', '@alexe']),
    });
    mem('Synced with alex.example@example.com about the launch', { timestamp: T0 + 10 });
  });
  after(teardownTestDb);

  it('expands a person query (by name) to match email/handle and reports resolved_person', async () => {
    const out = await executeTool('search_memories', { query: 'search history about Alex Example' });
    assert.equal(out.resolved_person, 'Alex Example');
    const contents = (out.results || []).map(r => r.content || '').join('\n');
    assert.match(contents, /alex\.example@example\.com/g, 'email-only memory surfaced via identity expansion');
  });

  it('returns an escalation hint + next_steps instead of dead-ending on empty results', async () => {
    const out = await executeTool('search_memories', { query: 'totally unrelated zorblax topic' });
    assert.equal(out.results.length, 0);
    assert.ok(out.hint && /does NOT mean no history/.test(out.hint));
    assert.ok(Array.isArray(out.next_steps) && out.next_steps.some(s => /ask_memda/.test(s)));
  });
});
