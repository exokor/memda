'use strict';

// The session artifact ledger. EVERY fixture below is SYNTHETIC — Examplecorp / example.com
// hosts and made-up ids (EXAMPLEDOCID0001, C01234567, ...). No real person, document or business
// scenario appears.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const conversationStoreV2 = require('../lib/conversation-store-v2');
const { withClonedDb } = require('./helpers/temp-db');
const {
  canonicalUrlFor,
  canonicalizeUrl,
  extractArtifactRefs,
  extractLabels,
  flattenInputText,
} = require('../lib/session-artifacts/extract');
const {
  recordArtifactRefs,
  recordToolRowRefs,
  listSessionArtifacts,
  searchArtifacts,
  deleteArtifactRefsForTurn,
  deleteArtifactRefsForPurgedTurns,
  deleteSessionArtifacts,
  sessionArtifactsEnabled,
} = require('../lib/storage/session-artifacts-store');
const { backfillSessionArtifacts, defaultReadMessages } = require('../lib/session-artifacts/backfill');
const autoBackfill = require('../lib/session-artifacts/auto-backfill');
const { commitProviderAppend } = require('../lib/conversation-provider-adapters');
const structuredCapture = require('../lib/structured-capture');
const { ingestJsonlFile } = require('../lib/transcript-store');
const { ensureConversationKernelTables } = require('../lib/conversation-source-registry');
const { getDbOwnerOpDeclaration, assertDbOwnerOpDispatch } = require('../lib/db-owner-op-registry');
const workerState = require('../workers/db-owner-worker/state');
const { _runOp } = require('../workers/db-owner-worker/parts/02-run-op');

const SESSION = 'example-session-0001';
const TS = '2026-01-02T03:04:05.000Z';
const DOC = 'https://docs.google.com/document/d/EXAMPLEDOCID0001';

// The PRODUCTION ingest handle is the db MODULE object (`db/init/02.js`), whose
// `commitConversationBatchV2` delegates to the module-level sync handle. A unit test owns a raw cloned
// sqlite handle instead, so this adapter exposes exactly the one method `commitProviderAppend`'s v2
// path reads and forwards it to the real `commitConversationBatchV2` — same walk, same store, same
// tables. Everything else falls through to the raw handle.
function providerHandle(raw) {
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === 'commitConversationBatchV2') {
        return (batch) => conversationStoreV2.commitConversationBatchV2(raw, batch);
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function humanPrompt(text, uuid = 'p1') {
  return { role: 'user', text, provenance: 'human', timestamp: TS, uuid };
}
function assistantFinal(text, uuid = 'a1') {
  return { role: 'assistant', text, timestamp: TS, uuid };
}
function toolCall(tool, args, callId = 'c1', provider = 'claude') {
  return structuredCapture.toolCallMessage({ provider, tool, callId, args, timestamp: TS });
}

function appendMessages(db, messages, extra = {}) {
  return commitProviderAppend(db, {
    sourceId: 'src-1',
    provider: 'claude',
    canonicalSessionId: SESSION,
    parserVersion: 1,
    observedHwm: { messageCount: messages.length },
    messages,
    ...extra,
  });
}

function hasLedger(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_artifacts'").get();
}

// The ledger is created lazily (ensure-on-first-use), so "writes nothing" must be observable on a
// database where the table does not exist yet: absent table == no rows, never an error.
function rows(db, sessionId = SESSION) {
  if (!hasLedger(db)) return [];
  return db.prepare('SELECT * FROM session_artifacts WHERE session_id=? ORDER BY artifact_key').all(sessionId);
}

// ---------------------------------------------------------------------------------------------

test('canonicalizer maps every URL shape to its key', () => {
  const cases = [
    ['https://docs.google.com/document/d/EXAMPLEDOCID0001/edit', 'gdoc:EXAMPLEDOCID0001'],
    ['https://docs.google.com/spreadsheets/d/EXAMPLESHEET0001/edit#gid=0', 'gsheet:EXAMPLESHEET0001'],
    ['https://docs.google.com/presentation/d/EXAMPLESLIDES01/edit', 'gslides:EXAMPLESLIDES01'],
    ['https://drive.google.com/file/d/EXAMPLEFILEID01/view', 'gdrive:EXAMPLEFILEID01'],
    ['https://drive.google.com/open?id=EXAMPLEFILEID02', 'gdrive:EXAMPLEFILEID02'],
    ['https://github.com/Examplecorp/example-repo/pull/42', 'github-pr:Examplecorp/example-repo#42'],
    ['https://github.com/Examplecorp/example-repo/issues/7', 'github-issue:Examplecorp/example-repo#7'],
    ['https://tracker.example.com/browse/EX-123', 'issue:EX-123'],
    // `example.slack.com` is the synthetic workspace the repo's own real-life lint exempts
    // (a real workspace subdomain is not a fixture we may write).
    ['https://example.slack.com/archives/C01234567/p1700000000123456', 'slack:C01234567/1700000000.123456'],
    ['https://www.notion.so/Example-Page-0123456789abcdef0123456789abcdef', 'notion:0123456789abcdef0123456789abcdef'],
    ['https://Example.COM/Path/To/Thing/', 'url:https://example.com/Path/To/Thing'],
  ];
  for (const [url, key] of cases) {
    const got = canonicalizeUrl(url);
    assert.ok(got, `expected a key for ${url}`);
    assert.equal(got.key, key, url);
  }
  assert.equal(canonicalizeUrl('ftp://example.com/x'), null);
  assert.equal(canonicalizeUrl('not a url'), null);
});

test('a kept URL strips userinfo and keeps only tab/gid/id + #gid', () => {
  const got = canonicalizeUrl('https://user:pw@example.com/x?tab=t.0&other=1#gid=9');
  assert.equal(got.url, 'https://example.com/x?tab=t.0#gid=9');
  const plain = canonicalizeUrl('https://example.com/x?other=1#frag');
  assert.equal(plain.url, 'https://example.com/x');
});

test('a JSON documentId and the URL form yield the same key', () => {
  const fromId = extractArtifactRefs({ source: 'tool_call', tool: 'Read', input: { documentId: 'EXAMPLEDOCID0001' } });
  const fromUrl = extractArtifactRefs({ source: 'tool_call', tool: 'Read', text: DOC });
  assert.equal(fromId[0].key, 'gdoc:EXAMPLEDOCID0001');
  assert.equal(fromUrl[0].key, 'gdoc:EXAMPLEDOCID0001');
});

// ---------------------------------------------------------------------------------------------

test('a document id seen ONLY in a Bash input with batchUpdate records one edited row', async () => {
  await withClonedDb(async (raw) => {
    const db = providerHandle(raw);
    await appendMessages(db, [
      humanPrompt('Please run the batch update'),
      toolCall('Bash', { command: `curl -X POST ${DOC}/batchUpdate -d '{}'` }),
      assistantFinal('The update finished.'),
    ]);
    const found = rows(raw);
    assert.equal(found.length, 1);
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0001');
    assert.equal(found[0].action, 'edited');
    assert.equal(found[0].kind, 'gdoc');
  });
});

// ---------------------------------------------------------------------------------------------

test('labels come from a tool result that also carries the key', async () => {
  await withClonedDb(async (raw) => {
    const db = providerHandle(raw);
    const result = structuredCapture.toolResultMessage({
      provider: 'claude',
      tool: 'Read',
      callId: 'c1',
      output: `${DOC}\n{"title": "Example Inventory Tracker"}`,
      timestamp: TS,
    });
    await appendMessages(db, [humanPrompt('read it'), result, assistantFinal('read.')]);
    const found = rows(raw);
    assert.equal(found.length, 1);
    assert.deepEqual(JSON.parse(found[0].labels_json), ['Example Inventory Tracker']);
  });
});

// ---------------------------------------------------------------------------------------------

test('context keeps the newest three turns of prompt | final excerpts', async () => {
  await withClonedDb(async (db) => {
    const ref = [{ key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc', url: DOC, action: 'edited', labels: [] }];
    for (let turn = 1; turn <= 4; turn += 1) {
      recordArtifactRefs(db, {
        sessionId: SESSION,
        turnId: `turn-${turn}`,
        atMs: 1_000 + turn,
        refs: ref,
        promptText: `prompt ${turn} `.repeat(40),
        finalText: `final ${turn} `.repeat(40),
      });
    }
    const row = rows(db)[0];
    const lines = row.context.split('\n');
    assert.equal(lines.length, 3, 'only the newest three turns survive');
    assert.match(lines[0], /^prompt 2 /, 'the oldest kept line is turn 2');
    assert.match(lines[2], /^prompt 4 /);
    assert.match(lines[0], /final 2/);
    assert.ok(!row.context.includes('prompt 1'), 'turn 1 fell out of the window');
    assert.ok(lines[0].indexOf(' | ') <= 240, 'each excerpt is capped at 240 characters');
  });
});

// The context excerpt asks the ONE origin predicate rather than matching the row's kind: a stored CTM
// delivery / peer relay is a `user_prompt` row but is NOT the owner's prompt, so it must not read back
// as what the session was about. (owner-prompt-surface-lint: ask isOwnerPrompt, do not match the kind.)
test('context asks the origin predicate: a stored CTM delivery is not read back as the owner prompt', async () => {
  await withClonedDb(async (db) => {
    const refs = [{ key: 'gdoc:EXAMPLEDOCID0600', kind: 'gdoc', url: DOC, action: 'edited', labels: [], rowOrdinal: 5 }];
    const items = [
      { rowOrdinal: 3, turnId: 'turn-1', kind: 'user_prompt', provenance: 'human',
        text: '[program example] 1 update\nplease refresh the example sheet' },
    ];
    recordToolRowRefs(db, { sessionId: SESSION, items, refs, atMs: 1_000 });
    const row = rows(db)[0];
    assert.ok(row.context.startsWith(' | '), `the delivery is not the prompt excerpt (got ${JSON.stringify(row.context)})`);
    assert.ok(row.context.includes('refresh the example sheet'), 'its text is still kept, as the final excerpt');
    assert.ok(!row.context.startsWith('[program'), 'never the leading prompt side');
  });
});

// ---------------------------------------------------------------------------------------------
test('a Codex function_call whose arguments hold the URL records the same row shape', async () => {
  await withClonedDb(async (raw) => {
    const db = providerHandle(raw);
    await appendMessages(db, [
      { role: 'user', text: 'please update the doc', provenance: 'human', timestamp: TS, uuid: 'u1' },
      toolCall('apply_patch', { command: `curl -X PUT ${DOC}/batchUpdate` }, 'codex-1', 'codex'),
      { role: 'assistant', text: 'done', timestamp: TS, uuid: 'a1' },
    ], { sourceId: 'codex-src-1', provider: 'codex' });
    const found = rows(raw);
    assert.equal(found.length, 1);
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0001');
    assert.equal(found[0].kind, 'gdoc');
    assert.equal(found[0].action, 'edited');
  });
});

// ---------------------------------------------------------------------------------------------

test('backfill twice is identical and --dry-run writes nothing', async () => {
  await withClonedDb(async (db) => {
    const messages = [
      humanPrompt('update it'),
      toolCall('Bash', { command: `curl -X POST ${DOC}/batchUpdate` }, 'c1'),
      assistantFinal('done'),
    ];
    const readMessages = () => messages;

    const dry = backfillSessionArtifacts(db, { sessionId: SESSION, dryRun: true, readMessages });
    assert.equal(dry.written, 0);
    assert.equal(rows(db).length, 0, '--dry-run writes nothing');

    const first = backfillSessionArtifacts(db, { sessionId: SESSION, readMessages });
    const snapshotA = JSON.stringify(rows(db));
    assert.equal(first.written, 1);
    const second = backfillSessionArtifacts(db, { sessionId: SESSION, readMessages });
    const snapshotB = JSON.stringify(rows(db));
    assert.equal(second.written, 1);
    assert.equal(snapshotA, snapshotB, 'a second backfill recomputes byte-identical rows');
    assert.equal(rows(db)[0].touch_count, 1, 'recompute is from scratch, not an increment');
  });
});

// ---------------------------------------------------------------------------------------------

test('purging the only touching turn deletes its row; other turns keep theirs', async () => {
  await withClonedDb(async (db) => {
    const ref = (n) => [{ key: `gdoc:EXAMPLEDOCID000${n}`, kind: 'gdoc', url: `${DOC}${n}`, action: 'edited', labels: [] }];
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'turn-solo', atMs: 10, refs: ref(1), promptText: 'a', finalText: 'b' });
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'turn-other', atMs: 20, refs: ref(2), promptText: 'a', finalText: 'b' });
    // A row two turns touch has touch_count 2, so neither turn's purge may drop it.
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'turn-a', atMs: 30, refs: ref(3), promptText: 'a', finalText: 'b' });
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'turn-b', atMs: 40, refs: ref(3), promptText: 'a', finalText: 'b' });

    assert.equal(rows(db).length, 3, 'three distinct keys');
    assert.equal(deleteArtifactRefsForTurn(db, { sessionId: SESSION, turnId: 'turn-solo' }).deleted, 1);
    assert.deepEqual(rows(db).map((row) => row.artifact_key),
      ['gdoc:EXAMPLEDOCID0002', 'gdoc:EXAMPLEDOCID0003']);
    assert.equal(rows(db).find((row) => row.artifact_key === 'gdoc:EXAMPLEDOCID0003').touch_count, 2);
    assert.equal(deleteArtifactRefsForTurn(db, { sessionId: SESSION, turnId: 'turn-b' }).deleted, 0,
      'a shared row is never dropped by one of its touchers');
    assert.equal(rows(db).length, 2);
  });
});

