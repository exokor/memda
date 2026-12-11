'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  buildSessionAnalysisCandidates,
  entryStatForAnalysis,
} = require('../lib/session-analysis-candidates');
const { analysisFingerprint } = require('../lib/session-analysis-memory');
const sessionUtils = require('../session-utils');
const desktopSessions = require('../lib/claude-desktop-sessions');

const NOW = Date.parse('2026-08-11T12:00:00.000Z');

function entry(id, ageMs, overrides = {}) {
  const modifiedAt = new Date(NOW - ageMs).toISOString();
  return {
    filePath: `/sessions/${id}.jsonl`,
    projectPath: '/repo',
    projectEntry: '-repo',
    sessionId: id,
    modifiedAt,
    fileSize: 128,
    ...overrides,
  };
}

function harness(files, options = {}) {
  let cacheQueries = 0;
  let parserCalls = 0;
  const statsByPath = new Map(files.map((file) => [file.filePath, {
    size: file.fileSize,
    mtimeMs: Date.parse(file.modifiedAt),
    isFile: () => true,
  }]));
  return {
    counts: {
      get cacheQueries() { return cacheQueries; },
      get parserCalls() { return parserCalls; },
    },
    run: (overrides = {}) => buildSessionAnalysisCandidates({
      generation: 7,
      now: NOW,
      idleAfterMs: 2 * 60_000,
      maxAgeMs: 7 * 24 * 60 * 60_000,
      maxCandidates: 25,
      activeSessionIds: [],
      enumerateFiles: () => files,
      statFile: (file) => statsByPath.get(file.filePath),
      loadAnalysisCache: () => {
        cacheQueries += 1;
        return options.cache || new Map();
      },
      loadJournalOutcomes: () => options.journals || new Map(),
      parseFile: (file) => {
        parserCalls += 1;
        return {
          sessionId: file.sessionId,
          project: file.projectPath,
          title: `Title ${file.sessionId}`,
          firstMessage: `Prompt ${file.sessionId}`,
          userMsgCount: 3,
          modifiedAt: file.modifiedAt,
          gitBranch: 'main',
          isEmpty: false,
          allUserMessages: ['must not cross the worker boundary'],
          rawTranscript: 'must not cross the worker boundary',
        };
      },
      ...overrides,
    }),
  };
}

test('1000 discovered sessions perform one cache query and parse at most 25 in deterministic order', async () => {
  const files = Array.from({ length: 1000 }, (_, index) => entry(
    `session-${String(index).padStart(4, '0')}`,
    2 * 60_000 + index,
  )).reverse();
  const subject = harness(files);

  const result = await subject.run();

  assert.equal(subject.counts.cacheQueries, 1);
  assert.equal(subject.counts.parserCalls, 25);
  assert.equal(result.scannedFiles, 1000);
  assert.equal(result.generation, 7);
  assert.equal(result.candidates.length, 25);
  assert.deepEqual(result.candidates.map((candidate) => candidate.sessionId),
    Array.from({ length: 25 }, (_, index) => `session-${String(index).padStart(4, '0')}`));
});

test('production discovery requests cheap metadata and leaves provider parsing to selected files', async () => {
  const file = entry('selected', 3 * 60_000);
  let discoveryOptions = null;
  let parserCalls = 0;
  const result = await buildSessionAnalysisCandidates({
    now: NOW,
    sessionUtils: {
      getAllSessionFiles(options) {
        discoveryOptions = options;
        return [file];
      },
      parseSessionFile(filePath, projectPath, projectEntry) {
        parserCalls += 1;
        assert.equal(filePath, file.filePath);
        return {
          sessionId: file.sessionId,
          project: projectPath,
          title: 'Selected',
          firstMessage: 'selected only',
          userMsgCount: 1,
          modifiedAt: file.modifiedAt,
          isEmpty: false,
        };
      },
    },
    statFile: () => ({ size: file.fileSize, mtimeMs: Date.parse(file.modifiedAt), isFile: () => true }),
    loadAnalysisCache: () => new Map(),
    loadJournalOutcomes: () => new Map(),
  });
  assert.equal(discoveryOptions.cheapMetadataOnly, true);
  assert.equal(discoveryOptions.strict, true);
  assert.equal(typeof discoveryOptions.assertLive, 'function');
  assert.equal(parserCalls, 1);
  assert.equal(result.candidates.length, 1);
});

