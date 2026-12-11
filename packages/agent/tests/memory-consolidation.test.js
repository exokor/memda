'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  LEASE_KEY,
  createFileLease,
  runMemoryConsolidation,
} = require('../memory/consolidation');
const { renderProjectMemory } = require('../coding/project-memory');
const { buildJournalEntry } = require('../coding/session-journal');
const repoIdentity = require('../coding/repo-identity');

// flush() awaits a REAL (unmocked) setImmediate so any
// microtask hops a mock-timers test takes before it registers ITS OWN setTimeout/
// setInterval call get a chance to run before the test advances the mocked clock.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function journal(id, overrides = {}) {
  const metadata = {
    repoKey: '/repo',
    sessionId: id,
    terminalStatus: 'done',
    request: 'repair parser race',
    trigger_hint: 'when parser race returns',
    nextSteps: [],
    blockers: [],
    ...overrides.metadata,
  };
  return {
    id,
    source: 'memda-coding',
    source_id: `coding-journal:${id}:run`,
    source_channel: metadata.repoKey,
    memory_type: 'coding_journal',
    content: `journal ${id}`,
    metadata: JSON.stringify(metadata),
    timestamp: overrides.timestamp || '2026-07-16T10:00:00.000Z',
    ingested_at: overrides.ingested_at || overrides.timestamp || '2026-07-16T10:00:00.000Z',
    archived_at: null,
    ...overrides,
    metadata: JSON.stringify(metadata),
  };
}

function legacyDiary(id, overrides = {}) {
  const metadata = {
    agent: 'codex', sessionId: id, event: 'stop', cwd: '/repo',
    blockers: ['legacy blocker'], next_steps: ['finish legacy handoff'],
    ...overrides.metadata,
  };
  return {
    id,
    source: 'memda-diary',
    source_id: `diary:codex:${id}:stop`,
    source_channel: metadata.cwd,
    memory_type: 'agent_diary',
    subject: id,
    content: overrides.content || `Legacy diary ${id}: preserve the handoff decision`,
    metadata: JSON.stringify(metadata),
    timestamp: overrides.timestamp || '2026-07-16T10:00:00.000Z',
    ingested_at: overrides.ingested_at || overrides.timestamp || '2026-07-16T10:00:00.000Z',
    archived_at: null,
    ...overrides,
    metadata: JSON.stringify(metadata),
  };
}

function fakeBrain(seed = []) {
  const rows = seed.map((row) => ({ ...row }));
  const kv = new Map();
  const calls = { inserted: [], updated: [], archived: [], searches: [], marked: [], summaryReads: [] };
  return {
    rows,
    calls,
    listMemories({ source } = {}) {
      return rows.filter((row) => row.archived_at == null && (!source || row.source === source));
    },
    // The real SQL (brain/memories.js) no longer selects *-jsonl rows (migration 79). This fake keeps
    // accepting them on purpose: the tests below use them as generic non-journal candidates to exercise the
    // repo-grouping, pagination and lease paths, none of which depend on the source name.
    listMemoryConsolidationCandidates({ limit = 500 } = {}) {
      const eligible = rows.filter((row) => row.archived_at == null && (
        ((row.source === 'memda-coding' && row.memory_type === 'coding_journal')
          || (row.source === 'memda-diary' && row.memory_type === 'agent_diary'))
        || (['claude-code-jsonl', 'codex-jsonl', 'memda-jsonl'].includes(row.source)
          && ['coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange'].includes(row.memory_type))
      ) && row.consolidated_at == null);
      const at = (row) => String(row.ingested_at || '');
      const compare = (a, b) => at(a).localeCompare(at(b)) || String(a.id).localeCompare(String(b.id));
      return eligible.sort(compare).slice(0, limit);
    },
    markMemoryConsolidated(id, consolidatedAt) {
      const row = rows.find((entry) => entry.id === id);
      if (!row || row.consolidated_at != null) return null;
      row.consolidated_at = consolidatedAt;
      calls.marked.push(id);
      return { ...row };
    },
    getProjectMemorySummary(repoKey) {
      calls.summaryReads.push(repoKey);
      return rows.find((row) => row.archived_at == null
        && row.source === 'memda-consolidation'
        && row.memory_type === 'project_memory_summary'
        && String(row.source_channel || '') === repoKey) || null;
    },
    listStaleUnrecalledJournals(cutoff, { limit = 100 } = {}) {
      return rows.filter((row) => row.archived_at == null && (
        (row.source === 'memda-coding' && row.memory_type === 'coding_journal')
        || (row.source === 'memda-diary' && row.memory_type === 'agent_diary')
      )
        && Date.parse(row.last_accessed || row.timestamp) < Date.parse(cutoff))
        .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)) || String(a.id).localeCompare(String(b.id)))
        .slice(0, limit);
    },
    archiveMemoryIfUnrecalled(id, details = {}) {
      const row = rows.find((entry) => entry.id === id);
      if (!row || row.archived_at != null) return null;
      this.beforeConditionalArchive?.(row);
      if (Date.parse(row.last_accessed || row.timestamp) >= Date.parse(details.cutoff)) return null;
      return this.archiveMemory(id, details);
    },
    getProjectJournalMemories(repoKey) {
      return rows.filter((row) => row.archived_at == null
        && row.source === 'memda-coding'
        && row.memory_type === 'coding_journal'
        && String(row.source_channel || JSON.parse(row.metadata || '{}').repoKey || '') === repoKey);
    },
    searchMemories(query = {}) {
      calls.searches.push({ ...query });
      // Mirrors brain/memories.js searchMemories: source + memory_type filters and a
      // bounded limit (default 50, cap 200). Ignoring `limit` here handed the
      // consolidator every summary row (700 in the indexed-lookup test) and each one
      // cost a synchronous `git rev-parse` in canonicalRepoKey -- 14 s solo, 45-55 s
      // under host load, over the 60 s unit budget.
      const limit = Math.min(Math.max(query.limit || 50, 1), 200);
      return rows.filter((row) => row.archived_at == null
        && (!query.source || row.source === query.source)
        && (!query.memory_type || row.memory_type === query.memory_type)).slice(0, limit);
    },
    insertMemory(memory) {
      const row = { id: `inserted-${rows.length + 1}`, archived_at: null, ...memory };
      rows.push(row);
      calls.inserted.push(row);
      return { id: row.id };
    },
    updateMemory(id, patch) {
      const row = rows.find((entry) => entry.id === id);
      if (!row) return null;
      Object.assign(row, patch);
      calls.updated.push({ id, patch: { ...patch } });
      return { ...row };
    },
    updateMemoryMetadata(id, metadata) {
      return this.updateMemory(id, { metadata: typeof metadata === 'string' ? metadata : JSON.stringify(metadata) });
    },
    archiveMemory(id, details = {}) {
      const archivedAt = details.archivedAt || '2026-07-16T12:00:00.000Z';
      calls.archived.push({ id, ...details, archivedAt });
      return this.updateMemory(id, { archived_at: archivedAt });
    },
    getKv(key) { return kv.get(key) || ''; },
    setKv(key, value) { kv.set(key, value); },
  };
}