// ---------------------------------------------------------------------------------------------

test('CTM_SESSION_ARTIFACTS=0 disables the ingest write', async () => {
  const prior = process.env.CTM_SESSION_ARTIFACTS;
  process.env.CTM_SESSION_ARTIFACTS = '0';
  try {
    assert.equal(sessionArtifactsEnabled(), false);
    await withClonedDb(async (raw) => {
      const db = providerHandle(raw);
      const result = await appendMessages(db, [
        humanPrompt('update it'),
        toolCall('Bash', { command: `curl -X POST ${DOC}/batchUpdate` }),
        assistantFinal('done'),
      ]);
      assert.equal(result.result, 'new', 'the conversation rows still commit');
      assert.equal(rows(raw).length, 0, 'and the artifact ledger stays empty');
    });
  } finally {
    if (prior === undefined) delete process.env.CTM_SESSION_ARTIFACTS;
    else process.env.CTM_SESSION_ARTIFACTS = prior;
  }
});

// Meta ----------------------------------------------------------------------------------------------

test('Meta: 10,000 tool calls across 50 distinct keys in ONE turn produce exactly 50 rows', async () => {
  await withClonedDb(async (db) => {
    const refs = [];
    for (let i = 0; i < 10_000; i += 1) {
      const n = i % 50;
      refs.push({ key: `gdoc:EXAMPLEDOCID${String(n).padStart(4, '0')}`, kind: 'gdoc', url: '', action: 'edited', labels: [] });
    }
    const result = recordArtifactRefs(db, { sessionId: SESSION, turnId: 'turn-many', atMs: 5, refs, promptText: 'p', finalText: 'f' });
    // One row per key PER TURN: `touch_count` counts touchers, not namings. Fifty keys named 200
    // times each inside one turn are fifty rows touched once -- which is what makes the purge rule
    // (`deleteArtifactRefsForTurn`, `touch_count=1`) able to drop them again.
    assert.equal(result.upserted, 50);
    assert.equal(rows(db).length, 50);
    assert.equal(rows(db).every((row) => row.touch_count === 1), true);
  });
});

// Production wiring ---------------------------------------------------------------------------------
//
// The two tests above exercise the store through `commitProviderAppend`, an entry point the
// transcript store does not use. These drive the REAL bulk ingest (`ingestJsonlFile` -> the v2
// conversation path), whose parser DROPS every tool row before it is stored: the conversation batch
// must stay exactly as it is today, and the ledger is filled from the dropped rows on the side, in
// the same transaction. A fixture's document id appears ONLY inside a Bash tool input, so nothing
// else in the pipeline can be the source of the recorded row.

// The v2 conversation path is what a running CTM always uses; inside Node's test harness it is
// opt-in (`_conversationV2Enabled` in lib/transcript-store/parts/03-source-row.js), so each test
// below turns it on around its own ingest.
async function withV2Ingest(fn) {
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  try {
    return await fn();
  } finally {
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
  }
}

function writeJsonl(dir, name, records) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  return file;
}

function ingestToEof(db, options, maxSlices = 100) {
  let result = null;
  let inserted = 0;
  for (let slice = 0; slice < maxSlices; slice += 1) {
    result = ingestJsonlFile(db, options);
    inserted += Number(result.inserted || 0);
    if (!result.partial) return { ...result, inserted };
  }
  throw new Error(`ingest did not converge within ${maxSlices} slices`);
}

function storedTexts(db) {
  return db.prepare('SELECT text FROM conversation_text_items_v2 ORDER BY rowid').all().map((row) => String(row.text));
}

// A Claude Code JSONL turn: human prompt, an assistant message whose content is a text block and a
// Bash tool_use, the matching tool_result, then the assistant's final text.
function claudeToolCallTurn(docId) {
  return [
    { type: 'user', timestamp: TS, uuid: 'u1', cwd: '/tmp/example',
      message: { role: 'user', content: [{ type: 'text', text: 'Please run the example update' }] } },
    { type: 'assistant', timestamp: TS, uuid: 'a1', parentUuid: 'u1',
      message: { role: 'assistant', model: 'example-model', content: [
        { type: 'text', text: 'Running it now.' },
        { type: 'tool_use', id: 'call-1', name: 'Bash',
          input: { command: `curl -X POST https://docs.google.com/document/d/${docId}/batchUpdate -d '{}'` } },
      ] } },
    { type: 'user', timestamp: TS, uuid: 'r1', parentUuid: 'a1',
      toolUseResult: { stdout: 'ok' },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'ok' }] } },
    { type: 'assistant', timestamp: TS, uuid: 'a2', parentUuid: 'r1',
      message: { role: 'assistant', model: 'example-model', content: [{ type: 'text', text: 'Done.' }] } },
  ];
}

// The Codex rollout shape: a user event, a `shell` function_call whose arguments hold the command,
// its output, and a task_complete carrying the final message.
function codexToolCallTurn(docId) {
  return [
    { type: 'event_msg', timestamp: TS, payload: { type: 'user_message', message: 'please run the example update' } },
    { type: 'response_item', timestamp: TS, payload: { type: 'function_call', name: 'shell', call_id: 'cc-1',
      arguments: JSON.stringify({ command: `curl -X POST https://docs.google.com/document/d/${docId}/batchUpdate -d '{}'` }) } },
    { type: 'response_item', timestamp: TS, payload: { type: 'function_call_output', call_id: 'cc-1', output: 'ok' } },
    { type: 'event_msg', timestamp: TS, payload: { type: 'task_complete', last_agent_message: 'done' } },
  ];
}