test('cheap metadata excludes active, too-new, too-old, missing, and unchanged sessions before parsing', async () => {
  const files = [
    entry('eligible', 2 * 60_000),
    entry('active', 3 * 60_000),
    entry('too-new', 2 * 60_000 - 1),
    entry('too-old', 7 * 24 * 60 * 60_000 + 1),
    entry('missing', 4 * 60_000),
    entry('cached', 5 * 60_000),
    entry('invalid', 6 * 60_000),
  ];
  const cachedFingerprint = analysisFingerprint({ modifiedAt: files[5].modifiedAt }, null);
  const subject = harness(files, { cache: new Map([['cached', cachedFingerprint]]) });

  const result = await subject.run({
    activeSessionIds: ['active'],
    statFile: (file) => {
      if (file.sessionId === 'missing') return null;
      return {
        size: file.fileSize,
        mtimeMs: file.sessionId === 'invalid' ? Number.NaN : Date.parse(file.modifiedAt),
        isFile: () => true,
      };
    },
  });

  assert.equal(subject.counts.parserCalls, 1);
  assert.deepEqual(result.candidates.map((candidate) => candidate.sessionId), ['eligible']);
  assert.equal(result.cachedCount, 1);
  assert.deepEqual(result.skippedByReason, {
    active: 1,
    tooNew: 1,
    tooOld: 1,
    missing: 1,
    cached: 1,
    changedDuringScan: 0,
    empty: 0,
    invalidMetadata: 1,
  });
  assert.deepEqual(result.currentSessionIds.sort(), files.map((file) => file.sessionId).sort());
});

test('age eligibility includes exact idle and maximum-age boundaries', async () => {
  const files = [
    entry('exact-idle', 2 * 60_000),
    entry('exact-oldest', 7 * 24 * 60 * 60_000),
  ];
  const subject = harness(files);
  const result = await subject.run();
  assert.deepEqual(result.candidates.map((candidate) => candidate.sessionId), ['exact-idle', 'exact-oldest']);
});

test('unchanged fingerprints skip before parse while one modified session selects itself', async () => {
  const unchanged = entry('unchanged', 4 * 60_000);
  const changed = entry('changed', 3 * 60_000);
  const subject = harness([unchanged, changed], {
    cache: new Map([
      ['unchanged', analysisFingerprint({ modifiedAt: unchanged.modifiedAt }, null)],
      ['changed', 'older-fingerprint'],
    ]),
  });

  const result = await subject.run();

  assert.equal(subject.counts.parserCalls, 1);
  assert.deepEqual(result.candidates.map((candidate) => candidate.sessionId), ['changed']);
});

test('journal outcome fields preserve the exact shared analysis fingerprint semantics', async () => {
  const file = entry('journaled', 3 * 60_000);
  const journal = {
    id: 'journal-1', source_id: 'source-1', timestamp: '2026-08-11T11:59:00.000Z',
    content: 'completed', metadata: JSON.stringify({ terminalStatus: 'done', changedFiles: ['a.js'] }),
    extraction_status: 'active', archived_at: null, consolidated_at: null,
  };
  const subject = harness([file], { journals: new Map([['journaled', journal]]) });
  const result = await subject.run();
  assert.equal(result.candidates[0].analysisFingerprint,
    analysisFingerprint({ modifiedAt: file.modifiedAt }, journal));
  assert.match(result.candidates[0].analysisInput, /Outcome: done/);
});

test('re-stat race skips a changed physical file before shared parsing', async () => {
  const file = entry('racing', 3 * 60_000);
  const subject = harness([file]);
  let stats = 0;
  const result = await subject.run({
    statFile: () => {
      stats += 1;
      return { size: stats === 1 ? 128 : 129, mtimeMs: Date.parse(file.modifiedAt), isFile: () => true };
    },
  });
  assert.equal(subject.counts.parserCalls, 0);
  assert.equal(result.skippedByReason.changedDuringScan, 1);
});

test('cancellation/deadline checks run between selected files', async () => {
  const subject = harness([entry('first', 3 * 60_000), entry('second', 4 * 60_000)]);
  let checks = 0;
  await assert.rejects(subject.run({
    assertLive: () => {
      checks += 1;
      if (checks >= 6) {
        const error = new Error('cancelled');
        error.code = 'CTM_READ_POOL_REQUEST_CANCELLED';
        throw error;
      }
    },
  }), (error) => error?.code === 'CTM_READ_POOL_REQUEST_CANCELLED');
  assert.ok(subject.counts.parserCalls <= 1);
});

