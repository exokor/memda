'use strict';

// coding-prompts.js's renderKnowledgeBlock
// It is a pure formatter — it renders '' when a knowledge section is
// unchanged from the {id, hash} snapshot the caller saw last turn, and a
// "this replaces the previous version" line when it changed. Nothing called
// it with a real snapshot, so it was always invoked with previous=null and
// always rendered in full, every turn. This test proves the wiring in
// coding-orchestrator.js (runAgentLoop's project-memory block, persisted via
// coding/session-workspaces.js readKnowledgeSnapshot/recordKnowledgeSnapshot
// in the SAME brain-KV-by-chatSessionId pattern already used for
// sessionPlan/sessionAnchor/sessionUserTurns) actually suppresses a
// duplicate block on an unchanged turn and emits the replacement line when
// the content changes — end to end, through runAgentLoop, not by calling
// renderKnowledgeBlock directly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { clearProjectMemoryCache } = require('../coding/project-memory');

function fakeBrain() {
  const store = new Map();
  return {
    getKv: (k) => (store.has(k) ? store.get(k) : null),
    setKv: (k, v) => { store.set(k, v); },
  };
}

function journal({ sessionId, timestamp, repoKey, nextSteps }) {
  return {
    id: `${sessionId}-${timestamp}`,
    source: 'memda-coding',
    source_channel: repoKey,
    memory_type: 'coding_journal',
    timestamp,
    content: `# Coding journal — stopped_early\n- Request: repair ${sessionId}`,
    metadata: JSON.stringify({ sessionId, repoKey, terminalStatus: 'stopped_early', nextSteps, blockers: [] }),
  };
}

test('runAgentLoop suppresses an unchanged project-memory block on the next turn, and marks a changed one as a replacement', async () => {
  clearProjectMemoryCache();
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gap2-knowledge-')));
  const brain = fakeBrain();
  const systems = [];
  const provider = {
    type: 'fake',
    async chat(options) {
      systems.push(String(options.system || ''));
      return {
        content: 'ok', toolCalls: [], stopReason: 'end_turn',
        usage: { input: 1, output: 1 }, model: 'fake-1', provider: 'fake',
      };
    },
  };
  const clientA = {
    async getProjectJournalMemories(repoKey) {
      return [journal({ sessionId: 'prior-a', timestamp: '2026-08-16T10:00:00Z', repoKey, nextSteps: ['finish the parser regression suite'] })];
    },
    async markMemoriesRecalled(ids) { return { touched: ids.length }; },
  };
  const clientB = {
    async getProjectJournalMemories(repoKey) {
      return [journal({ sessionId: 'prior-b', timestamp: '2026-08-16T11:00:00Z', repoKey, nextSteps: ['CHANGED: rerun the migration instead'] })];
    },
    async markMemoriesRecalled(ids) { return { touched: ids.length }; },
  };
  const common = {
    cwd,
    chatSessionId: 'gap2-knowledge-session',
    brain,
    provider,
    model: 'fake-1',
    maxTurns: 1,
    persistTranscript: false,
    journalDispatcher: { dispatchEntry: async () => null, dispatchSegment: async () => null },
    snapshotService: { captureBefore: async () => null },
  };
  const { runAgentLoop } = require('../coding-orchestrator');
  try {
    // Turn 1: first time this session sees this project-memory content.
    await runAgentLoop('Continue the prior work', { ...common, projectMemoryClient: clientA });
    assert.match(systems[0], /<!-- knowledge-section id="project-memory"/, 'turn 1 renders the knowledge section');
    assert.match(systems[0], /<project_memory>/);
    assert.match(systems[0], /finish the parser regression suite/);

    // Turn 2: same session, unchanged project memory (loadProjectMemory's own
    // cache returns the identical text without re-querying clientA)
    // — so the block must be suppressed, not repeated.
    await runAgentLoop('Continue again', { ...common, projectMemoryClient: clientA });
    assert.doesNotMatch(systems[1], /<!-- knowledge-section id="project-memory"/, 'turn 2 must not re-emit the unchanged block');
    assert.doesNotMatch(systems[1], /<project_memory>/, 'turn 2 must not repeat the project-memory tag at all');

    // Turn 3: same session, project memory content actually changes
    // — so the rendered block must say it replaces the previous version.
    clearProjectMemoryCache();
    await runAgentLoop('Continue a third time', { ...common, projectMemoryClient: clientB });
    assert.match(systems[2], /<!-- knowledge-section id="project-memory"/, 'turn 3 re-renders the changed block');
    assert.match(systems[2], /This replaces the previous version of this section/, 'turn 3 states the replacement');
    assert.match(systems[2], /CHANGED: rerun the migration instead/, 'turn 3 carries the new content');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    clearProjectMemoryCache();
  }
});