test('ingest: a Claude document id that appears ONLY in a Bash tool input reaches the ledger', async () => {
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, 'claude-session.jsonl', claudeToolCallTurn('EXAMPLEDOCID0009'));
    const result = ingestToEof(db, {
      filePath: file, agentSessionId: 'agent-ingest-claude', ctmSessionId: SESSION, provider: 'claude',
    });
    assert.ok(result.inserted > 0, 'the conversation batch committed');

    const texts = storedTexts(db);
    assert.ok(!texts.some((text) => text.includes('EXAMPLEDOCID0009')),
      'the tool row (and with it the document id) is never materialized as a conversation item');
    assert.ok(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'").get(),
      'the legacy row store stays retired');

    const found = rows(db);
    assert.equal(found.length, 1, 'exactly one artifact row for the one document named');
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0009');
    assert.equal(found[0].kind, 'gdoc');
    assert.equal(found[0].action, 'edited');
    assert.equal(found[0].touch_count, 1, 'one toucher, so the purge rule can drop it again');
    assert.ok(found[0].last_turn_id, 'the row is attributed to a turn');
  }));
});

test('ingest: a Codex rollout document id that appears ONLY in a shell call reaches the ledger', async () => {
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, 'codex-rollout.jsonl', codexToolCallTurn('EXAMPLEDOCID0010'));
    const result = ingestToEof(db, {
      filePath: file, agentSessionId: 'agent-ingest-codex', ctmSessionId: SESSION, provider: 'codex',
    });
    assert.ok(result.inserted > 0);
    assert.ok(!storedTexts(db).some((text) => text.includes('EXAMPLEDOCID0010')));
    const found = rows(db);
    assert.equal(found.length, 1);
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0010');
    assert.equal(found[0].action, 'edited');
  }));
});

test('ingest: CTM_SESSION_ARTIFACTS=0 skips the ledger while the conversation batch still commits', async () => {
  const prior = process.env.CTM_SESSION_ARTIFACTS;
  process.env.CTM_SESSION_ARTIFACTS = '0';
  try {
    await withV2Ingest(() => withClonedDb(async (db, dir) => {
      ensureConversationKernelTables(db);
      const file = writeJsonl(dir, 'claude-session.jsonl', claudeToolCallTurn('EXAMPLEDOCID0011'));
      const result = ingestToEof(db, {
        filePath: file, agentSessionId: 'agent-ingest-off', ctmSessionId: SESSION, provider: 'claude',
      });
      assert.ok(result.inserted > 0, 'the conversation rows still commit with the ledger off');
      assert.equal(rows(db).length, 0, 'and no artifact row is written');
    }));
  } finally {
    if (prior === undefined) delete process.env.CTM_SESSION_ARTIFACTS;
    else process.env.CTM_SESSION_ARTIFACTS = prior;
  }
});

test('ingest: a re-ingest of the same file does not duplicate or re-increment a ledger row', async () => {
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, 'claude-session.jsonl', claudeToolCallTurn('EXAMPLEDOCID0012'));
    const options = { filePath: file, agentSessionId: 'agent-ingest-twice', ctmSessionId: SESSION, provider: 'claude' };
    ingestToEof(db, options);
    const first = rows(db);
    assert.equal(first.length, 1);
    ingestToEof(db, options);
    const second = rows(db);
    assert.equal(second.length, 1, 'a cursor at EOF adds no second row');
    assert.equal(second[0].touch_count, first[0].touch_count);
  }));
});

// The LIVE tail path. A running CTM ingests a session's tail through the read-pool worker's
// `parseTranscriptDelta` op and applies the returned delta on the db-owner via
// `ingestJsonlFile({ preParsed })`. The parse happens OFF the writer thread, so the ledger can only
// fill from a live session when the DELTA ITSELF carries the refs. This drives the REAL op
// (workers/read-pool-worker/transcript-history-ops.js) with the test's handle injected as the readonly
// connection, then applies the delta through the real ingest — the same two calls production makes.
const { runTranscriptReadOp } = require('../workers/read-pool-worker/transcript-history-ops');

function readOpDeps(db) {
  return {
    _assertTaskLive: () => {},
    _hasTable: () => true,
    _isTaskCancelled: () => false,
    _readonlyDb: () => db,
    _readonlyRoutedDb: () => db,
    _transferBuffer: (value) => value,
    _transferJson: (value) => value,
    _usesConversationV2: () => true,
    transcriptSource: require('../lib/transcript-source'),
  };
}

test('live tail: the worker parse carries refs and the preParsed apply records them', async () => {
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, 'live-tail.jsonl', claudeToolCallTurn('EXAMPLEDOCID0013'));
    const parsed = await runTranscriptReadOp('parseTranscriptDelta', {
      dbPath: path.join(dir, 'ctm.db'), filePath: file, provider: 'claude', maxBytes: 4 * 1024 * 1024,
    }, null, readOpDeps(db));
    assert.ok(parsed && parsed.delta, `the worker returned a delta (${JSON.stringify(parsed)})`);

    // The refs must survive the worker reply's JSON framing — an array of plain objects round-trips
    // (the framed transport in workers/read-pool-worker/parts/02-parse-json.js encodes arrays element
    // by element), so a ref cannot be lost between the parse worker and the db-owner apply.
    const wire = JSON.parse(JSON.stringify(parsed.delta));
    assert.ok(Array.isArray(wire.artifactRefs) && wire.artifactRefs.length === 1,
      'the delta carries the artifact ref the dropped tool row named');
    assert.equal(wire.artifactRefs[0].key, 'gdoc:EXAMPLEDOCID0013');

    const applied = ingestToEof(db, {
      filePath: file, agentSessionId: 'agent-live-tail', ctmSessionId: SESSION, provider: 'claude',
      preParsed: parsed.delta,
    });
    assert.ok(applied.inserted > 0, 'the preParsed batch committed');
    assert.ok(!storedTexts(db).some((text) => text.includes('EXAMPLEDOCID0013')),
      'the tool row is still never materialized as a conversation item');
    const found = rows(db);
    assert.equal(found.length, 1, 'the preParsed apply recorded the artifact row');
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0013');
    assert.equal(found[0].action, 'edited');
    assert.equal(found[0].touch_count, 1);
    assert.match(found[0].context, /^Please run the example update \|/,
      'the owning human prompt is the excerpt, chosen through the origin predicate');
  }));
});

// DETERMINISTIC perf proxy (the wall/CPU timing assertion lives in tests-slow/, which is never part of
// a gate). The ledger's cost is bounded by the STATEMENTS it issues, not by the artifact count, so a
// wrapper counts every `prepare` whose SQL touches `session_artifacts`. 2,000 tool calls on ONE key
// collapse to one row, so a batched store issues a small fixed number of statements no matter how many
// calls — the shape this store had before it folded a batch in memory issued one round trip per call.
function countingDb(db) {
  const counts = { ledger: 0, total: 0 };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === '_stmtCounts') return counts;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'prepare') {
        return (sql) => {
          counts.total += 1;
          if (/session_artifacts/.test(String(sql))) counts.ledger += 1;
          return target.prepare(sql);
        };
      }
      return value.bind(target);
    },
  });
}

test('perf proxy: 2,000 tool calls on ONE key write in a bounded number of ledger statements', async () => {
  const N = 2000;
  const records = [{ type: 'user', timestamp: TS, uuid: 'u1',
    message: { role: 'user', content: [{ type: 'text', text: 'run every example update' }] } }];
  for (let i = 0; i < N; i += 1) {
    records.push({ type: 'assistant', timestamp: TS, uuid: `a${i}`, parentUuid: 'u1',
      message: { role: 'assistant', model: 'example-model', content: [
        { type: 'text', text: `step ${i}` },
        { type: 'tool_use', id: `call-${i}`, name: 'Bash',
          input: { command: `curl -X POST https://docs.google.com/document/d/EXAMPLEDOCID0500/batchUpdate -d '{}'` } },
      ] } });
    records.push({ type: 'user', timestamp: TS, uuid: `r${i}`, parentUuid: `a${i}`,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `call-${i}`, content: 'ok' }] } });
  }
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, 'perf-proxy.jsonl', records);
    const counting = countingDb(db);
    const result = ingestToEof(counting, {
      filePath: file, agentSessionId: 'agent-perf-proxy', ctmSessionId: SESSION, provider: 'claude', maxBytes: 8 * 1024 * 1024,
    });
    assert.ok(result.inserted > 0);
    const found = rows(db);
    assert.equal(found.length, 1, 'every call named the one key, so exactly one row exists');
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0500');
    assert.equal(found[0].touch_count, 1, 'one TURN named it, so the toucher count is 1');
    // One batched read + one multi-row upsert per slice, plus a one-off schema ensure: a small fixed
    // number. The bound is well below the per-call statement count a naive store would issue (2,000).
    assert.ok(counting._stmtCounts.ledger <= 12,
      `ledger statements = ${counting._stmtCounts.ledger} (total ${counting._stmtCounts.total})`);
  }));
});

// Extras: listing order, search, the merge rules, file tools, and the flag polarity ------------------

