const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const brain = require('../brain');
const reflect = require('../loops/reflect');

describe('reflect loop', () => {
  const ownerName = 'ReflectOwner';
  let tmpDir;

  const mockGenerateFn = async (memories, stats) => {
    return 'Daily summary: 10 memories ingested, 3 knowledge extracted.';
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reflect-test-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', ownerName);

    // Insert some test memories
    for (let i = 0; i < 5; i++) {
      brain.insertMemory({
        source: 'test',
        memory_type: 'observation',
        content: `Test memory ${i}`,
        timestamp: new Date().toISOString(),
      });
    }

    // Insert a pending question
    brain.insertQuestion({
      question_type: 'preference',
      question: 'Does user prefer tabs or spaces?',
    });
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns stats object with memoriesSinceLastReflect and pendingQuestions', async () => {
    const result = await reflect.runOnce({});
    assert.ok('memoriesSinceLastReflect' in result, 'should have memoriesSinceLastReflect');
    assert.ok('pendingQuestions' in result, 'should have pendingQuestions');
    assert.ok('summaryGenerated' in result, 'should have summaryGenerated');
    assert.ok(result.memoriesSinceLastReflect >= 5, 'should count memories');
    assert.equal(result.pendingQuestions, 1, 'should count pending questions');
  });

  it('counts stale-fact write failures in the loop result', async () => {
    const contradiction = require('../extraction/contradiction');
    const originalDetect = contradiction.detectStaleFacts;
    const originalUpdate = brain.updateKnowledgeStatus;
    contradiction.detectStaleFacts = () => [{ id: 'stale-fixture' }];
    brain.updateKnowledgeStatus = () => { throw new Error('retraction write failed'); };
    try {
      const result = await reflect.runOnce({ precheck: () => ({ run: true }) });
      assert.equal(result.failures.stale_retractions, 1);
    } finally {
      contradiction.detectStaleFacts = originalDetect;
      brain.updateKnowledgeStatus = originalUpdate;
    }
  });

  it('creates daily summary when forceSummary is true', async () => {
    // Isolate this assertion from the time-dependent automatic summary in
    // earlier runOnce calls. Near the 23:00 boundary the shared fixture may
    // already contain today's idempotent summary, in which case forceSummary
    // correctly returns it instead of overwriting it with this test's mock.
    const forceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reflect-force-'));
    brain.closeDb();
    brain.initDb(path.join(forceDir, 'test.db'));
    try {
      const result = await reflect.runOnce({ forceSummary: true, generateFn: mockGenerateFn });
      assert.equal(result.summaryGenerated, true, 'summary should be generated');

      const today = new Date().toISOString().slice(0, 10);
      const summary = brain.getDailySummary(today);
      assert.ok(summary, 'summary should exist in DB');
      assert.ok(summary.summary.includes('Daily summary'), 'summary text should match');
    } finally {
      brain.closeDb();
      fs.rmSync(forceDir, { recursive: true, force: true });
      brain.initDb(path.join(tmpDir, 'test.db'));
    }
  });

  it('generateDailySummary stores summary in DB and returns it', async () => {
    // Use a different date by creating a fresh DB
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reflect-gen-'));
    brain.closeDb();
    brain.initDb(path.join(tmpDir2, 'test.db'));
    brain.setOwner('name', ownerName);

    const result = await reflect.generateDailySummary({ generateFn: mockGenerateFn });
    assert.ok(result, 'should return summary');
    assert.ok(result.summary.includes('Daily summary'), 'summary text should match mock');

    const today = new Date().toISOString().slice(0, 10);
    const stored = brain.getDailySummary(today);
    assert.ok(stored, 'summary should be stored in DB');
    assert.equal(stored.summary, result.summary);

    brain.closeDb();
    fs.rmSync(tmpDir2, { recursive: true, force: true });

    // Re-init original DB for remaining tests
    brain.initDb(path.join(tmpDir, 'test.db'));
  });

  it('stores an observable narrative fallback when the real generator reports provider failure', async () => {
    const tmpDir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reflect-fallback-'));
    brain.closeDb();
    brain.initDb(path.join(tmpDir3, 'test.db'));
    brain.insertMemory({
      source: 'memda-coding', source_id: 'fallback-journal', memory_type: 'coding_journal',
      subject: 'fallback-session', content: 'Fixed the parser fallback regression.',
      metadata: JSON.stringify({ sessionId: 'fallback-session', terminalStatus: 'done' }),
      timestamp: new Date().toISOString(),
    });

    const result = await reflect.generateDailySummary({
      generateFn: async () => ({
        text: 'Today’s coding journal:\n- fallback-session: Fixed the parser fallback regression.',
        generated: false,
        journalCount: 1,
        reason: 'provider_error',
        error: 'fixture provider down',
      }),
    });
    const stored = brain.getDailySummary(new Date().toISOString().slice(0, 10));

    assert.match(stored.summary, /parser fallback regression/);
    assert.match(result.generation_error, /fixture provider down/);
    assert.equal(JSON.parse(stored.stats).daily_summary_generation.generated, false);

    brain.closeDb();
    fs.rmSync(tmpDir3, { recursive: true, force: true });
    brain.initDb(path.join(tmpDir, 'test.db'));
  });

  for (const reason of ['no-provider', 'provider_backpressure']) {
    it(`scheduler fallback persists the daily journal during ${reason}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `memda-reflect-${reason}-`));
      brain.closeDb();
      brain.initDb(path.join(dir, 'test.db'));
      brain.insertMemory({
        source: 'memda-coding', source_id: `journal-${reason}`, memory_type: 'coding_journal',
        subject: `session-${reason}`, content: `Deterministic ${reason} journal evidence.`,
        metadata: JSON.stringify({ sessionId: `session-${reason}`, terminalStatus: 'done' }),
        timestamp: new Date().toISOString(),
      });
      let providerCalls = 0;

      const result = await reflect.runOnce({
        forceSummary: true,
        allowProviderFallback: true,
        fallbackReason: reason,
        precheck: () => reason === 'no-provider' ? { run: false, reason } : { run: true },
        generateFn: async () => { providerCalls += 1; throw new Error('provider must be bypassed'); },
      });
      const stored = brain.getDailySummary(new Date().toISOString().slice(0, 10));
      const generation = JSON.parse(stored.stats).daily_summary_generation;

      assert.equal(result.summaryGenerated, true);
      assert.equal(providerCalls, 0);
      assert.match(stored.summary, /Deterministic/);
      assert.equal(generation.generated, false);
      assert.equal(generation.reason, reason);

      brain.closeDb();
      fs.rmSync(dir, { recursive: true, force: true });
      brain.initDb(path.join(tmpDir, 'test.db'));
    });
  }

  it('queries the exact day of active coding journals despite more than 50 newer unrelated rows', async () => {
    const tmpDir4 = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reflect-exact-day-'));
    brain.closeDb();
    brain.initDb(path.join(tmpDir4, 'test.db'));
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.parse(`${today}T00:00:00.000Z`) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    brain.insertMemory({
      source: 'memda-coding', source_id: 'today-journal', memory_type: 'coding_journal',
      subject: 'today-session', content: 'Today journal must be included.', metadata: '{}',
      timestamp: `${today}T00:01:00.000Z`,
    });
    brain.insertMemory({
      source: 'memda-coding', source_id: 'yesterday-journal', memory_type: 'coding_journal',
      subject: 'yesterday-session', content: 'Yesterday journal must be excluded.', metadata: '{}',
      timestamp: `${yesterday}T23:59:00.000Z`,
    });
    for (let index = 0; index < 60; index += 1) {
      brain.insertMemory({
        source: index % 2 ? 'slack' : 'gmail', source_id: `noise-${index}`, memory_type: 'message',
        content: `newer unrelated ${index}`, timestamp: `${today}T12:${String(index % 60).padStart(2, '0')}:00.000Z`,
      });
    }
    let captured = [];
    await reflect.generateDailySummary({
      generateFn: async (rows) => { captured = rows; return 'Exact day narrative.'; },
    });

    assert.deepEqual(captured.map((row) => row.source_id), ['today-journal']);

    brain.closeDb();
    fs.rmSync(tmpDir4, { recursive: true, force: true });
    brain.initDb(path.join(tmpDir, 'test.db'));
  });

  it('returns existing summary without creating duplicate for same day', async () => {
    const duplicateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-reflect-duplicate-'));
    brain.closeDb();
    brain.initDb(path.join(duplicateDir, 'test.db'));
    try {
      const existingBefore = await reflect.generateDailySummary({ generateFn: mockGenerateFn });
      const result = await reflect.generateDailySummary({
        generateFn: async () => { throw new Error('duplicate generation must be bypassed'); },
      });

      assert.equal(result.id, existingBefore.id, 'should return same summary, not create new one');
    } finally {
      brain.closeDb();
      fs.rmSync(duplicateDir, { recursive: true, force: true });
      brain.initDb(path.join(tmpDir, 'test.db'));
    }
  });

  it('updates checkpoint after reflect', async () => {
    await reflect.runOnce({});
    const checkpoint = brain.getCheckpoint('reflect');
    assert.ok(checkpoint, 'checkpoint should exist');
    assert.ok(checkpoint.last_run_at, 'checkpoint should have last_run_at');
    assert.ok(checkpoint.metadata, 'checkpoint should have metadata');
  });
});