function allowedGates() {
  return {
    lease: { acquire: () => ({ acquired: true, release() {} }) },
    loadGate: () => ({ ok: true }),
    budgetGate: () => ({ ok: true }),
    activeSessionIds: async () => ({ ok: true, sessionIds: new Set() }),
  };
}

test('two duplicate fixes consolidate through ADD then UPDATE into one project summary item', async () => {
  const brain = fakeBrain([
    journal('session-a', {
      timestamp: '2026-07-16T10:00:00.000Z',
      metadata: {
        request: 'repair parser race by serializing cache writes',
        trigger_hint: 'parser race repair',
      },
    }),
    journal('session-b', {
      timestamp: '2026-07-16T11:00:00.000Z',
      metadata: {
        request: 'fix the parser race by serializing cache writes',
        trigger_hint: 'serialized parser cache mutation',
      },
    }),
  ]);

  const result = await runMemoryConsolidation({
    brain,
    now: () => Date.parse('2026-07-16T12:00:00.000Z'),
    ...allowedGates(),
  });

  assert.deepEqual(result.decisions, { ADD: 1, UPDATE: 1, DELETE: 0, NOOP: 0 });
  const summaries = brain.rows.filter((row) => row.memory_type === 'project_memory_summary');
  assert.equal(summaries.length, 1);
  const metadata = JSON.parse(summaries[0].metadata);
  assert.equal(metadata.items.length, 1);
  assert.deepEqual(metadata.items[0].sourceJournalIds, ['session-a', 'session-b']);
  assert.equal(metadata.items[0].lastDecision.action, 'UPDATE');
  assert.equal(metadata.items[0].lastDecision.reason, 'semantic_duplicate');
  assert.ok(metadata.items[0].lastDecision.similarity >= 0.45);
  assert.equal(brain.calls.searches.length, 2, 'each candidate consults the indexed nearest-memory path');
});

test('real done journal evidence archives an earlier real journal next step', async () => {
  const prior = {
    id: 'prior', archived_at: null,
    ...buildJournalEntry({
      runId: 'run-a', sessionId: 'session-a', repoKey: '/repo',
      request: 'repair parser race', terminalStatus: 'stopped_early',
      nextSteps: ['rerun parser regression'],
      timestamp: '2026-07-15T10:00:00.000Z',
    }),
  };
  const completed = {
    id: 'completed', archived_at: null,
    ...buildJournalEntry({
      runId: 'run-b', sessionId: 'session-b', repoKey: '/repo',
      request: 'rerun parser regression', terminalStatus: 'done',
      testEvidence: [{ name: 'parser regression', command: 'npm test parser-regression', pass: true }],
      commits: ['abc123 parser regression fix'],
      timestamp: '2026-07-16T11:00:00.000Z',
    }),
  };
  const brain = fakeBrain([prior, completed]);

  await runMemoryConsolidation({
    brain,
    now: () => Date.parse('2026-07-16T12:00:00.000Z'),
    ...allowedGates(),
  });

  const updatedPrior = brain.rows.find((row) => row.id === 'prior');
  const metadata = JSON.parse(updatedPrior.metadata);
  assert.deepEqual(metadata.nextSteps, []);
  assert.equal(metadata.archivedNextSteps[0].text, 'rerun parser regression');
  assert.equal(brain.rows.some((row) => row.id === 'prior'), true, 'journal row is retained');
  assert.doesNotMatch(renderProjectMemory([updatedPrior], { repoKey: '/repo' }), /rerun parser regression/);
});

test('completed next-step evidence never crosses the exact repoKey boundary', async () => {
  const prior = (id, repoKey) => ({
    id, archived_at: null,
    ...buildJournalEntry({
      runId: `run-${id}`, sessionId: id, repoKey,
      request: 'repair parser race', terminalStatus: 'stopped_early',
      nextSteps: ['rerun parser regression'], timestamp: '2026-07-15T10:00:00.000Z',
    }),
  });
  const completed = {
    id: 'repo-a-completed', archived_at: null,
    ...buildJournalEntry({
      runId: 'run-completed', sessionId: 'completed', repoKey: '/repo-a',
      request: 'rerun parser regression', terminalStatus: 'done',
      testEvidence: [{ name: 'parser regression', command: 'npm test parser-regression', pass: true }],
      timestamp: '2026-07-16T11:00:00.000Z',
    }),
  };
  const brain = fakeBrain([prior('repo-a-prior', '/repo-a'), prior('repo-b-prior', '/repo-b'), completed]);

  await runMemoryConsolidation({ brain, ...allowedGates() });

  assert.deepEqual(JSON.parse(brain.rows.find((row) => row.id === 'repo-a-prior').metadata).nextSteps, []);
  assert.deepEqual(
    JSON.parse(brain.rows.find((row) => row.id === 'repo-b-prior').metadata).nextSteps,
    ['rerun parser regression'],
    'identical evidence in a different repo must never mutate this journal',
  );
});

test('durable unprocessed pagination eventually covers every eligible row despite newer noise', async () => {
  const timestamp = '2026-07-16T10:00:00.000Z';
  const eligible = Array.from({ length: 2055 }, (_, index) => ({
    id: `eligible-${String(index).padStart(4, '0')}`,
    source: 'claude-code-jsonl',
    source_id: `claude-code-jsonl:session:${index}`,
    source_channel: index === 2054 ? '' : '/repo',
    memory_type: 'coding_session_user_message',
    direction: 'inbound', subject: '/repo',
    content: 'repair parser race by serializing cache writes',
    metadata: JSON.stringify({
      adapterId: 'claude-code-jsonl',
      ...(index === 2054 ? {} : { cwd: '/repo' }),
      sessionId: 'session', role: 'user',
    }),
    timestamp,
    ingested_at: timestamp,
    archived_at: null,
  }));
  const noise = Array.from({ length: 1105 }, (_, index) => ({
    id: `noise-${index}`, source: index % 2 ? 'slack' : 'gmail',
    source_id: `noise:${index}`, source_channel: 'unrelated', memory_type: 'message',
    content: 'unrelated', metadata: '{}', timestamp: '2026-07-16T12:00:00.000Z',
    ingested_at: '2026-07-16T12:00:00.000Z', archived_at: null,
  }));
  const brain = fakeBrain([...eligible, ...noise]);
  brain.listMemories = ({ source, limit } = {}) => brain.rows
    .filter((row) => row.archived_at == null && (!source || row.source === source))
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')) || String(b.id).localeCompare(String(a.id)))
    .slice(0, limit || brain.rows.length);

  const runs = [];
  for (let index = 0; index < 6; index += 1) {
    runs.push(await runMemoryConsolidation({ brain, ...allowedGates() }));
  }

  assert.deepEqual(runs.slice(0, 5).map((run) => run.candidates), [500, 500, 500, 500, 55]);
  assert.equal(runs[5].candidates, 0);
  assert.equal(runs.reduce((sum, run) => sum + run.processed, 0), 2054);
  assert.equal(eligible.filter((row) => brain.rows.find((entry) => entry.id === row.id).consolidated_at).length, 2055,
    'intentional no-op rows are durably marked too');
  const item = JSON.parse(brain.rows.find((row) => row.memory_type === 'project_memory_summary').metadata).items[0];
  assert.ok(item.sourceMemoryIds.length <= 128);
  assert.equal(item.sourceMemoryIdCount, 2054);
  assert.equal(item.sourceMemoryIdsTruncated, true);
  assert.match(item.sourceMemoryIdsHash, /^[a-f0-9]{64}$/);
});