test('listing puts created/edited before referenced, then newest first', async () => {
  await withClonedDb(async (db) => {
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 't1', atMs: 10, refs: [
      { key: 'url:https://example.com/read', kind: 'url', url: 'https://example.com/read', action: 'referenced', labels: [] },
    ], promptText: 'p', finalText: 'f' });
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 't2', atMs: 20, refs: [
      { key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc', url: DOC, action: 'edited', labels: [] },
    ], promptText: 'p', finalText: 'f' });
    const listed = listSessionArtifacts(db, { sessionId: SESSION });
    assert.equal(listed[0].artifact_key, 'gdoc:EXAMPLEDOCID0001');
    assert.equal(listed[1].artifact_key, 'url:https://example.com/read');
    assert.equal(listSessionArtifacts(db, { sessionId: 'no-such-session' }).length, 0);
  });
});

test('search returns BM25-ordered rows and honours the session filter', async () => {
  await withClonedDb(async (db) => {
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 't1', atMs: 10, refs: [
      { key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc', url: DOC, action: 'edited', labels: ['Example Inventory Tracker'] },
    ], promptText: 'p', finalText: 'f' });
    recordArtifactRefs(db, { sessionId: 'other-session', turnId: 't1', atMs: 10, refs: [
      { key: 'gdoc:EXAMPLEDOCID0002', kind: 'gdoc', url: DOC, action: 'edited', labels: ['Example Inventory Tracker'] },
    ], promptText: 'p', finalText: 'f' });
    const hits = searchArtifacts(db, { query: 'Example Inventory Tracker' });
    assert.equal(hits.length, 2);
    assert.ok(Number.isFinite(hits[0].rank));
    const scoped = searchArtifacts(db, { query: 'Example Inventory Tracker', sessionIds: [SESSION] });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].artifact_key, 'gdoc:EXAMPLEDOCID0001');
    assert.equal(searchArtifacts(db, { query: '' }).length, 0);
  });
});

test('a later reference does not downgrade an edited action, and the FTS row follows the content row', async () => {
  await withClonedDb(async (db) => {
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 't1', atMs: 10, refs: [
      { key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc', url: DOC, action: 'edited', labels: ['One'] },
    ], promptText: 'p', finalText: 'f' });
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 't2', atMs: 20, refs: [
      { key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc', url: DOC, action: 'referenced', labels: ['Two'] },
    ], promptText: 'p', finalText: 'f' });
    const row = rows(db)[0];
    assert.equal(row.action, 'edited');
    assert.deepEqual(JSON.parse(row.labels_json), ['One', 'Two']);
    assert.equal(searchArtifacts(db, { query: 'One' }).length, 1);
    assert.equal(searchArtifacts(db, { query: 'Two' }).length, 1);
  });
});

test('a file-write tool call records a file: row even with no document URL', async () => {
  await withClonedDb(async (raw) => {
    const db = providerHandle(raw);
    await appendMessages(db, [
      humanPrompt('write the note'),
      toolCall('Write', { file_path: '/tmp/example/notes.txt', content: 'hi' }),
      assistantFinal('written.'),
    ]);
    const found = rows(raw);
    assert.equal(found.length, 1);
    assert.equal(found[0].artifact_key, 'file:/tmp/example/notes.txt');
    assert.equal(found[0].action, 'edited');
  });
});

test('deleting the FTS content row leaves no orphan index entry', async () => {
  await withClonedDb(async (db) => {
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 't1', atMs: 10, refs: [
      { key: 'gdoc:EXAMPLEDOCID0001', kind: 'gdoc', url: DOC, action: 'edited', labels: ['Example Inventory Tracker'] },
    ], promptText: 'p', finalText: 'f' });
    assert.equal(searchArtifacts(db, { query: 'Example Inventory Tracker' }).length, 1);
    deleteArtifactRefsForTurn(db, { sessionId: SESSION, turnId: 't1' });
    assert.equal(searchArtifacts(db, { query: 'Example Inventory Tracker' }).length, 0,
      'the delete trigger removed the index entry');
    // An FTS5 external-content table is only ever readable through a MATCH — a bare
    // `SELECT count(*) FROM session_artifacts_fts` would try to read the content table's `labels`
    // column, which does not exist (the table stores `labels_json`).
    const indexed = db.prepare('SELECT count(*) AS n FROM session_artifacts_fts WHERE session_artifacts_fts MATCH ?')
      .get('Example').n;
    assert.equal(indexed, 0, 'no orphan index entry survives the content-row delete');
  });
});

test('the flag helper reads CTM_SESSION_ARTIFACTS with a default-ON polarity', () => {
  const prior = process.env.CTM_SESSION_ARTIFACTS;
  try {
    delete process.env.CTM_SESSION_ARTIFACTS;
    assert.equal(sessionArtifactsEnabled(), true);
    process.env.CTM_SESSION_ARTIFACTS = '0';
    assert.equal(sessionArtifactsEnabled(), false);
    process.env.CTM_SESSION_ARTIFACTS = '1';
    assert.equal(sessionArtifactsEnabled(), true);
  } finally {
    if (prior === undefined) delete process.env.CTM_SESSION_ARTIFACTS;
    else process.env.CTM_SESSION_ARTIFACTS = prior;
  }
});

// Store guards: the failure paths of the calls the ingest hook makes ---------------------------------

test('the writers reject a missing handle or session and a no-op write creates no table', async () => {
  await withClonedDb(async (db) => {
    assert.throws(() => recordArtifactRefs(null, { sessionId: SESSION, refs: [] }), /db is required/);
    assert.throws(() => recordArtifactRefs(db, { sessionId: '  ', refs: [] }), /sessionId is required/);
    assert.deepEqual(recordArtifactRefs(db, { sessionId: SESSION, refs: [] }), { upserted: 0 });
    assert.deepEqual(recordArtifactRefs(db, { sessionId: SESSION, refs: null }), { upserted: 0 });
    assert.equal(hasLedger(db), false, 'a write with nothing to record never creates the ledger');
    assert.throws(() => recordToolRowRefs(null, { sessionId: SESSION, items: [], refs: [] }), /db is required/);
    assert.deepEqual(recordToolRowRefs(db, { sessionId: SESSION, items: [], refs: [] }), { upserted: 0 });
    assert.throws(() => deleteArtifactRefsForPurgedTurns(null, { sessionId: SESSION, turnIds: ['t'] }), /db is required/);
    assert.deepEqual(deleteArtifactRefsForPurgedTurns(db, { sessionId: SESSION, turnIds: [] }), { deleted: 0 });
    assert.deepEqual(deleteArtifactRefsForPurgedTurns(db, { sessionId: SESSION, turnIds: null }), { deleted: 0 });
  });
});

test('a ref with no kept row before it in file order is skipped, not attributed to a later turn', async () => {
  await withClonedDb(async (db) => {
    const result = recordToolRowRefs(db, {
      sessionId: SESSION,
      items: [{ rowOrdinal: 5, turnId: 'turn-5', text: 'final', kind: 'assistant_final' }],
      refs: [
        { key: 'gdoc:EXAMPLEDOCIDBEFORE', kind: 'gdoc', url: '', action: 'edited', labels: [], rowOrdinal: 1 },
        { key: 'gdoc:EXAMPLEDOCIDAFTER', kind: 'gdoc', url: '', action: 'edited', labels: [], rowOrdinal: 9 },
      ],
      atMs: 3,
    });
    assert.equal(result.upserted, 1);
    assert.deepEqual(rows(db).map((row) => row.artifact_key), ['gdoc:EXAMPLEDOCIDAFTER']);
  });
});

test('the purge sweep deletes each purged turn-solo row and leaves shared rows alone', async () => {
  await withClonedDb(async (db) => {
    const ref = (n) => [{ key: `gdoc:EXAMPLEDOCID00${n}`, kind: 'gdoc', url: '', action: 'edited', labels: [] }];
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'sweep-a', atMs: 1, refs: ref(1), promptText: 'p', finalText: 'f' });
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'sweep-b', atMs: 2, refs: ref(2), promptText: 'p', finalText: 'f' });
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'sweep-a', atMs: 3, refs: ref(3), promptText: 'p', finalText: 'f' });
    recordArtifactRefs(db, { sessionId: SESSION, turnId: 'sweep-c', atMs: 4, refs: ref(3), promptText: 'p', finalText: 'f' });
    const deleted = deleteArtifactRefsForPurgedTurns(db, { sessionId: SESSION, turnIds: ['sweep-a', 'sweep-b', 'sweep-b'] });
    assert.equal(deleted.deleted, 2, 'sweep-a drops its solo row and sweep-b its own');
    assert.deepEqual(rows(db).map((row) => row.artifact_key), ['gdoc:EXAMPLEDOCID003'],
      'the row sweep-c still names survives');
  });
});

// ----------------------------------------------------------------------------------------
//
// The backfill DEFAULT reader re-parses the stored transcript with the ingest parser, which DROPS
// every tool row. Without `collectArtifactRefs` the parser reports nothing about those dropped rows, so
// the backfill wrote zero refs for a transcript whose document id lives only in a tool input. These
// tests drive the default reader (no injected `readMessages`) against a real stored transcript file.