test('shadow rethrows a read-pool expiry raised immediately after its final legacy parse', async () => {
  const file = entry('final-shadow-item', 3 * 60_000);
  const subject = harness([file]);
  const expiry = Object.assign(new Error('read-pool deadline expired'), {
    code: 'CTM_READ_POOL_REQUEST_EXPIRED',
  });
  let parserCalls = 0;
  let expiryPending = true;
  await assert.rejects(subject.run({
    shadow: true,
    includeInventory: false,
    parseFile: (parsedEntry) => {
      parserCalls += 1;
      return {
        sessionId: parsedEntry.sessionId,
        project: parsedEntry.projectPath,
        title: 'Final item',
        firstMessage: 'Expire after this parse',
        userMsgCount: 1,
        modifiedAt: parsedEntry.modifiedAt,
        isEmpty: false,
      };
    },
    assertLive: () => {
      if (parserCalls === 1 && expiryPending) {
        expiryPending = false;
        throw expiry;
      }
    },
  }), (error) => error === expiry);
  assert.equal(parserCalls, 1, 'expiry stops before the primary parse phase');
});

test('candidate output is compact and excludes transcript collections', async () => {
  const subject = harness([entry('compact', 3 * 60_000)]);
  const result = await subject.run();
  const encoded = JSON.stringify(result);
  assert.ok(Buffer.byteLength(encoded) < 8 * 1024);
  assert.doesNotMatch(encoded, /rawTranscript|allUserMessages|must not cross/);
  assert.equal(result.candidates[0].gitBranch, 'main');
  assert.match(result.candidates[0].analysisInput, /^Branch: main$/m);
  assert.deepEqual(Object.keys(result.candidates[0]).sort(), [
    'analysisFingerprint', 'analysisInput', 'firstMessage', 'gitBranch',
    'modifiedAt', 'project', 'sessionId', 'title', 'userMsgCount',
  ]);
});

test('candidate output stays below the compact bound with adversarial journal and parser strings', async () => {
  const files = Array.from({ length: 25 }, (_, index) => entry(`large-${index}`, 3 * 60_000 + index));
  const hostile = '\u0000'.repeat(100_000);
  const journals = new Map(files.map((file) => [file.sessionId, {
    id: `journal-${file.sessionId}`,
    metadata: {
      terminalStatus: hostile,
      request: hostile,
      changedFiles: [hostile],
      testEvidence: [hostile],
      commits: [hostile],
      blockers: [hostile],
      nextSteps: [hostile],
    },
  }]));
  const subject = harness(files, { journals });
  const result = await subject.run({
    parseFile: (file) => ({
      sessionId: file.sessionId,
      project: hostile,
      title: hostile,
      firstMessage: hostile,
      userMsgCount: 1,
      modifiedAt: file.modifiedAt,
      gitBranch: hostile,
      isEmpty: false,
    }),
  });
  assert.equal(result.candidates.length, 25);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 640 * 1024);
  assert.ok(result.candidates.every((candidate) => (
    Buffer.byteLength(JSON.stringify(candidate.analysisInput)) <= 12 * 1024
  )));
  for (const candidate of result.candidates) {
    for (const label of [
      'Branch:', 'First message:', 'Messages:', 'Modified:', 'Outcome:', 'Request:',
      'Changed files:', 'Tests:', 'Commits:', 'Blockers:', 'Next steps:',
    ]) {
      assert.match(candidate.analysisInput, new RegExp(`^${label}`, 'm'));
    }
  }
});

test('worker shadow comparison runs the independent legacy parse/cache algorithm', async () => {
  const agreeing = harness([entry('one', 3 * 60_000), entry('two', 4 * 60_000)]);
  const agreement = await agreeing.run({ shadow: true, includeInventory: false });
  assert.equal(agreement.shadowComparison.status, 'agreement');
  assert.equal(agreeing.counts.parserCalls, 4, 'legacy reference parses the corpus independently');
  assert.equal(agreement.sessionCount, 2);
  assert.equal('currentSessionIds' in agreement, false);
  assert.equal('sessionInventoryArtifact' in agreement, false);

  const discovered = entry('enumerated-id', 3 * 60_000);
  const parsedFingerprint = analysisFingerprint({ modifiedAt: discovered.modifiedAt }, null);
  const mismatching = harness([discovered], {
    cache: new Map([['parsed-id', parsedFingerprint]]),
  });
  const mismatch = await mismatching.run({
    shadow: true,
    includeInventory: false,
    parseFile: (file) => ({
      sessionId: 'parsed-id', project: '/repo', title: 'Parsed identity', firstMessage: 'Prompt',
      userMsgCount: 1, modifiedAt: file.modifiedAt, isEmpty: false,
    }),
  });
  assert.deepEqual(mismatch.shadowComparison, {
    status: 'mismatch',
    primaryCount: 1,
    referenceCount: 0,
    referenceParseErrors: 0,
    missingFromPrimary: [],
    unexpectedInPrimary: ['parsed-id'],
  });
});