test('durable unprocessed query catches arbitrarily late backfills without a lookback window', async () => {
  const brain = fakeBrain([journal('m-initial', {
    timestamp: '2026-07-16T10:00:00.000Z', ingested_at: '2026-07-16T12:00:00.000Z',
  })]);
  await runMemoryConsolidation({ brain, ...allowedGates() });
  brain.rows.push(journal('z-late-semantic', {
    timestamp: '2025-01-01T00:00:00.000Z', ingested_at: '2026-07-16T12:00:01.000Z',
  }));
  brain.rows.push(journal('a-same-ingest-lower-id', {
    timestamp: '2026-07-16T09:00:00.000Z', ingested_at: '2026-07-16T12:00:00.000Z',
  }));

  const catchup = await runMemoryConsolidation({ brain, ...allowedGates() });
  const settled = await runMemoryConsolidation({ brain, ...allowedGates() });

  assert.equal(catchup.processed, 2);
  assert.equal(settled.candidates, 0);
  assert.ok(brain.rows.find((row) => row.id === 'z-late-semantic').consolidated_at);
  assert.ok(brain.rows.find((row) => row.id === 'a-same-ingest-lower-id').consolidated_at);
});

test('failed candidate mutation remains unprocessed and is retried', async () => {
  const brain = fakeBrain([journal('retry-me')]);
  let attempts = 0;
  const decide = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('fixture decision failed');
    return { action: 'ADD', reason: 'retry' };
  };

  // Fix time near the fixture's fixed 2026-07-16 journal timestamp. Without an explicit
  // `now`, runMemoryConsolidation defaults to the real wall clock, and once real "today"
  // drifts more than STALE_AFTER_MS (30 days) past this fixture's timestamp, the trailing
  // stale-journal archival step (independent of the decide()-throwing candidate loop above
  // it) archives 'retry-me' during the very first run — removing it from the next run's
  // candidate list entirely and making the retry assertion below meaningless.
  const now = () => Date.parse('2026-07-16T12:00:00.000Z');
  const failed = await runMemoryConsolidation({ brain, decide, now, ...allowedGates() });
  const retried = await runMemoryConsolidation({ brain, decide, now, ...allowedGates() });

  assert.equal(failed.errors.length, 1);
  assert.equal(retried.processed, 1);
  assert.ok(brain.rows.find((row) => row.id === 'retry-me').consolidated_at);
});

// No per-test `timeout:`: the 5 s option was a verdict on host speed. The test ends when the
// 500-candidate run resolves, and the tier hang guard bounds it instead.
test('large repo history is bounded and each dirty repo summary is written once per run', async () => {
  const seedSummary = {
    id: 'summary', source: 'memda-consolidation', source_id: 'project-memory-summary:repo',
    source_channel: '/repo', memory_type: 'project_memory_summary', content: 'old',
    timestamp: '2026-07-15T00:00:00.000Z', archived_at: null,
    metadata: JSON.stringify({ repoKey: '/repo', items: [{
      key: 'stable untouched', body: 'UNCHANGED BODY BYTES', status: 'active', sourceMemoryIds: ['old'],
      openWork: true, utility: 1,
    }] }),
  };
  const candidates = Array.from({ length: 500 }, (_, index) => ({
    id: `large-${index}`, source: 'claude-code-jsonl', source_id: `large:${index}`,
    source_channel: '/repo', memory_type: 'coding_session_user_message', content: `unique request ${index}`,
    metadata: JSON.stringify({ cwd: '/repo', role: 'user', trigger_hint: `unique-key-${index}` }),
    timestamp: `2026-07-16T10:${String(index % 60).padStart(2, '0')}:00.000Z`,
    ingested_at: `2026-07-16T11:${String(index % 60).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`,
    archived_at: null,
  }));
  const brain = fakeBrain([seedSummary, ...candidates]);

  const result = await runMemoryConsolidation({
    brain, decide: async () => ({ action: 'ADD', reason: 'fixture-unique' }), ...allowedGates(),
  });

  const metadata = JSON.parse(brain.rows.find((row) => row.id === 'summary').metadata);
  assert.equal(result.processed, 500);
  // "Bounded" = the truncation hooks fired (below), not a wall-clock
  // sample; timeout: 5000 above is the hang safety net, not the
  // boundedness proof.
  assert.ok(metadata.items.length <= 256);
  assert.equal(metadata.itemsTruncated, true);
  assert.ok(metadata.sourceIds.length <= 2048);
  assert.equal(metadata.sourceIdCount, 501);
  assert.match(metadata.sourceIdsHash, /^[a-f0-9]{64}$/);
  assert.equal(metadata.items.find((item) => item.key === 'stable untouched')?.body, 'UNCHANGED BODY BYTES');
  assert.equal(brain.calls.updated.filter((call) => call.id === 'summary').length, 1);
  // Boundedness (500 candidates truncated to <= 256 items / 2048 source ids) is proved by
  // the shape assertions above, not by a wall-clock upper bound; a real hang is caught by
  // the runner's per-file timeout.
});