test('the default backfill reader recovers the ref a dropped tool row named', async () => {
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, 'claude-backfill.jsonl', claudeToolCallTurn('EXAMPLEDOCID0301'));
    ingestToEof(db, {
      filePath: file, agentSessionId: 'agent-backfill-1', ctmSessionId: SESSION, provider: 'claude',
    });
    assert.equal(rows(db).length, 1, 'the live ingest filled the ledger first');
    deleteSessionArtifacts(db, SESSION);
    assert.equal(rows(db).length, 0, 'the ledger starts empty for the backfill');

    const sink = { artifactRefs: [] };
    const messages = defaultReadMessages(db, SESSION, sink);
    assert.equal(sink.artifactRefs.length, 1, "the reader reports the dropped tool row's ref");
    assert.equal(sink.artifactRefs[0].key, 'gdoc:EXAMPLEDOCID0301');
    assert.ok(Number.isFinite(Number(sink.artifactRefs[0].rowOrdinal)), 'the ref is positioned in file order');
    assert.ok(messages.some((message) => Number.isFinite(Number(message.rowOrdinal))),
      'the kept rows carry the ordinals the attribution walks');

    const result = backfillSessionArtifacts(db, { sessionId: SESSION });
    assert.equal(result.refs, 1);
    assert.equal(result.written, 1, 'the default reader writes the row the tool input named');
    const found = rows(db);
    assert.equal(found.length, 1);
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0301');
    assert.equal(found[0].action, 'edited');
    assert.equal(found[0].touch_count, 1);
    assert.match(found[0].context, /^Please run the example update \|/,
      'the row is attributed to the turn of the kept prompt before it');
  }));
});

test('a stored transcript that has since vanished is skipped, never thrown', async () => {
  await withClonedDb(async (db, dir) => {
    // A transcript_files row whose file is gone is what a pruned transcript leaves behind. The reader
    // must skip it (the ENOENT branch) and the backfill must report zero refs without throwing.
    const missing = path.join(dir, 'pruned-transcript.jsonl');
    db.exec(`CREATE TABLE IF NOT EXISTS transcript_files (
      jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT NOT NULL, ctm_session_id TEXT, provider TEXT,
      status TEXT DEFAULT 'ok')`);
    db.prepare('INSERT INTO transcript_files (jsonl_path, agent_session_id, ctm_session_id, provider) VALUES (?,?,?,?)')
      .run(missing, 'agent-pruned-1', SESSION, 'claude');

    const sink = { artifactRefs: [] };
    assert.deepEqual(defaultReadMessages(db, SESSION, sink), []);
    assert.deepEqual(sink.artifactRefs, []);
    const result = backfillSessionArtifacts(db, { sessionId: SESSION });
    assert.equal(result.refs, 0);
    assert.equal(result.written, 0);
  });
});

// ----------------------------------------------------------------------------------------
//
// `flattenInputText` kept only the string VALUES of a tool input, so a structured `{"title": "…"}`
// reached the label rules without its key and never matched. The label keys are named once
// (`extract.js`), so the flattener and the regex cannot disagree.

test('a structured title in a tool input reaches the labels', () => {
  assert.ok(flattenInputText({ documentId: 'EXAMPLEDOCID0201', title: 'Examplecorp Check-in' })
    .includes('title: Examplecorp Check-in'), 'the key rides beside its value');
  assert.deepEqual(
    extractLabels(flattenInputText({ title: 'Examplecorp Check-in' })),
    ['Examplecorp Check-in'],
  );
  // A nested object and an array index are transparent to the walk.
  assert.ok(flattenInputText({ body: { requests: [{ addSheet: { properties: { tabTitle: 'Examplecorp Check-in' } } }] } })
    .includes('tabTitle: Examplecorp Check-in'));
  // A non-label key is still not a label, and a non-JSON string is flattened as it always was.
  assert.deepEqual(extractLabels(flattenInputText({ note: 'Examplecorp Check-in' })), []);
  assert.equal(flattenInputText('plain Examplecorp Check-in text'), 'plain Examplecorp Check-in text');

  const refs = extractArtifactRefs({
    source: 'tool_call', tool: 'mcp__example__update_document',
    input: { documentId: 'EXAMPLEDOCID0201', title: 'Examplecorp Check-in', method: 'documents.batchUpdate' },
  });
  assert.equal(refs.length, 1);
  assert.equal(refs[0].key, 'gdoc:EXAMPLEDOCID0201');
  assert.equal(refs[0].action, 'edited');
  assert.deepEqual(refs[0].labels, ['Examplecorp Check-in']);
});

test('an ingested structured title lands in labels_json and is findable by search', async () => {
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const turn = [
      { type: 'user', timestamp: TS, uuid: 'u1', cwd: '/tmp/example',
        message: { role: 'user', content: [{ type: 'text', text: 'Please update the check-in document' }] } },
      { type: 'assistant', timestamp: TS, uuid: 'a1', parentUuid: 'u1',
        message: { role: 'assistant', model: 'example-model', content: [
          { type: 'text', text: 'Updating.' },
          { type: 'tool_use', id: 'call-2', name: 'mcp__example__update_document',
            input: { documentId: 'EXAMPLEDOCID0202', title: 'Examplecorp Check-in', method: 'documents.batchUpdate' } },
        ] } },
      { type: 'assistant', timestamp: TS, uuid: 'a2', parentUuid: 'a1',
        message: { role: 'assistant', model: 'example-model', content: [{ type: 'text', text: 'Updated.' }] } },
    ];
    const file = writeJsonl(dir, 'claude-labels.jsonl', turn);
    ingestToEof(db, {
      filePath: file, agentSessionId: 'agent-labels-1', ctmSessionId: SESSION, provider: 'claude',
    });
    const found = rows(db);
    assert.equal(found.length, 1);
    assert.equal(found[0].artifact_key, 'gdoc:EXAMPLEDOCID0202');
    assert.deepEqual(JSON.parse(found[0].labels_json), ['Examplecorp Check-in'],
      'the structured title is the label, not an empty list');

    const hits = searchArtifacts(db, { query: 'check-in', sessionIds: [SESSION] });
    assert.equal(hits.length, 1, 'the label is searchable');
    assert.equal(hits[0].artifact_key, 'gdoc:EXAMPLEDOCID0202');
    assert.equal(hits[0].url, 'https://docs.google.com/document/d/EXAMPLEDOCID0202/edit',
      'and the stored url is the document page, not the API method that touched it');
  }));
});

// ----------------------------------------------------------------------------------------
//
// The ledger's `url` column stored the URL the tool happened to call, so a Docs API mutation was
// stored as an endpoint nobody can open. A kind whose id alone places it (gdoc/gsheet/gslides/gdrive/
// github-pr/github-issue) now stores the canonical page; a kind the id cannot place keeps its URL.

test('a mutating API URL canonicalizes to the document page for every placed kind', () => {
  const cases = [
    ['https://docs.google.com/document/d/EXAMPLEDOCID0501/batchUpdate',
      'gdoc:EXAMPLEDOCID0501', 'https://docs.google.com/document/d/EXAMPLEDOCID0501/edit'],
    ['https://docs.googleapis.com/v1/documents/EXAMPLEDOCID0502:batchUpdate',
      'gdoc:EXAMPLEDOCID0502', 'https://docs.google.com/document/d/EXAMPLEDOCID0502/edit'],
    ['https://sheets.googleapis.com/v4/spreadsheets/EXAMPLESHEET0503/values:batchUpdate',
      'gsheet:EXAMPLESHEET0503', 'https://docs.google.com/spreadsheets/d/EXAMPLESHEET0503/edit'],
    ['https://slides.googleapis.com/v1/presentations/EXAMPLESLIDES05:batchUpdate',
      'gslides:EXAMPLESLIDES05', 'https://docs.google.com/presentation/d/EXAMPLESLIDES05/edit'],
    ['https://drive.google.com/file/d/EXAMPLEFILEID05/view',
      'gdrive:EXAMPLEFILEID05', 'https://drive.google.com/file/d/EXAMPLEFILEID05/view'],
    ['https://github.com/Examplecorp/example-repo/pull/42#discussion_r1',
      'github-pr:Examplecorp/example-repo#42', 'https://github.com/Examplecorp/example-repo/pull/42'],
    ['https://github.com/Examplecorp/example-repo/issues/7#issuecomment-1',
      'github-issue:Examplecorp/example-repo#7', 'https://github.com/Examplecorp/example-repo/issues/7'],
  ];
  for (const [url, key, canonical] of cases) {
    const got = canonicalizeUrl(url);
    assert.ok(got, `expected a key for ${url}`);
    assert.equal(got.key, key, url);
    assert.equal(got.url, canonical, url);
  }
  // A kind the id cannot place keeps the URL it was found with (verbatim, trailing slash included --
  // the trailing slash is trimmed from the KEY, which dedupes, never from the URL), and an id-free or
  // unknown kind has no canonical form at all.
  assert.equal(canonicalizeUrl('https://tracker.example.com/browse/EX-9').url,
    'https://tracker.example.com/browse/EX-9');
  assert.equal(canonicalizeUrl('https://example.com/Notes/').url, 'https://example.com/Notes/');
  assert.equal(canonicalUrlFor('issue', 'EX-9'), '');
  assert.equal(canonicalUrlFor('gdoc', ''), '');
  assert.equal(canonicalUrlFor('gdoc', null), '');
});