test('configured Desktop snapshot absence, emptiness, or corruption prevents authoritative inventory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-incomplete-desktop-'));
  const artifactDir = path.join(dir, 'inventory');
  const cases = [
    path.join(dir, 'missing.json'),
    path.join(dir, 'empty.json'),
    path.join(dir, 'invalid.json'),
    path.join(dir, 'object-without-shape.json'),
    path.join(dir, 'array-root.json'),
    path.join(dir, 'null-sessions.json'),
    path.join(dir, 'negative-generation.json'),
  ];
  fs.writeFileSync(cases[1], '');
  fs.writeFileSync(cases[2], '{not-json');
  fs.writeFileSync(cases[3], '{}');
  fs.writeFileSync(cases[4], '[]');
  fs.writeFileSync(cases[5], JSON.stringify({ generation: 1, publishedAt: NOW, sessions: null }));
  fs.writeFileSync(cases[6], JSON.stringify({ generation: -1, publishedAt: NOW, sessions: [] }));
  try {
    for (const desktopSnapshotPath of cases) {
      await assert.rejects(buildSessionAnalysisCandidates({
        now: NOW,
        desktopSnapshotPath,
        desktopProviderDisabled: false,
        inventoryArtifactDir: artifactDir,
        enumerateFiles: () => [],
        loadAnalysisCache: () => new Map(),
        loadJournalOutcomes: () => new Map(),
      }));
      const artifacts = fs.existsSync(artifactDir) ? fs.readdirSync(artifactDir) : [];
      assert.deepEqual(artifacts, [], 'incomplete discovery never publishes deletion input');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metadata disappearance is skipped but permission and I/O errors remain observable', () => {
  const gone = Object.assign(new Error('gone'), { code: 'ENOENT' });
  assert.equal(entryStatForAnalysis({ filePath: '/gone' }, () => { throw gone; }), null);
  for (const code of ['EACCES', 'EIO']) {
    const failure = Object.assign(new Error(code), { code });
    assert.throws(
      () => entryStatForAnalysis({ filePath: '/unreadable' }, () => { throw failure; }),
      (error) => error === failure,
    );
  }
});