test('full summaries evict oldest low-value completed items while retaining open work and new memories', async () => {
  const items = Array.from({ length: 128 }, (_, index) => ({
    key: `old-${String(index).padStart(3, '0')}`,
    body: `completed old memory ${index}`,
    status: 'active',
    terminalStatus: 'done',
    openWork: index === 0,
    blockers: index === 0 ? ['production blocker'] : [],
    utility: index === 0 ? 1 : 0.2,
    createdAt: `2025-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
    updatedAt: `2025-01-${String((index % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
    sourceJournalIds: [`old-session-${index}`],
  }));
  const summary = {
    id: 'eviction-summary', source: 'memda-consolidation', source_id: 'project-memory-summary:repo',
    source_channel: '/repo', memory_type: 'project_memory_summary', content: 'old',
    timestamp: '2025-02-01T00:00:00.000Z', archived_at: null,
    metadata: JSON.stringify({ repoKey: '/repo', items }),
  };
  const newcomers = Array.from({ length: 10 }, (_, index) => journal(`new-${index}`, {
    timestamp: `2026-07-16T${String(10 + index).padStart(2, '0')}:00:00.000Z`,
    ingested_at: `2026-07-16T${String(10 + index).padStart(2, '0')}:00:00.000Z`,
    metadata: { request: `brand new memory ${index}`, trigger_hint: `new-key-${index}` },
  }));
  const brain = fakeBrain([summary, ...newcomers]);

  await runMemoryConsolidation({
    brain, decide: async () => ({ action: 'ADD', reason: 'fixture-new' }), ...allowedGates(),
  });
  const afterFirst = brain.rows.find((row) => row.id === 'eviction-summary').metadata;
  await runMemoryConsolidation({ brain, ...allowedGates() });
  const metadata = JSON.parse(brain.rows.find((row) => row.id === 'eviction-summary').metadata);

  assert.equal(metadata.items.length, 128);
  assert.ok(metadata.items.some((item) => item.key === 'old-000' && item.openWork), 'open blocker survives');
  for (let index = 0; index < 10; index += 1) {
    assert.ok(metadata.items.some((item) => item.key === `new key ${index}`), `new memory ${index} is retained`);
  }
  assert.ok(!metadata.items.some((item) => item.key === 'old-001'), 'oldest low-value completed item is evicted');
  assert.equal(metadata.itemsEvicted, 10);
  assert.match(metadata.itemsEvictionHash, /^[a-f0-9]{64}$/);
  assert.equal(brain.rows.find((row) => row.id === 'eviction-summary').metadata, afterFirst, 'settled replay is byte stable');
});

test('UPDATE from open work to done recomputes lifecycle fields and makes the resolved item evictable', async () => {
  const target = {
    key: 'transition target', body: 'stopped_early: transition target', status: 'active',
    terminalStatus: 'stopped_early', openWork: true,
    blockers: ['waiting on parser fix'], nextSteps: ['finish parser fix'], utility: 0.95,
    createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z',
    sourceJournalIds: ['open-session'],
  };
  const protectedItems = Array.from({ length: 127 }, (_, index) => ({
    key: `protected-${index}`, body: `stopped_early: protected ${index}`, status: 'active',
    terminalStatus: 'stopped_early', openWork: true, blockers: [`blocker ${index}`], nextSteps: [], utility: 0.9,
    createdAt: '2025-02-01T00:00:00.000Z', updatedAt: '2025-02-01T00:00:00.000Z',
    sourceJournalIds: [`protected-session-${index}`],
  }));
  const summary = {
    id: 'transition-summary', source: 'memda-consolidation', source_id: 'project-memory-summary:repo',
    source_channel: '/repo', memory_type: 'project_memory_summary', content: 'old',
    timestamp: '2025-02-01T00:00:00.000Z', archived_at: null,
    metadata: JSON.stringify({ repoKey: '/repo', items: [target, ...protectedItems] }),
  };
  const brain = fakeBrain([summary, journal('done-session', {
    importance: 0.1,
    metadata: {
      request: 'transition target is complete', trigger_hint: 'transition target',
      terminalStatus: 'done', blockers: [], nextSteps: [],
    },
  })]);

  await runMemoryConsolidation({ brain, ...allowedGates() });
  let metadata = JSON.parse(brain.rows.find((row) => row.id === 'transition-summary').metadata);
  const resolved = metadata.items.find((item) => item.key === 'transition target');
  assert.equal(resolved.terminalStatus, 'done');
  assert.equal(resolved.openWork, false);
  assert.deepEqual(resolved.blockers, []);
  assert.deepEqual(resolved.nextSteps, []);
  assert.equal(resolved.utility, 0.2);

  brain.rows.push(journal('capacity-newcomer', {
    metadata: { request: 'new capacity item', trigger_hint: 'new capacity item' },
  }));
  await runMemoryConsolidation({ brain, decide: async () => ({ action: 'ADD', reason: 'fixture-new' }), ...allowedGates() });
  const settled = brain.rows.find((row) => row.id === 'transition-summary').metadata;
  metadata = JSON.parse(settled);
  assert.ok(!metadata.items.some((item) => item.key === 'transition target'), 'resolved target is capacity-evictable');
  assert.ok(metadata.items.some((item) => item.key === 'new capacity item'));

  await runMemoryConsolidation({ brain, ...allowedGates() });
  assert.equal(brain.rows.find((row) => row.id === 'transition-summary').metadata, settled, 'replay is byte stable');
});

test('UPDATE from done to blocked recomputes lifecycle fields and protects the new open work from eviction', async () => {
  const target = {
    key: 'transition target', body: 'done: transition target', status: 'active',
    terminalStatus: 'done', openWork: false, blockers: [], nextSteps: [], utility: 0.2,
    createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z',
    sourceJournalIds: ['done-session'],
  };
  const completedItems = Array.from({ length: 127 }, (_, index) => ({
    key: `completed-${index}`, body: `done: completed ${index}`, status: 'active',
    terminalStatus: 'done', openWork: false, blockers: [], nextSteps: [], utility: 0.2,
    createdAt: '2025-02-01T00:00:00.000Z', updatedAt: '2025-02-01T00:00:00.000Z',
    sourceJournalIds: [`completed-session-${index}`],
  }));
  const summary = {
    id: 'blocked-transition-summary', source: 'memda-consolidation', source_id: 'project-memory-summary:repo',
    source_channel: '/repo', memory_type: 'project_memory_summary', content: 'old',
    timestamp: '2025-02-01T00:00:00.000Z', archived_at: null,
    metadata: JSON.stringify({ repoKey: '/repo', items: [target, ...completedItems] }),
  };
  const brain = fakeBrain([summary, journal('blocked-session', {
    importance: 0.1,
    metadata: {
      request: 'transition target is blocked', trigger_hint: 'transition target',
      terminalStatus: 'stopped_early', blockers: ['waiting on owner'], nextSteps: ['retry after owner response'],
    },
  })]);

  await runMemoryConsolidation({ brain, ...allowedGates() });
  let metadata = JSON.parse(brain.rows.find((row) => row.id === 'blocked-transition-summary').metadata);
  let blocked = metadata.items.find((item) => item.key === 'transition target');
  assert.equal(blocked.terminalStatus, 'stopped_early');
  assert.equal(blocked.openWork, true);
  assert.deepEqual(blocked.blockers, ['waiting on owner']);
  assert.deepEqual(blocked.nextSteps, ['retry after owner response']);
  assert.equal(blocked.utility, 0.9);

  brain.rows.push(journal('blocked-capacity-newcomer', {
    metadata: { request: 'another capacity item', trigger_hint: 'another capacity item' },
  }));
  await runMemoryConsolidation({ brain, decide: async () => ({ action: 'ADD', reason: 'fixture-new' }), ...allowedGates() });
  const settled = brain.rows.find((row) => row.id === 'blocked-transition-summary').metadata;
  metadata = JSON.parse(settled);
  blocked = metadata.items.find((item) => item.key === 'transition target');
  assert.ok(blocked?.openWork, 'newly blocked target survives capacity eviction');
  assert.ok(!metadata.items.some((item) => item.key === 'completed-0'), 'completed work is evicted first');

  await runMemoryConsolidation({ brain, ...allowedGates() });
  assert.equal(brain.rows.find((row) => row.id === 'blocked-transition-summary').metadata, settled, 'replay is byte stable');
});

test('exact indexed repo summary lookup works beyond 500 newer summaries and dedup insert refetches safely', async (t) => {
  const target = {
    id: 'old-target', source: 'memda-consolidation', source_id: 'project-memory-summary:target',
    source_channel: '/target', memory_type: 'project_memory_summary', content: 'target old',
    metadata: JSON.stringify({ repoKey: '/target', items: [] }), timestamp: '2020-01-01T00:00:00.000Z', archived_at: null,
  };
  const noise = Array.from({ length: 700 }, (_, index) => ({
    id: `summary-${index}`, source: 'memda-consolidation', source_id: `summary:${index}`,
    source_channel: `/other/${index}`, memory_type: 'project_memory_summary', content: 'noise',
    metadata: JSON.stringify({ repoKey: `/other/${index}`, items: [] }),
    timestamp: '2026-07-16T12:00:00.000Z', archived_at: null,
  }));
  const brain = fakeBrain([...noise, target, journal('target-candidate', { metadata: { repoKey: '/target' } })]);
  let canonicalCalls = 0;
  // Fake fixture paths must not launch git; repo identity itself is covered separately.
  t.mock.method(repoIdentity, 'canonicalRepoKey', (value) => {
    canonicalCalls += 1;
    return String(value || '').trim();
  });
  brain.listMemories = () => { throw new Error('global summary scan forbidden'); };

  await runMemoryConsolidation({ brain, ...allowedGates() });

  assert.deepEqual(brain.calls.summaryReads, ['/target']);
  assert.equal(brain.rows.filter((row) => row.source_channel === '/target' && row.memory_type === 'project_memory_summary').length, 1);
  assert.match(brain.rows.find((row) => row.id === 'old-target').content, /target-candidate/);
  // Only journal CANDIDATES are canonicalized; the 700 indexed summaries are looked up by
  // exact key and never scanned (that is the property above). One call proves the mocked
  // canonicalizer -- not a git subprocess -- is the path the candidate took.
  assert.ok(canonicalCalls >= 1, 'the candidate repo key goes through the mocked canonicalizer');
});

test('indexed contradiction archives the nearest active item with auditable DELETE metadata', async () => {
  const summary = {
    id: 'summary', source: 'memda-consolidation', source_id: 'project-memory-summary:repo',
    source_channel: '/repo', memory_type: 'project_memory_summary', content: 'old',
    timestamp: '2026-07-15T00:00:00.000Z', archived_at: null,
    metadata: JSON.stringify({ repoKey: '/repo', items: [{
      key: 'legacy retry fallback',
      body: 'stopped_early: keep legacy retry fallback enabled',
      status: 'active', sourceJournalIds: ['old-session'],
    }] }),
  };
  const candidate = journal('remove-session', {
    metadata: {
      request: 'remove legacy retry fallback',
      trigger_hint: 'delete obsolete retry path',
      terminalStatus: 'done',
      changedFiles: ['retry.js'],
      commits: ['deadbee remove legacy retry fallback'],
    },
  });
  const brain = fakeBrain([summary, candidate]);

  const result = await runMemoryConsolidation({ brain, ...allowedGates() });

  assert.equal(result.decisions.DELETE, 1);
  const item = JSON.parse(brain.rows.find((row) => row.id === 'summary').metadata).items[0];
  assert.equal(item.status, 'archived');
  assert.equal(item.lastDecision.action, 'DELETE');
  assert.equal(item.lastDecision.reason, 'contradiction');
  assert.ok(item.lastDecision.similarity >= 0.35);
});

test('bounded ordinary SessionIngestService memories consolidate by repo with stable replay identities', async () => {
  const ordinary = (id, content, timestamp) => ({
    id,
    source: 'claude-code-jsonl',
    source_id: `claude-code-jsonl:session-1:${id}`,
    source_channel: '/repo',
    memory_type: 'coding_session_user_message',
    direction: 'inbound',
    subject: '/repo',
    content,
    metadata: JSON.stringify({ adapterId: 'claude-code-jsonl', cwd: '/repo', sessionId: 'session-1', role: 'user' }),
    timestamp,
    archived_at: null,
  });
  const brain = fakeBrain([
    ordinary('ordinary-a', 'repair parser race by serializing cache writes', '2026-07-16T10:00:00.000Z'),
    ordinary('ordinary-b', 'fix parser race by serializing cache writes', '2026-07-16T11:00:00.000Z'),
  ]);

  const first = await runMemoryConsolidation({ brain, ...allowedGates() });
  const replay = await runMemoryConsolidation({ brain, ...allowedGates() });

  assert.equal(first.candidates, 2);
  assert.deepEqual(first.decisions, { ADD: 1, UPDATE: 1, DELETE: 0, NOOP: 0 });
  const summary = brain.rows.find((row) => row.memory_type === 'project_memory_summary');
  const item = JSON.parse(summary.metadata).items[0];
  assert.equal(item.sourceMemoryIds.length, 2);
  assert.equal(replay.processed, 0, 'stable source identities make scheduler replay a no-op');
});

test('itemized UPDATE leaves unrelated summary item bodies byte-identical', async () => {
  const summary = {
    id: 'summary', source: 'memda-consolidation', source_id: 'project-memory-summary:repo',
    source_channel: '/repo', memory_type: 'project_memory_summary', content: 'old',
    timestamp: '2026-07-15T00:00:00.000Z', archived_at: null,
    metadata: JSON.stringify({ repoKey: '/repo', items: [
      { key: 'when parser race returns', body: 'parser body v1', sourceJournalIds: ['old'] },
      { key: 'unrelated invariant', body: 'DO NOT REWRITE THIS BODY', sourceJournalIds: ['other'] },
    ] }),
  };
  const brain = fakeBrain([summary, journal('new')]);

  await runMemoryConsolidation({ brain, ...allowedGates() });

  const items = JSON.parse(brain.rows.find((row) => row.id === 'summary').metadata).items;
  assert.equal(items.find((item) => item.key === 'unrelated invariant').body, 'DO NOT REWRITE THIS BODY');
  assert.equal(items.length, 2);
});

test('replay after durable mark failure is idempotent and does not duplicate summary items', async () => {
  const brain = fakeBrain([journal('first'), journal('second', { timestamp: '2026-07-16T11:00:00.000Z' })]);
  const originalMark = brain.markMemoryConsolidated.bind(brain);
  let failMark = true;
  brain.markMemoryConsolidated = (id, at) => {
    if (failMark) {
      failMark = false;
      throw new Error('fixture durable mark crash');
    }
    return originalMark(id, at);
  };

  // See the matching comment on 'failed candidate mutation ... is retried' above: without
  // an explicit `now` pinned near the fixture's 2026-07-16 journal timestamps, the trailing
  // stale-journal archival step races real wall-clock drift past STALE_AFTER_MS and can
  // archive these rows out from under the retry.
  const now = () => Date.parse('2026-07-16T12:00:00.000Z');
  const failed = await runMemoryConsolidation({ brain, now, ...allowedGates() });
  const replay = await runMemoryConsolidation({ brain, now, ...allowedGates() });

  assert.match(failed.errors[0].error, /durable mark crash/);
  assert.equal(brain.rows.filter((row) => row.memory_type === 'project_memory_summary').length, 1);
  const items = JSON.parse(brain.rows.find((row) => row.memory_type === 'project_memory_summary').metadata).items;
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].sourceJournalIds, ['first', 'second']);
  assert.equal(replay.decisions.NOOP, 2);
  assert.ok(brain.rows.find((row) => row.id === 'first').consolidated_at);
  assert.ok(brain.rows.find((row) => row.id === 'second').consolidated_at);
});

test('lock, load, budget, and active-session gates skip before mutation', async () => {
  const scenarios = [
    { expected: 'lease_held', gates: { lease: { acquire: () => ({ acquired: false }) } } },
    { expected: 'system_load_high', gates: { loadGate: () => ({ ok: false, reason: 'system_load_high' }) } },
    { expected: 'provider_budget_low', gates: { budgetGate: () => ({ ok: false, reason: 'provider_budget_low' }) } },
    { expected: 'active_sessions', gates: { activeSessionIds: async () => ({ ok: true, sessionIds: new Set(['live']) }) } },
  ];
  for (const scenario of scenarios) {
    const brain = fakeBrain([journal('candidate')]);
    const result = await runMemoryConsolidation({ brain, ...allowedGates(), ...scenario.gates });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, scenario.expected);
    assert.equal(brain.calls.inserted.length + brain.calls.updated.length + brain.calls.archived.length, 0);
  }
});