test('both mutating forms reach the ledger as the canonical page', async () => {
  const commandTurn = (id, command) => [
    { type: 'user', timestamp: TS, uuid: 'u1', cwd: '/tmp/example',
      message: { role: 'user', content: [{ type: 'text', text: 'Please run the example update' }] } },
    { type: 'assistant', timestamp: TS, uuid: 'a1', parentUuid: 'u1',
      message: { role: 'assistant', model: 'example-model', content: [
        { type: 'text', text: 'Running it now.' },
        { type: 'tool_use', id, name: 'Bash', input: { command } },
      ] } },
    { type: 'assistant', timestamp: TS, uuid: 'a2', parentUuid: 'a1',
      message: { role: 'assistant', model: 'example-model', content: [{ type: 'text', text: 'Done.' }] } },
  ];
  const forms = [
    ['EXAMPLEDOCID0504', "curl -X POST https://docs.google.com/document/d/EXAMPLEDOCID0504/batchUpdate -d '{}'"],
    ['EXAMPLEDOCID0505', "curl -X POST 'https://docs.googleapis.com/v1/documents/EXAMPLEDOCID0505:batchUpdate' -d '{}'"],
  ];
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    let seq = 0;
    for (const [docId, command] of forms) {
      seq += 1;
      const file = writeJsonl(dir, `claude-canonical-${seq}.jsonl`, commandTurn(`call-canon-${seq}`, command));
      ingestToEof(db, {
        filePath: file, agentSessionId: `agent-canonical-${seq}`, ctmSessionId: SESSION, provider: 'claude',
      });
      const row = rows(db).find((candidate) => candidate.artifact_key === `gdoc:${docId}`);
      assert.ok(row, `the ledger names ${docId}`);
      assert.equal(row.action, 'edited');
      assert.equal(row.url, `https://docs.google.com/document/d/${docId}/edit`,
        'the stored url is the page a person can open, never the API endpoint');
    }
  }));
});

// Automatic, bounded, once-per-database backfill ---------------------------------------------
//
// Everything below drives `lib/session-artifacts/auto-backfill.js` directly (the db-owner op body) and
// the coop registration with a fake scheduler, so no worker process is needed. The transcripts are
// SYNTHETIC JSONL files written into the test's own scratch dir, and they are seeded as "stored
// transcripts the LEDGER NEVER SAW": the file is on disk and the transcript_files row exists, but no
// ingest ever ran — exactly the pre-ledger session the backfill exists for.

// The real transcript_files DDL (lib/transcript-store/parts/01-ensure-transcript.js), so a clone whose
// lazy transcript-store ensure has not run yet still takes the row.
const TRANSCRIPT_FILES_DDL = `
  CREATE TABLE IF NOT EXISTS transcript_files (
    jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT NOT NULL, ctm_session_id TEXT, provider TEXT,
    dev TEXT, ino TEXT, size INTEGER DEFAULT 0, mtime_ms REAL DEFAULT 0, offset INTEGER DEFAULT 0,
    partial_line TEXT DEFAULT '', parser_version INTEGER DEFAULT 1, ingest_chunk_size INTEGER DEFAULT 0,
    status TEXT DEFAULT 'ok', last_error TEXT DEFAULT '', updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`;

function seedStoredTranscript(db, dir, { sessionId, docId, name, mtimeMs, padBytes = 0 }) {
  const records = claudeToolCallTurn(docId);
  if (padBytes > 0) {
    // A synthetic oversized stretch of turn, no artifact of its own, placed BEFORE the document turn —
    // so the byte cap is crossed by VOLUME and the document only appears in a later chunk. Several
    // records rather than one giant line, which is the shape a real rollout has.
    const blocks = [];
    const block = 8192;
    for (let written = 0; written < padBytes; written += block) {
      blocks.push({
        type: 'assistant', timestamp: TS, uuid: `pad-${written}`, parentUuid: 'u1',
        message: { role: 'assistant', model: 'example-model',
          content: [{ type: 'text', text: `${written}:`.padEnd(block, 'x') }] },
      });
    }
    records.splice(1, 0, ...blocks);
  }
  const file = writeJsonl(dir, name, records);
  db.exec(TRANSCRIPT_FILES_DDL);
  db.prepare(`INSERT OR REPLACE INTO transcript_files
      (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms)
      VALUES (?,?,?,?,?,?)`)
    .run(file, `agent-${name}`, sessionId, 'claude', fs.statSync(file).size, mtimeMs);
  return file;
}

const DAY = 24 * 60 * 60 * 1000;

test('automatic backfill: the backfill fills the recent sessions once, skips the old one, then records the complete marker', async () => {
  await withClonedDb(async (db, dir) => {
    const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
    seedStoredTranscript(db, dir, { sessionId: 'example-session-9a-1', docId: 'EXAMPLEDOCID0911', name: 'recent-1.jsonl', mtimeMs: nowMs - 2 * DAY });
    seedStoredTranscript(db, dir, { sessionId: 'example-session-9a-2', docId: 'EXAMPLEDOCID0912', name: 'recent-2.jsonl', mtimeMs: nowMs - 5 * DAY });
    seedStoredTranscript(db, dir, { sessionId: 'example-session-9a-old', docId: 'EXAMPLEDOCID0913', name: 'old.jsonl', mtimeMs: nowMs - 45 * DAY });
    assert.equal(rows(db).length, 0, 'nothing has run yet');

    let result = null;
    for (let step = 0; step < 5; step += 1) {
      result = autoBackfill.runSessionArtifactsBackfillBatch(db, { days: 30, batch: 2, nowMs });
      if (result.complete) break;
    }
    assert.equal(result.complete, true, 'draining the steps reaches the terminal marker');
    assert.equal(autoBackfill.isBackfillComplete(db), true, 'the complete marker is set');

    const keys = (session) => rows(db, session).map((row) => row.artifact_key);
    assert.deepEqual(keys('example-session-9a-1'), ['gdoc:EXAMPLEDOCID0911']);
    assert.deepEqual(keys('example-session-9a-2'), ['gdoc:EXAMPLEDOCID0912']);
    assert.deepEqual(rows(db, 'example-session-9a-old'), [], 'a session older than 30 days is never scanned');

    const after = autoBackfill.runSessionArtifactsBackfillBatch(db, { days: 30, batch: 2, nowMs });
    assert.equal(after.scanned, 0, 'a further step does no work');
    assert.equal(after.complete, true);
  });
});

test('automatic backfill: a long session is RESUMED chunk by chunk — the document only in the LAST chunk is reached, and each step stays inside the cap', async () => {
  await withClonedDb(async (db, dir) => {
    const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
    const cap = 4096;
    const LONG = 'example-session-9b-long';
    // The shape this WP exists for: a long rollout whose document is created near the END. A HEAD-ONLY
    // reader (the previous revision of this job) stops at the first cap, never sees it, and records the
    // session 'truncated' — the document is simply missing from the ledger.
    const file = seedStoredTranscript(db, dir, {
      sessionId: LONG, docId: 'EXAMPLEDOCID0921', name: 'long.jsonl', mtimeMs: nowMs - DAY, padBytes: 5 * cap,
    });
    const fileSize = fs.statSync(file).size;
    assert.ok(fileSize > 5 * cap, 'the transcript is several caps long');
    // A second, NEWER session stays in the page the whole time: it must not be started until the
    // in-progress one finishes.
    seedStoredTranscript(db, dir, {
      sessionId: 'example-session-9b-small', docId: 'EXAMPLEDOCID0922', name: 'small.jsonl', mtimeMs: nowMs - 2 * DAY,
    });

    const options = { days: 30, batch: 1, byteCap: cap, nowMs };
    const progress = () => autoBackfill.readBackfillProgress(db, LONG);
    let steps = 0;
    for (; steps < 40; steps += 1) {
      const step = autoBackfill.runSessionArtifactsBackfillBatch(db, options);
      assert.equal(step.scanned, 1, 'batch=1 advances exactly one session per step');
      assert.equal(step.sessions[0].sessionId, LONG, 'an in-progress session is picked before a new one');
      assert.ok(step.bytesRead <= cap, `step ${steps} read at most the cap (${step.bytesRead} <= ${cap})`);
      if (progress().status !== 'in_progress') break;
    }
    assert.ok(steps >= 4, `the session was read over several steps (${steps + 1})`);
    assert.equal(progress().status, 'done', 'the session ends done once its last file reaches EOF');
    assert.equal(progress().bytes_read, fileSize, 'every byte of the file was read');
    assert.deepEqual(rows(db, LONG).map((row) => row.artifact_key), ['gdoc:EXAMPLEDOCID0921'],
      'the document, which is only in the last chunk, is in the ledger');
    assert.equal(progress().file_index, 1, 'the cursor moved past the last file');

    const rest = autoBackfill.runSessionArtifactsBackfillBatch(db, options);
    assert.equal(rest.scanned, 1, 'the new session is picked only after the long one finished');
    assert.equal(rest.sessions[0].sessionId, 'example-session-9b-small');
    assert.deepEqual(rows(db, 'example-session-9b-small').map((row) => row.artifact_key), ['gdoc:EXAMPLEDOCID0922']);

    const exhausted = autoBackfill.runSessionArtifactsBackfillBatch(db, options);
    assert.equal(exhausted.scanned, 0, 'nothing is left');
    assert.equal(exhausted.complete, true, 'and the 30-day set is exhausted');
  });
});

