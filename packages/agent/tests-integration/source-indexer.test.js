const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const {
  createSourceIndexEntry,
  extractCommandsRun,
  extractDecisions,
  extractExactQuotes,
  extractFailuresBlockers,
  extractFilesTouched,
  rebuildSourceIndex,
} = require('../memory/source-indexer');
const { expandWithNeighbors, buildRelevantLayer } = require('../context/context-builder');

let testDir;

describe('source indexer', () => {
  beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-index-'));
    brain.initDb(path.join(testDir, 'brain.db'));
  });

  afterEach(() => {
    try { brain.closeDb(true); } catch {}
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('extracts files, commands, decisions, blockers, and verbatim quotes', () => {
    const content = [
      'Decision: use the source adapter contract instead of another parser branch.',
      'Files: packages/agent/memory/source-indexer.js and packages/agent/tests/source-indexer.test.js',
      'Command: node --test packages/agent/tests/source-indexer.test.js passed.',
      'Blocker: old memory_index rows did not include session source ids.',
    ].join('\n');

    assert.deepEqual(extractFilesTouched(content).slice(0, 2), [
      'packages/agent/memory/source-indexer.js',
      'packages/agent/tests/source-indexer.test.js',
    ]);
    assert.ok(extractCommandsRun(content).some((cmd) => cmd.includes('node --test')));
    assert.ok(extractDecisions(content)[0].includes('source adapter contract'));
    assert.ok(extractFailuresBlockers(content)[0].includes('memory_index'));
    for (const quote of extractExactQuotes(content)) {
      assert.ok(content.includes(quote), `quote should be verbatim: ${quote}`);
    }
  });

  it('creates searchable source-level index rows for coding memories', () => {
    const memory = {
      id: 'm1',
      source: 'codex-jsonl',
      source_id: 'codex:s1:exchange:1',
      source_channel: '/repo',
      memory_type: 'coding_session_exchange',
      content: [
        'Decision: keep the tokenizer stateful.',
        'Files: src/parser.js, tests/parser.test.js.',
        'Command: node --test tests/parser.test.js passed.',
      ].join('\n'),
      metadata: JSON.stringify({ sourceId: 'codex:s1', cwd: '/repo', filesEdited: ['src/parser.js'] }),
      timestamp: '2026-04-29T10:00:00.000Z',
    };

    const entry = createSourceIndexEntry(memory);
    assert.equal(entry.memory_id, 'm1');
    assert.equal(entry.domain, 'technical');
    assert.match(entry.summary, /src\/parser\.js/);
    const topics = JSON.parse(entry.key_topics);
    assert.ok(topics.filesTouched.includes('src/parser.js'));
    assert.ok(topics.commandsRun.some((cmd) => cmd.includes('node --test')));
    assert.ok(topics.exactQuotes.every((quote) => memory.content.includes(quote)));
  });

  it('rebuilds source index and keeps direct memory matches retrievable', () => {
    const inserted = brain.insertMemory({
      source: 'codex-jsonl',
      source_id: 'codex:s1:u1:message',
      source_channel: '/repo',
      memory_type: 'coding_session_user_message',
      content: 'Direct unique recall marker for parser session. Decision: use src/parser.js.',
      metadata: JSON.stringify({ sourceId: 'codex:s1', cwd: '/repo' }),
      timestamp: '2026-04-29T10:00:00.000Z',
    });
    assert.ok(inserted);

    const rebuilt = rebuildSourceIndex({ brain, sourceId: 'codex:s1' });
    assert.equal(rebuilt.indexed, 1);
    assert.ok(brain.searchMemoryIndex({ query: 'src/parser.js', limit: 5 }).length >= 1);

    const relevant = buildRelevantLayer('Direct unique recall marker', ['technical'], 'Owner', null);
    assert.match(relevant, /Direct unique recall marker/);
  });

  it('expands neighbor context by stable source id for coding sessions', () => {
    const base = {
      source: 'codex-jsonl',
      source_channel: '/repo',
      memory_type: 'coding_session_assistant_message',
      metadata: JSON.stringify({ sourceId: 'codex:s2', cwd: '/repo' }),
    };
    const a = brain.insertMemory({ ...base, source_id: 'codex:s2:u1:message', content: 'First turn context', timestamp: '2026-04-29T10:00:00.000Z' });
    const b = brain.insertMemory({ ...base, source_id: 'codex:s2:a1:message', content: 'Middle turn decision', timestamp: '2026-04-29T10:00:01.000Z' });
    const c = brain.insertMemory({ ...base, source_id: 'codex:s2:u2:message', content: 'Final turn command', timestamp: '2026-04-29T10:00:02.000Z' });
    assert.ok(a && b && c);

    const middle = brain.getMemory(b.id);
    const expanded = expandWithNeighbors(middle, 1);
    assert.match(expanded, /First turn context/);
    assert.match(expanded, /Middle turn decision/);
    assert.match(expanded, /Final turn command/);
  });
});