test('default consolidation budget gate stops on real provider backpressure', async () => {
  const { recordProviderHealthStatus } = require('../llm/provider-health-state');
  const brain = fakeBrain([journal('budget-gated')]);
  const nowMs = Date.now();
  recordProviderHealthStatus({
    provider: 'anthropic',
    model: 'fixture-model',
    ok: false,
    error_type: 'rate_limited',
    checked_at: new Date(nowMs - 1000).toISOString(),
  }, { brain });

  const result = await runMemoryConsolidation({
    brain,
    now: () => nowMs,
    lease: { acquire: () => ({ acquired: true, release() {} }) },
    loadGate: () => ({ ok: true }),
    activeSessionIds: async () => ({ ok: true, sessionIds: new Set() }),
  });

  assert.deepEqual(result, { skipped: true, reason: 'provider_budget_low' });
  assert.equal(brain.calls.marked.length, 0);
  assert.equal(brain.calls.inserted.length, 0);
});

test('journal unrecalled for 30 days is archived, never physically deleted', async () => {
  const stale = journal('stale', { timestamp: '2026-05-01T00:00:00.000Z' });
  const brain = fakeBrain([stale]);

  const result = await runMemoryConsolidation({
    brain,
    now: () => Date.parse('2026-07-16T12:00:00.000Z'),
    ...allowedGates(),
  });

  assert.equal(result.archivedStale, 1);
  assert.equal(brain.calls.archived[0].id, 'stale');
  assert.ok(brain.rows.find((row) => row.id === 'stale'));
  assert.ok(brain.rows.find((row) => row.id === 'stale').archived_at);
});