test('automatic backfill: the terminal marker waits for every candidate — a page shorter than the batch never ends the job while a session is still in_progress', async () => {
  await withClonedDb(async (db, dir) => {
    const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
    const cap = 4096;
    const LONG = 'example-session-9i-long';
    // batch=2 with ONE long session: once the short one finishes, every later page holds a single row —
    // shorter than the batch. A marker keyed on the page size alone would fire there and abandon the long
    // session with its document unread.
    const file = seedStoredTranscript(db, dir, {
      sessionId: LONG, docId: 'EXAMPLEDOCID0991', name: 'long.jsonl', mtimeMs: nowMs - DAY, padBytes: 5 * cap,
    });
    seedStoredTranscript(db, dir, {
      sessionId: 'example-session-9i-small', docId: 'EXAMPLEDOCID0992', name: 'small.jsonl', mtimeMs: nowMs - 2 * DAY,
    });

    const options = { days: 30, batch: 2, byteCap: cap, nowMs };
    const progress = () => autoBackfill.readBackfillProgress(db, LONG);
    let steps = 0;
    for (; steps < 40; steps += 1) {
      const step = autoBackfill.runSessionArtifactsBackfillBatch(db, options);
      if (progress() && progress().status === 'in_progress') {
        assert.equal(step.complete, false, `step ${steps}: a still-in_progress session keeps the job open`);
        assert.equal(autoBackfill.isBackfillComplete(db), false, `step ${steps}: and writes no terminal marker`);
      }
      if (step.complete) break;
    }
    assert.equal(progress().status, 'done', 'the long session is driven to EOF, never abandoned mid-file');
    assert.equal(progress().bytes_read, fs.statSync(file).size, 'every byte of it was read');
    assert.deepEqual(rows(db, LONG).map((row) => row.artifact_key), ['gdoc:EXAMPLEDOCID0991'],
      'the document in the last chunk reached the ledger even though the page held one row');
    assert.deepEqual(rows(db, 'example-session-9i-small').map((row) => row.artifact_key), ['gdoc:EXAMPLEDOCID0992']);
    assert.equal(autoBackfill.isBackfillComplete(db), true, 'and only then is the job complete');
  });
});

test('automatic backfill: a session past the total ceiling is recorded `too_large` and never retried', async () => {
  await withClonedDb(async (db, dir) => {
    const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
    const cap = 4096;
    const HUGE = 'example-session-9h-too-large';
    seedStoredTranscript(db, dir, {
      sessionId: HUGE, docId: 'EXAMPLEDOCID0981', name: 'huge.jsonl', mtimeMs: nowMs - DAY, padBytes: 5 * cap,
    });

    const options = { days: 30, batch: 1, byteCap: cap, maxTotalBytes: 3 * cap, nowMs };
    for (let step = 0; step < 10; step += 1) {
      const result = autoBackfill.runSessionArtifactsBackfillBatch(db, options);
      if (result.tooLarge || result.complete) break;
    }
    const progress = autoBackfill.readBackfillProgress(db, HUGE);
    assert.equal(progress.status, 'too_large', 'the hard ceiling stops the session');
    assert.ok(progress.bytes_read > 3 * cap, 'and it is past the ceiling, not merely at it');
    assert.equal(progress.completed_ms > 0, true, 'the terminal outcome is stamped');

    const after = autoBackfill.runSessionArtifactsBackfillBatch(db, options);
    assert.equal(after.scanned, 0, 'a too_large session is never retried');
    assert.equal(after.tooLarge, 0);
    assert.equal(autoBackfill.isBackfillComplete(db), true, 'and it counts as finished for the terminal marker');
    assert.deepEqual(rows(db, HUGE), [], 'the document at the end was never reached — and is not chased again');
  });
});

test('automatic backfill: re-running the backfill op leaves every row byte-identical, and a live-ingested row is not double counted', async () => {
  await withV2Ingest(() => withClonedDb(async (db, dir) => {
    ensureConversationKernelTables(db);
    const file = writeJsonl(dir, 'live-replay.jsonl', claudeToolCallTurn('EXAMPLEDOCID0931'));
    ingestToEof(db, { filePath: file, agentSessionId: 'agent-replay-1', ctmSessionId: SESSION, provider: 'claude' });
    assert.equal(rows(db).length, 1, 'the live ingest filled the ledger first');
    const before = JSON.stringify(rows(db));

    const first = autoBackfill.runSessionArtifactsBackfillBatch(db, { batch: 4 });
    assert.equal(first.scanned, 1, 'the live-ingested session is a candidate');
    assert.equal(JSON.stringify(rows(db)), before, 'the backfill leaves every live row byte-identical');
    assert.equal(rows(db)[0].touch_count, 1, 'and never double counts the live toucher');

    // Run the op over the SAME session again. The durable progress row and the terminal marker are what
    // stop a repeat in production, so clear BOTH — this is the honest "apply the op twice" the
    // acceptance criterion names, with nothing but FILL mode keeping the rows identical.
    db.prepare('DELETE FROM session_artifacts_backfill WHERE session_id=?').run(SESSION);
    db.prepare('DELETE FROM session_artifacts_backfill_state').run();
    const second = autoBackfill.runSessionArtifactsBackfillBatch(db, { batch: 4 });
    assert.equal(second.scanned, 1, 'the op really ran over the session again');
    assert.equal(second.rows, 0, 'and inserted nothing');
    assert.equal(JSON.stringify(rows(db)), before, 'a re-run is a byte-level no-op');

    // A crash BETWEEN the ledger write and the cursor advance: the chunk was applied but the
    // transaction that would have moved the cursor never committed, so the SAME chunk is read again
    // from the same offset. It must not double count — that is what makes the cursor advance safe to
    // keep in the same transaction as the fill. (The terminal marker is cleared for the same reason as
    // above: it, not the code, is what would stop the replay in production.)
    db.prepare('DELETE FROM session_artifacts_backfill_state').run();
    db.prepare(`UPDATE session_artifacts_backfill
        SET status='in_progress', file_index=0, next_offset=0, partial_line='', ordinal_base=0, bytes_read=0
      WHERE session_id=?`).run(SESSION);
    const replayed = autoBackfill.runSessionArtifactsBackfillBatch(db, { batch: 4 });
    assert.equal(replayed.scanned, 1, 'the same chunk is read again');
    assert.equal(replayed.rows, 0, 'and inserts nothing');
    assert.equal(rows(db)[0].touch_count, 1, 'touch_count does not move on the replay');
    assert.equal(JSON.stringify(rows(db)), before, 'the ledger is byte-identical after a replayed chunk');
  }));
});

test('automatic backfill: CTM_SESSION_ARTIFACTS=0 or CTM_SESSION_ARTIFACTS_BACKFILL=0 gates the job off and makes the op a no-op', async () => {
  const priorArtifacts = process.env.CTM_SESSION_ARTIFACTS;
  const priorBackfill = process.env.CTM_SESSION_ARTIFACTS_BACKFILL;
  const jobs = [];
  const scheduler = { register: (def) => { jobs.push(def); return def; } };
  const runCtm = { _runCtmDbWorkerOp: async () => ({ scanned: 0, rows: 0, hasMore: false, complete: true }) };
  try {
    delete process.env.CTM_SESSION_ARTIFACTS_BACKFILL;
    process.env.CTM_SESSION_ARTIFACTS = '0';
    assert.equal(autoBackfill.backfillEnabled(), false);
    autoBackfill.registerSessionArtifactsBackfill(scheduler, { runCtm });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].startGate(), false, 'CTM_SESSION_ARTIFACTS=0 gates the job off');

    process.env.CTM_SESSION_ARTIFACTS = '1';
    process.env.CTM_SESSION_ARTIFACTS_BACKFILL = '0';
    assert.equal(autoBackfill.backfillEnabled(), false);
    assert.equal(jobs[0].startGate(), false, 'CTM_SESSION_ARTIFACTS_BACKFILL=0 gates the job off');
    await withClonedDb(async (db, dir) => {
      seedStoredTranscript(db, dir, { sessionId: SESSION, docId: 'EXAMPLEDOCID0941', name: 'gated.jsonl', mtimeMs: Date.now() });
      const result = autoBackfill.runSessionArtifactsBackfillBatch(db, { batch: 4 });
      assert.equal(result.skipped, 'disabled');
      assert.equal(result.scanned, 0);
      assert.equal(rows(db).length, 0, 'the op writes nothing while the flag is off');
    });

    delete process.env.CTM_SESSION_ARTIFACTS_BACKFILL;
    process.env.CTM_SESSION_ARTIFACTS = '1';
    assert.equal(autoBackfill.backfillEnabled(), true, 'both flags default ON');
    assert.equal(jobs[0].startGate(), true);
  } finally {
    if (priorArtifacts === undefined) delete process.env.CTM_SESSION_ARTIFACTS;
    else process.env.CTM_SESSION_ARTIFACTS = priorArtifacts;
    if (priorBackfill === undefined) delete process.env.CTM_SESSION_ARTIFACTS_BACKFILL;
    else process.env.CTM_SESSION_ARTIFACTS_BACKFILL = priorBackfill;
  }
});