test('real transcript and cache skip unchanged bytes then select the same session after mutation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-cache-mutation-'));
  const filePath = path.join(dir, 'mutating.jsonl');
  const dbPath = path.join(dir, 'telemetry.db');
  const analysisDb = new Database(dbPath);
  const firstModified = new Date(NOW - 4 * 60_000);
  try {
    fs.writeFileSync(filePath, JSON.stringify({
      type: 'user', timestamp: firstModified.toISOString(), cwd: '/repo',
      message: { role: 'user', content: 'Initial prompt' },
    }));
    fs.utimesSync(filePath, firstModified, firstModified);
    const initial = sessionUtils.parseSessionFile(filePath, '/repo', '-repo');
    analysisDb.exec('CREATE TABLE session_analyses (ctm_session_id TEXT, session_modified_at TEXT)');
    analysisDb.prepare('INSERT INTO session_analyses VALUES (?, ?)')
      .run(initial.sessionId, analysisFingerprint(initial, null));
    let parserCalls = 0;
    const run = () => buildSessionAnalysisCandidates({
      now: NOW,
      enumerateFiles: () => [{
        filePath, projectPath: '/repo', projectEntry: '-repo', sessionId: initial.sessionId,
      }],
      analysisDb,
      loadJournalOutcomes: () => new Map(),
      parseFile: (file) => {
        parserCalls += 1;
        return sessionUtils.parseSessionFile(file.filePath, file.projectPath, file.projectEntry);
      },
    });

    const unchanged = await run();
    assert.equal(parserCalls, 0);
    assert.equal(unchanged.cachedCount, 1);

    fs.appendFileSync(filePath, `\n${JSON.stringify({
      type: 'user', timestamp: firstModified.toISOString(), cwd: '/repo',
      message: { role: 'user', content: 'Changed prompt' },
    })}`);
    const changedModified = new Date(firstModified.getTime() + 1_000);
    fs.utimesSync(filePath, changedModified, changedModified);
    const changed = await run();
    assert.equal(parserCalls, 1);
    assert.deepEqual(changed.candidates.map((candidate) => candidate.sessionId), [initial.sessionId]);
  } finally {
    analysisDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared parser handles Claude .bak, truncated image lines, and Memda without a forked parser', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-candidates-'));
  try {
    const claudePath = path.join(dir, 'claude-session.jsonl.bak');
    const hugeImage = 'x'.repeat(20 * 1024);
    fs.writeFileSync(claudePath, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Claude prompt' }] } }),
      `{"type":"user","message":{"role":"user","content":[{"type":"image","source":{"data":"${hugeImage}`,
    ].join('\n'));
    const memdaPath = path.join(dir, 'memda-session.jsonl');
    fs.writeFileSync(memdaPath, [
      JSON.stringify({ type: 'session_meta', provider: 'memda', cwd: '/repo' }),
      JSON.stringify({ type: 'user', provider: 'memda', content: 'Memda prompt' }),
    ].join('\n'));

    const files = [
      entry('claude-session', 3 * 60_000, { filePath: claudePath, fileSize: fs.statSync(claudePath).size }),
      entry('memda-session', 4 * 60_000, { filePath: memdaPath, fileSize: fs.statSync(memdaPath).size, projectEntry: 'memda' }),
    ];
    for (const file of files) fs.utimesSync(file.filePath, new Date(file.modifiedAt), new Date(file.modifiedAt));
    const result = await buildSessionAnalysisCandidates({
      now: NOW,
      enumerateFiles: () => files,
      loadAnalysisCache: () => new Map(),
      loadJournalOutcomes: () => new Map(),
      parseFile: ({ filePath, projectPath, projectEntry }) => sessionUtils.parseSessionFile(filePath, projectPath, projectEntry),
    });
    assert.deepEqual(result.candidates.map((candidate) => candidate.firstMessage), ['Claude prompt', 'Memda prompt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shared parser handles a Codex rollout without copying provider parsing rules', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-analysis-codex-'));
  const sessionId = '5e55bb95-5e55-438c-8a2f-9d74ff8c570b';
  const filePath = path.join(dir, `rollout-2026-08-11T10-00-00-${sessionId}.jsonl`);
  const modifiedAt = new Date(NOW - 3 * 60_000).toISOString();
  try {
    fs.writeFileSync(filePath, [
      JSON.stringify({
        timestamp: '2026-08-11T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: sessionId, cwd: '/codex-repo', timestamp: '2026-08-11T10:00:00.000Z', model: 'gpt-5.6' },
      }),
      JSON.stringify({
        timestamp: '2026-08-11T10:00:01.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex prompt' }] },
      }),
    ].join('\n'));
    fs.utimesSync(filePath, new Date(modifiedAt), new Date(modifiedAt));
    const result = await buildSessionAnalysisCandidates({
      now: NOW,
      enumerateFiles: () => [{
        filePath, projectPath: '/codex-repo', projectEntry: 'codex', sessionId,
      }],
      loadAnalysisCache: () => new Map(),
      loadJournalOutcomes: () => new Map(),
    });
    assert.equal(result.candidates[0].sessionId, sessionId);
    assert.equal(result.candidates[0].project, '/codex-repo');
    assert.equal(result.candidates[0].firstMessage, 'Codex prompt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude Desktop virtual entries publish cheap size/mtime metadata and remain parseable', async () => {
  const sourcePath = path.join(os.tmpdir(), `desktop-source-${process.pid}.json`);
  fs.writeFileSync(sourcePath, '{}');
  const modifiedAt = new Date(NOW - 3 * 60_000).toISOString();
  fs.utimesSync(sourcePath, new Date(modifiedAt), new Date(modifiedAt));
  desktopSessions.installPublishedSnapshot({
    generation: 1,
    sessions: [{
      uuid: 'desktop-session', sourcePath, updatedAt: modifiedAt, fileSize: 2,
      title: 'Desktop title', firstUserText: 'Desktop prompt',
    }],
  });
  try {
    const [desktopEntry] = desktopSessions.listSessionFileEntries();
    assert.equal(desktopEntry.modifiedAt, modifiedAt);
    assert.equal(desktopEntry.fileSize, 2);
    const result = await buildSessionAnalysisCandidates({
      now: NOW,
      enumerateFiles: () => [desktopEntry],
      loadAnalysisCache: () => new Map(),
      loadJournalOutcomes: () => new Map(),
    });
    assert.deepEqual(result.candidates.map((candidate) => candidate.sessionId), ['desktop-session']);
    assert.equal(result.candidates[0].firstMessage, 'Desktop prompt');
  } finally {
    desktopSessions.clearPublishedSnapshot();
    fs.rmSync(sourcePath, { force: true });
  }
});