test('31-day legacy agent diary is consolidated, archived, and excluded from later work', async () => {
  const staleDiary = legacyDiary('legacy-stale', { timestamp: '2026-06-15T11:59:59.000Z' });
  const brain = fakeBrain([staleDiary]);

  const first = await runMemoryConsolidation({
    brain,
    now: () => Date.parse('2026-07-16T12:00:00.000Z'),
    ...allowedGates(),
  });

  assert.equal(first.candidates, 1);
  assert.equal(first.processed, 1);
  assert.equal(first.archivedStale, 1);
  assert.match(brain.rows.find((row) => row.memory_type === 'project_memory_summary').content, /preserve the handoff decision/i);
  assert.ok(brain.rows.find((row) => row.id === 'legacy-stale').archived_at);

  const second = await runMemoryConsolidation({
    brain,
    now: () => Date.parse('2026-07-16T12:01:00.000Z'),
    ...allowedGates(),
  });
  assert.equal(second.candidates, 0, 'archived legacy diary must not re-enter consolidation');
});

test('stale archive uses durable last_accessed while never-recalled old rows archive', async () => {
  const recalled = journal('recalled-old', {
    timestamp: '2026-05-01T00:00:00.000Z',
    last_accessed: '2026-07-15T00:00:00.000Z',
  });
  const neverRecalled = journal('never-recalled-old', {
    timestamp: '2026-05-01T00:00:00.000Z',
    last_accessed: null,
  });
  const brain = fakeBrain([recalled, neverRecalled]);

  const result = await runMemoryConsolidation({
    brain,
    now: () => Date.parse('2026-07-16T12:00:00.000Z'),
    ...allowedGates(),
  });

  assert.equal(result.archivedStale, 1);
  assert.equal(brain.rows.find((row) => row.id === 'recalled-old').archived_at, null);
  assert.ok(brain.rows.find((row) => row.id === 'never-recalled-old').archived_at);
});