test('automatic backfill: progress is durable — a restarted job resumes and never re-does a finished session', async () => {
  const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
  await withClonedDb(async (db, dir) => {
    for (const [n, sessionId, docId] of [
      [1, 'example-session-9e-1', 'EXAMPLEDOCID0951'],
      [2, 'example-session-9e-2', 'EXAMPLEDOCID0952'],
      [3, 'example-session-9e-3', 'EXAMPLEDOCID0953'],
    ]) {
      seedStoredTranscript(db, dir, { sessionId, docId, name: `resume-${n}.jsonl`, mtimeMs: nowMs - n * DAY });
    }

    const first = autoBackfill.runSessionArtifactsBackfillBatch(db, { days: 30, batch: 1, nowMs });
    assert.equal(first.scanned, 1);
    const progressBefore = db.prepare(
      'SELECT session_id, status, refs_written, bytes_read, completed_ms FROM session_artifacts_backfill ORDER BY session_id',
    ).all();
    assert.deepEqual(progressBefore.map((row) => row.session_id), ['example-session-9e-1'],
      'the progress row is IN THE TABLE, not in process memory');
    assert.equal(autoBackfill.isBackfillComplete(db), false);

    // The restart surface. The op keeps NO in-process state — every fact it reads (which sessions are
    // done, whether the set is complete) lives in the two v108 tables — so a fresh invocation after a
    // boot is exactly what a restarted process does. (Reopening the file through a second db handle is
    // the SAME claim, but a static `require('../db')` would move this file into the integration tier;
    // a literal reopen needs the integration tier.)
    const after = autoBackfill.runSessionArtifactsBackfillBatch(db, { days: 30, batch: 1, nowMs });
    assert.equal(after.scanned, 1, 'the job continues where it stopped');
    assert.equal(after.sessions[0].sessionId, 'example-session-9e-2', 'and never re-does the finished session');
    assert.equal(rows(db, 'example-session-9e-1').length, 1, 'the finished session keeps its single row');
    assert.deepEqual(db.prepare(
      'SELECT session_id, status, refs_written, bytes_read, completed_ms FROM session_artifacts_backfill WHERE session_id=?',
    ).get('example-session-9e-1'), progressBefore[0], 'and its progress row is byte-identical — no redo');
  });
});

test('automatic backfill: the op is declared on the low background lane and the worker switch actually dispatches it', async () => {
  const declaration = getDbOwnerOpDeclaration(autoBackfill.OP_NAME);
  assert.equal(declaration.opClass, 'background', 'the tick runs on the low background lane');
  assert.doesNotThrow(() => assertDbOwnerOpDispatch(declaration, {
    op: autoBackfill.OP_NAME, priority: 'low', viaCoopScheduler: true,
  }), 'the declaration accepts exactly how the coop step dispatches it');

  // Drive the real worker switch in-process, the way tests/tombstone-reconcile-db-owner-op.test.js does:
  // S.db answers getDomainDb('firehose') with this test's own cloned handle, so nothing touches real state.
  const prior = { db: workerState.db, ready: workerState.ready, decl: workerState.getDbOwnerOpDeclaration };
  try {
    await withClonedDb(async (db, dir) => {
      const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
      seedStoredTranscript(db, dir, { sessionId: 'example-session-9f-1', docId: 'EXAMPLEDOCID0961', name: 'dispatch.jsonl', mtimeMs: nowMs - DAY });
      workerState.db = { getDomainDb: () => db, getDb: () => db };
      workerState.ready = true;
      workerState.getDbOwnerOpDeclaration = getDbOwnerOpDeclaration;

      const result = await _runOp(autoBackfill.OP_NAME, { days: 30, batch: 2, byteCap: 65536, nowMs }, null);
      assert.equal(result.scanned, 1, 'the switch dispatches the payload to the op body');
      assert.deepEqual(rows(db, 'example-session-9f-1').map((row) => row.artifact_key), ['gdoc:EXAMPLEDOCID0961']);
    });
  } finally {
    workerState.db = prior.db;
    workerState.ready = prior.ready;
    workerState.getDbOwnerOpDeclaration = prior.decl;
  }
});

// Unlisted shapes: the knob parsers, the coop step's degradation handling, and the two kinds of
// unreadable stored transcript. None of them is named by an acceptance criterion, and each is a way the
// job could wedge a worker or lose the "never retried forever" property.
test('automatic backfill: knob clamping, a degraded/rejecting worker skips a tick, and an unreadable transcript is recorded once', async () => {
  const knobs = ['CTM_SESSION_ARTIFACTS_BACKFILL_BATCH', 'CTM_SESSION_ARTIFACTS_BACKFILL_DAYS',
    'CTM_SESSION_ARTIFACTS_BACKFILL_BYTE_CAP', 'CTM_SESSION_ARTIFACTS_BACKFILL_MAX_TOTAL_BYTES'];
  const priorEnv = Object.fromEntries(knobs.map((name) => [name, process.env[name]]));
  try {
    for (const [value, expected] of [['0', 2], ['999', 64], ['abc', 2], ['4', 4]]) {
      process.env.CTM_SESSION_ARTIFACTS_BACKFILL_BATCH = value;
      assert.equal(autoBackfill.backfillBatchSize(), expected, `batch knob '${value}' -> ${expected}`);
    }
    process.env.CTM_SESSION_ARTIFACTS_BACKFILL_DAYS = '0';
    assert.equal(autoBackfill.backfillDays(), 30, 'a non-positive day window falls back to 30');
    process.env.CTM_SESSION_ARTIFACTS_BACKFILL_BYTE_CAP = '-1';
    assert.equal(autoBackfill.backfillByteCap(), 1024 * 1024, 'a non-positive byte cap falls back to the 1 MiB default');
    process.env.CTM_SESSION_ARTIFACTS_BACKFILL_MAX_TOTAL_BYTES = '-1';
    assert.equal(autoBackfill.backfillMaxTotalBytes(), 256 * 1024 * 1024, 'a non-positive total ceiling falls back to 256 MiB');
    process.env.CTM_SESSION_ARTIFACTS_BACKFILL_MAX_TOTAL_BYTES = '8192';
    assert.equal(autoBackfill.backfillMaxTotalBytes(), 8192, 'an explicit total ceiling is honoured');
  } finally {
    for (const name of knobs) {
      if (priorEnv[name] === undefined) delete process.env[name];
      else process.env[name] = priorEnv[name];
    }
  }

  // The coop step: a degraded db-owner worker does not start the job, a normal tick maps the op result
  // (including the owner timing the scheduler charges), and a rejecting worker call is swallowed — the
  // step must never throw into the scheduler.
  const jobs = [];
  const calls = [];
  const scheduler = { register: (def) => { jobs.push(def); return def; } };
  autoBackfill.registerSessionArtifactsBackfill(scheduler, {
    runCtm: { _runCtmDbWorkerOp: async (op, payload, opts) => { calls.push({ op, payload, opts }); return { hasMore: true, rows: 3, scanned: 2, bytesRead: 10, __ctmOwnerTiming: { serviceMs: 5 } }; } },
    isDegraded: () => true,
  });
  assert.equal(jobs[0].name, 'session-artifacts-backfill');
  assert.equal(jobs[0].sliceBudgetMs, 250);
  assert.equal(jobs[0].hardCeilingMs, 5000);
  assert.equal(jobs[0].startGate(), false, 'a degraded db-owner worker gates the job off');
  assert.deepEqual(await jobs[0].step(), { hasMore: true, items: 3, scanned: 2, progressBytes: 10, ownerTiming: { serviceMs: 5 } });
  assert.equal(calls[0].op, autoBackfill.OP_NAME, 'the step dispatches exactly the declared op');
  assert.equal(calls[0].opts.priority, 'low');
  assert.equal(calls[0].opts.requestClass, 'background');
  assert.equal(calls[0].opts.bestEffort, true);

  autoBackfill.registerSessionArtifactsBackfill(scheduler, { runCtm: { _runCtmDbWorkerOp: async () => { throw new Error('worker down'); } } });
  assert.equal(jobs[1].startGate(), true, 'no degraded probe means the job is startable');
  assert.deepEqual(await jobs[1].step(), { hasMore: false, items: 0, scanned: 0 });

  await withClonedDb(async (db, dir) => {
    const nowMs = Date.parse('2026-02-01T00:00:00.000Z');
    // (a) the stored transcript has since been deleted, (b) the stored path is not a readable JSONL file
    // at all. Both must land as a recorded, never-retried session with zero rows — not a throw, and not a
    // session the job comes back to on every tick.
    seedStoredTranscript(db, dir, { sessionId: 'example-session-9g-vanished', docId: 'EXAMPLEDOCID0971', name: 'vanished.jsonl', mtimeMs: nowMs - DAY });
    fs.rmSync(path.join(dir, 'vanished.jsonl'));
    fs.mkdirSync(path.join(dir, 'not-a-file.jsonl'));
    db.prepare(`INSERT OR REPLACE INTO transcript_files
        (jsonl_path, agent_session_id, ctm_session_id, provider, size, mtime_ms) VALUES (?,?,?,?,?,?)`)
      .run(path.join(dir, 'not-a-file.jsonl'), 'agent-9g-broken', 'example-session-9g-broken', 'claude', 0, nowMs - 2 * DAY);

    const drained = autoBackfill.runSessionArtifactsBackfillBatch(db, { days: 30, batch: 5, nowMs });
    assert.equal(drained.scanned, 2, 'both unreadable stored transcripts were attempted');
    assert.equal(drained.rows, 0, 'neither one writes a ledger row');
    assert.deepEqual(autoBackfill.listBackfillProgress(db).map((row) => row.session_id).sort(),
      ['example-session-9g-broken', 'example-session-9g-vanished'], 'both are recorded, so neither is retried');
    assert.equal(autoBackfill.isBackfillComplete(db), true);

    // A stored transcript that appears AFTER the terminal marker is not picked up: the job is
    // once-per-database by design, and a session ingested now is filled by the live ingest lane instead.
    seedStoredTranscript(db, dir, { sessionId: 'example-session-9g-late', docId: 'EXAMPLEDOCID0972', name: 'late.jsonl', mtimeMs: nowMs - DAY });
    const after = autoBackfill.runSessionArtifactsBackfillBatch(db, { days: 30, batch: 5, nowMs });
    assert.equal(after.scanned, 0);
    assert.deepEqual(rows(db, 'example-session-9g-late'), []);
  });
});