test('independent stale pages archive aged journals later and conditional recheck preserves a racing recall', async () => {
  const young = journal('young-then-stale', { timestamp: '2026-07-16T10:00:00.000Z' });
  const recalled = journal('recently-recalled', {
    timestamp: '2026-07-01T10:00:00.000Z', last_accessed: '2026-08-19T10:00:00.000Z',
  });
  const racing = journal('recall-race', { timestamp: '2026-07-01T09:00:00.000Z' });
  const paged = Array.from({ length: 205 }, (_, index) => journal(`paged-${String(index).padStart(3, '0')}`, {
    timestamp: '2026-07-01T08:00:00.000Z',
    ingested_at: `2026-07-16T09:${String(index % 60).padStart(2, '0')}:00.000Z`,
  }));
  const brain = fakeBrain([young, recalled, racing, ...paged]);
  brain.beforeConditionalArchive = (row) => {
    if (row.id === 'recall-race') row.last_accessed = '2026-08-20T11:59:59.000Z';
  };

  await runMemoryConsolidation({
    brain, now: () => Date.parse('2026-07-16T12:00:00.000Z'), ...allowedGates(),
  });
  assert.equal(brain.rows.find((row) => row.id === 'young-then-stale').archived_at, null);
  for (let index = 0; index < 4; index += 1) {
    await runMemoryConsolidation({
      brain, now: () => Date.parse('2026-08-20T12:00:00.000Z'), ...allowedGates(),
    });
  }

  assert.ok(brain.rows.find((row) => row.id === 'young-then-stale').archived_at);
  assert.equal(brain.rows.find((row) => row.id === 'recently-recalled').archived_at, null);
  assert.equal(brain.rows.find((row) => row.id === 'recall-race').archived_at, null);
  assert.equal(paged.filter((row) => brain.rows.find((entry) => entry.id === row.id).archived_at).length, 205);
});

test('lease reclaims expired and dead owners but never steals a live lease', () => {
  const state = new Map();
  const store = {
    transact(fn) { return fn(); },
    get(key) { return state.get(key) || null; },
    set(key, value) { state.set(key, value); },
    delete(key) { state.delete(key); },
  };
  let now = Date.parse('2026-07-16T12:00:00.000Z');
  const live = createFileLease(null, {
    store, now: () => now, pid: 100, token: () => 'live-token',
    isProcessAlive: (pid) => pid === 100,
  }).acquire();
  assert.equal(live.acquired, true);
  const held = createFileLease(null, {
    store, now: () => now, pid: 200, token: () => 'contender',
    isProcessAlive: (pid) => pid === 100,
  }).acquire();
  assert.equal(held.acquired, false, 'unexpired live owner is not stolen');

  now += 11 * 60 * 1000;
  const stale = createFileLease(null, {
    store, now: () => now, pid: 200, token: () => 'stale-reclaimer',
    isProcessAlive: () => true,
  }).acquire();
  assert.equal(stale.acquired, true, 'expired lease is reclaimed');

  state.set(LEASE_KEY, JSON.stringify({
    pid: 300, token: 'dead-token', acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
  }));
  const dead = createFileLease(null, {
    store, now: () => now, pid: 400, token: () => 'dead-reclaimer',
    isProcessAlive: () => false,
  }).acquire();
  assert.equal(dead.acquired, true, 'dead owner is reclaimed before expiry');
});

test('lease release is token checked and crash residue is recoverable', () => {
  const state = new Map();
  const store = {
    transact(fn) { return fn(); },
    get(key) { return state.get(key) || null; },
    set(key, value) { state.set(key, value); },
    delete(key) { state.delete(key); },
  };
  const now = Date.parse('2026-07-16T12:00:00.000Z');
  const lease = createFileLease(null, {
    store, now: () => now, pid: 100, token: () => 'owner-token', isProcessAlive: () => true,
  }).acquire();
  state.set(LEASE_KEY, JSON.stringify({
    pid: 200, token: 'replacement-token', acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 1000).toISOString(),
  }));
  assert.equal(lease.release(), false);
  assert.match(state.get(LEASE_KEY), /replacement-token/);

  const recovered = createFileLease(null, {
    store, now: () => now + 2000, pid: 300, token: () => 'recovered-token', isProcessAlive: () => true,
  }).acquire();
  assert.equal(recovered.acquired, true);
  assert.equal(recovered.release(), true);
  assert.equal(state.has(LEASE_KEY), false);
});

test('lease heartbeat keeps a slow live consolidation lease from being stolen', async (t) => {
  // createFileLease's renew()/heartbeat interval callback are fully synchronous
  // (store.transact(fn) calls fn() synchronously here) -- mocking the clock and
  // ticking it forward fires every due heartbeat renewal in one synchronous pass,
  // no flush() needed between tick() and the assertions that follow it.
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const state = new Map();
  const store = {
    transact(fn) { return fn(); },
    get(key) { return state.get(key) || null; },
    set(key, value) { state.set(key, value); },
    delete(key) { state.delete(key); },
  };
  const owner = createFileLease(null, {
    store, ttlMs: 60, heartbeatMs: 15, pid: 100, token: () => 'slow-owner', isProcessAlive: () => true,
  }).acquire();
  const stop = owner.startHeartbeat(() => assert.fail('live owner unexpectedly lost renewal'));
  t.mock.timers.tick(140);

  const contender = createFileLease(null, {
    store, ttlMs: 60, pid: 200, token: () => 'contender', isProcessAlive: () => true,
  }).acquire();

  stop();
  assert.equal(contender.acquired, false);
  assert.equal(owner.release(), true);
});

test('lost lease renewal aborts before summary, consolidation mark, or archive mutation', async () => {
  const brain = fakeBrain([journal('lease-loss')]);
  const result = await runMemoryConsolidation({
    brain,
    ...allowedGates(),
    lease: { acquire: () => ({
      acquired: true,
      renew: () => false,
      isValid: () => false,
      startHeartbeat: () => () => {},
      release() {},
    }) },
  });

  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'lease_lost');
  assert.equal(brain.calls.inserted.length + brain.calls.updated.length + brain.calls.archived.length, 0);
  assert.equal(brain.calls.marked.length, 0);
});

test('heartbeat startup exception becomes lease_lost and still releases the token', async () => {
  const brain = fakeBrain([journal('initial-heartbeat-throw')]);
  let releases = 0;
  const result = await runMemoryConsolidation({
    brain,
    ...allowedGates(),
    lease: { acquire: () => ({
      acquired: true,
      startHeartbeat() { throw new Error('heartbeat startup failed'); },
      release() { releases += 1; return true; },
    }) },
  });

  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'lease_lost');
  assert.equal(releases, 1);
  assert.equal(brain.calls.inserted.length + brain.calls.updated.length + brain.calls.marked.length, 0);
});

test('an async lease.release() is awaited before runMemoryConsolidation resolves, and a rejection is reported not thrown', async () => {
  const brain = fakeBrain([journal('async-release')]);
  let released = false;
  const result = await runMemoryConsolidation({
    brain,
    ...allowedGates(),
    lease: { acquire: () => ({
      acquired: true,
      release: () => new Promise((resolve) => {
        setImmediate(() => { released = true; resolve(true); });
      }),
    }) },
  });
  assert.equal(released, true, 'lease.release() must be awaited, not fire-and-forgotten, before the run resolves');
  assert.ok(result);

  // A rejecting release() must be reported (logged), not thrown — it must never mask
  // the run's real result nor become an unhandled rejection.
  const brain2 = fakeBrain([journal('async-release-fail')]);
  const originalConsoleError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  try {
    const result2 = await runMemoryConsolidation({
      brain: brain2,
      ...allowedGates(),
      lease: { acquire: () => ({
        acquired: true,
        release: () => Promise.reject(new Error('release-fail')),
      }) },
    });
    assert.ok(result2, 'a rejecting lease.release() must not throw out of runMemoryConsolidation');
    assert.ok(errors.some((args) => String(args.join(' ')).includes('release-fail')), 'the rejection must be reported via console.error');
  } finally {
    console.error = originalConsoleError;
  }
});

test('interval renewal exception is contained and prevents every later mutation', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
  const state = new Map();
  let transactions = 0;
  const store = {
    transact(fn) {
      transactions += 1;
      if (transactions >= 3) throw new Error('interval renewal storage failed');
      return fn();
    },
    get(key) { return state.get(key) || null; },
    set(key, value) { state.set(key, value); },
    delete(key) { state.delete(key); },
  };
  const ordinary = {
    id: 'interval-candidate', source: 'claude-code-jsonl', source_id: 'interval-candidate',
    source_channel: '/repo', memory_type: 'coding_session_user_message', content: 'slow candidate',
    metadata: JSON.stringify({ cwd: '/repo', role: 'user' }), timestamp: '2026-07-16T10:00:00.000Z',
    ingested_at: '2026-07-16T10:00:00.000Z', archived_at: null,
  };
  const brain = fakeBrain([ordinary]);
  const lease = createFileLease(null, {
    store, ttlMs: 60, heartbeatMs: 10, pid: 100, token: () => 'interval-owner', isProcessAlive: () => true,
  });

  const resultPromise = runMemoryConsolidation({
    brain, ...allowedGates(), lease,
    decide: async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { action: 'ADD', reason: 'slow' };
    },
  });
  // Let runMemoryConsolidation's own setup (lease.startHeartbeat, reaching the
  // decide() call) register its setInterval/setTimeout calls before ticking.
  await flush();
  await flush();
  t.mock.timers.tick(50);
  const result = await resultPromise;

  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'lease_lost');
  assert.equal(brain.calls.inserted.length + brain.calls.updated.length + brain.calls.archived.length, 0);
  assert.equal(brain.calls.marked.length, 0);
});

test('per-candidate renewal exception prevents staged summary flush and durable mark', async () => {
  const brain = fakeBrain([journal('candidate-renew-throw')]);
  const result = await runMemoryConsolidation({
    brain,
    ...allowedGates(),
    lease: { acquire: () => ({
      acquired: true, startHeartbeat: () => () => {}, isValid: () => true,
      renew() { throw new Error('candidate renewal failed'); }, release() {},
    }) },
  });

  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'lease_lost');
  assert.equal(brain.calls.inserted.length + brain.calls.updated.length + brain.calls.archived.length, 0);
  assert.equal(brain.calls.marked.length, 0);
});

test('consolidation is registered as an isolated maintenance worker job', () => {
  const { supportedSchedulerWorkerJobs } = require('../lib/scheduler-worker-jobs');
  assert.ok(supportedSchedulerWorkerJobs().includes('memory-consolidation'));
  // The registration moved to memory/memory-jobs.js (agent.js::main is at its
  // function-size ceiling); agent.js still registers the jobs around it, so read BOTH sources.
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'memory', 'memory-jobs.js'), 'utf8'),
  ].join('\n');
  assert.match(source, /name:\s*'memory-consolidation'/);
  assert.match(source, /name:\s*'memory-consolidation'[\s\S]{0,600}pool:\s*'maintenance'/);
  assert.match(source, /name:\s*'memory-consolidation'[\s\S]{0,600}workerFallbackLocal:\s*false/);
});

function manyCandidates(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `lease-${index}`, source: 'claude-code-jsonl', source_id: `lease:${index}`,
    source_channel: '/repo', memory_type: 'coding_session_user_message', content: `unique request ${index}`,
    metadata: JSON.stringify({ cwd: '/repo', role: 'user', trigger_hint: `lease-key-${index}` }),
    timestamp: '2026-07-16T10:00:00.000Z',
    ingested_at: `2026-07-16T11:${String(index % 60).padStart(2, '0')}:00.000Z`,
    archived_at: null,
  }));
}

test('consolidating 100 candidates renews the lease at most 5 times (once per 25 items)', async () => {
  const brain = fakeBrain(manyCandidates(100));
  let renewals = 0;
  let validityChecks = 0;
  const result = await runMemoryConsolidation({
    brain, decide: async () => ({ action: 'ADD', reason: 'fixture-unique' }), ...allowedGates(),
    lease: { acquire: () => ({
      acquired: true, startHeartbeat: () => () => {}, release() {},
      isValid: () => { validityChecks += 1; return true; },
      renew: () => { renewals += 1; return true; },
    }) },
  });
  assert.equal(result.processed, 100);
  assert.ok(renewals >= 1 && renewals <= 5, `renew() round trips: ${renewals}`);
  assert.ok(validityChecks >= 100, `isValid() still runs on every guarded write (${validityChecks})`);
});

test('a lease that reports invalid mid-run aborts at the next item, between renewals', async () => {
  const brain = fakeBrain(manyCandidates(100));
  let renewals = 0;
  let checks = 0;
  const result = await runMemoryConsolidation({
    brain, decide: async () => ({ action: 'ADD', reason: 'fixture-unique' }), ...allowedGates(),
    lease: { acquire: () => ({
      acquired: true, startHeartbeat: () => () => {}, release() {},
      isValid: () => { checks += 1; return checks <= 10; },
      renew: () => { renewals += 1; return true; },
    }) },
  });
  assert.equal(result.aborted, true);
  assert.equal(result.reason, 'lease_lost');
  assert.equal(brain.calls.marked.length < 10, true, `only the items before the invalid report were marked (${brain.calls.marked.length})`);
  assert.equal(checks, 11, 'the very next guarded write after the invalid report aborts the run');
  assert.ok(renewals <= 1, 'the abort did not wait for a renewal round trip');
});
