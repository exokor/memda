'use strict';

// drive-docs (owner's own Google Docs text ingested as `memories` chunk rows).
//
// Everything here runs against INJECTED doubles: a stub `gws` runner (no CLI, no network,
// no Google API) and a fake brain that stores rows in memory (no live brain, no DB file).
// The orchestration contract under test is exactly the one `packages/agent/memory/drive-docs.js`
// takes from its caller (`skills/_bundled/gws-workspace/run.js`).

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const driveDocs = require('../memory/drive-docs');
const driveDocVoice = require('../memory/drive-doc-voice');
const writingPairs = require('../memory/writing-pairs');
// The shared brain fixture (a pre-migrated byte copy re-opened through brain.initDb): the temp-db
// pattern tests/writing-pairs.test.js uses. The classifier writes raw SQL, so it needs a real handle.
const { cloneDb } = require('./helpers/temp-brain-db');

const {
  DOC_CHUNK_CHARS,
  MAX_DOC_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  chunkText,
  listOwnedDocs,
  revisionAuthorship,
  syncOwnedDocs,
} = driveDocs;

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

// ── doubles ───────────────────────────────────────────────────────────────

function makeDoc(id, name, modifiedTime, version) {
  return { id, name, modifiedTime, version };
}

/**
 * Stub gws runner: `gws(args, opts) -> parsed JSON | null`, the same shape run.js builds.
 * `texts` maps docId -> exported plain text; `revisionPages` maps docId -> revision pages;
 * `failExports` is the set of docIds whose export throws.
 */
function makeGwsStub({ docs = [], texts = {}, revisionPages = {}, failExports = [], pages = null } = {}) {
  const calls = [];
  const gws = (args, opts = {}) => {
    calls.push({ args, opts });
    const [, resource, method] = args;
    if (resource === 'files' && method === 'list') {
      if (pages) {
        const params = JSON.parse(args[args.indexOf('--params') + 1]);
        const index = params.pageToken ? Number(params.pageToken) : 0;
        return { files: pages[index] || [], nextPageToken: index + 1 < pages.length ? String(index + 1) : undefined };
      }
      return { files: docs };
    }
    if (resource === 'files' && method === 'export') {
      const params = JSON.parse(args[args.indexOf('--params') + 1]);
      if (failExports.includes(params.fileId)) throw new Error(`stub export failure for ${params.fileId}`);
      const outPath = args[args.indexOf('-o') + 1];
      const text = texts[params.fileId];
      if (typeof text !== 'string') return { error: { message: `no stub text for ${params.fileId}` } };
      fs.writeFileSync(outPath, text);
      return { file: outPath, size: Buffer.byteLength(text, 'utf8') };
    }
    if (resource === 'revisions' && method === 'list') {
      const params = JSON.parse(args[args.indexOf('--params') + 1]);
      if (Object.prototype.hasOwnProperty.call(revisionPages, params.fileId)) return revisionPages[params.fileId];
      return { revisions: [{ lastModifyingUser: { me: true } }] };
    }
    return null;
  };
  const countOf = (method) => calls.filter((call) => call.args.includes(method)).length;
  return { gws, calls, countOf };
}

// Faithful-enough brain double: `listMemories({source, memoryType})` is the live-row
// predicate drive-docs reads, and insert/delete/update memory mirror the real module's
// observable contract (dedup on source+source_id, ids stable across a metadata update).
function makeFakeBrain(seed = []) {
  const rows = seed.map((row) => ({ ...row }));
  const calls = { inserted: [], deleted: [], updated: [] };
  let seq = rows.length;
  return {
    rows,
    calls,
    listMemories({ source, memoryType } = {}) {
      return rows.filter((row) => (!source || row.source === source)
        && (!memoryType || row.memory_type === memoryType));
    },
    insertMemory(mem) {
      calls.inserted.push(mem);
      if (rows.some((row) => row.source === mem.source && row.source_id === mem.source_id)) return null;
      seq += 1;
      const row = { id: `mem-${seq}`, ...mem };
      rows.push(row);
      return { id: row.id };
    },
    async deleteMemory(id) {
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return 0;
      rows.splice(index, 1);
      calls.deleted.push(id);
      return 1;
    },
    updateMemoryMetadata(id, metadata) {
      const row = rows.find((entry) => entry.id === id);
      if (!row) return 0;
      row.metadata = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
      calls.updated.push(id);
      return 1;
    },
  };
}

function chunkRows(brain, docId) {
  return brain.rows
    .filter((row) => row.memory_type === 'drive_doc_chunk' && row.source_id.startsWith(`drive-doc:${docId}:`))
    .sort((a, b) => a.source_id.localeCompare(b.source_id));
}

function makeDocText(count, length) {
  return Array.from({ length: count }, (_, index) => `p${index} ${'a'.repeat(length - 4)}`).join('\n\n');
}

// ── First sync exports, second sync is a no-op, a bumped version rewrites ──

const THREE_DOCS = [
  makeDoc('doc-1', 'Newest', '2026-11-10T10:00:00.000Z', '7'),
  makeDoc('doc-2', 'Middle', '2026-11-09T10:00:00.000Z', '3'),
  makeDoc('doc-3', 'Oldest', '2026-11-08T10:00:00.000Z', '1'),
];
const THREE_TEXTS = {
  'doc-1': makeDocText(70, 100), // 3 chunks
  'doc-2': makeDocText(5, 100),
  'doc-3': makeDocText(2, 100),
};

test('first sync exports every owned doc and writes one chunk row per chunk', async () => {
  const stub = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS });
  const brain = makeFakeBrain();

  const summary = await syncOwnedDocs({ brain, gws: stub.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.docs, 3);
  assert.strictEqual(summary.exported, 3);
  assert.strictEqual(summary.unchanged, 0);
  assert.strictEqual(summary.removed, 0);
  assert.deepStrictEqual(summary.skipped, { too_large: 0, over_budget: 0, export_error: 0 });
  assert.strictEqual(summary.bytes, Object.values(THREE_TEXTS).reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0));

  // The listing asks Drive for exactly the owned-Docs scope, with the fields we read.
  const listCall = stub.calls.find((call) => call.args.includes('list'));
  const listParams = JSON.parse(listCall.args[listCall.args.indexOf('--params') + 1]);
  assert.match(listParams.q, /'me' in owners/);
  assert.match(listParams.q, /mimeType='application\/vnd\.google-apps\.document'/);
  assert.match(listParams.q, /trashed=false/);
  assert.strictEqual(listParams.fields, 'nextPageToken,files(id,name,modifiedTime,version)');
  assert.strictEqual(listParams.pageSize, 1000);

  // One export + one revision call per changed doc.
  assert.strictEqual(stub.countOf('export'), 3);
  assert.strictEqual(stub.countOf('revisions'), 3);

  // Row shape is exactly the chunk-row contract.
  for (const doc of THREE_DOCS) {
    const rows = chunkRows(brain, doc.id);
    const text = THREE_TEXTS[doc.id];
    assert.strictEqual(rows.length, chunkText(text).length, `${doc.id} row count`);
    assert.strictEqual(rows.map((row) => row.content).join(''), text, `${doc.id} text round-trips`);
    rows.forEach((row, index) => {
      const metadata = JSON.parse(row.metadata);
      assert.strictEqual(row.source, 'drive');
      assert.strictEqual(row.memory_type, 'drive_doc_chunk');
      assert.strictEqual(row.source_id, `drive-doc:${doc.id}:${index}`);
      assert.strictEqual(row.source_channel, 'owner@example.com');
      assert.strictEqual(row.subject, doc.name);
      assert.strictEqual(row.importance, 0.3);
      assert.strictEqual(row.timestamp, doc.modifiedTime);
      assert.deepStrictEqual(Object.keys(metadata).sort(), [
        'account', 'authorship', 'bytes', 'chunk_count', 'chunk_index', 'doc_id',
        'doc_sha256', 'modified_time', 'name', 'version',
      ]);
      assert.strictEqual(metadata.doc_id, doc.id);
      assert.strictEqual(metadata.name, doc.name);
      assert.strictEqual(metadata.version, doc.version);
      assert.strictEqual(metadata.modified_time, doc.modifiedTime);
      assert.strictEqual(metadata.authorship, 'solo');
      assert.strictEqual(metadata.chunk_index, index);
      assert.strictEqual(metadata.chunk_count, rows.length);
      assert.strictEqual(metadata.doc_sha256, sha256(text));
      assert.strictEqual(metadata.bytes, Buffer.byteLength(text, 'utf8'));
      assert.strictEqual(metadata.account, 'owner@example.com');
    });
  }

  // Every row the real brain would accept must carry the fields insertMemory requires.
  for (const mem of brain.calls.inserted) {
    assert.ok(mem.source && mem.memory_type && mem.content && mem.timestamp, JSON.stringify(mem.source_id));
  }
});

test('a second sync with unchanged versions exports nothing and calls no revision', async () => {
  const first = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS });
  const brain = makeFakeBrain();
  await syncOwnedDocs({ brain, gws: first.gws, accountEmail: 'owner@example.com' });
  const before = brain.rows.map((row) => ({ ...row }));

  const second = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS });
  const summary = await syncOwnedDocs({ brain, gws: second.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.docs, 3);
  assert.strictEqual(summary.exported, 0);
  assert.strictEqual(summary.unchanged, 3);
  assert.strictEqual(second.countOf('export'), 0, 'unchanged docs must not be exported');
  assert.strictEqual(second.countOf('revisions'), 0, 'unchanged docs must not be revision-scanned');
  assert.deepStrictEqual(brain.rows, before, 'unchanged sync leaves every row untouched');
});

test('a bumped version with new text replaces exactly that doc\'s rows', async () => {
  const first = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS });
  const brain = makeFakeBrain();
  await syncOwnedDocs({ brain, gws: first.gws, accountEmail: 'owner@example.com' });
  const otherRows = [
    ...chunkRows(brain, 'doc-2').map((row) => ({ ...row })),
    ...chunkRows(brain, 'doc-3').map((row) => ({ ...row })),
  ];
  const oldIds = chunkRows(brain, 'doc-1').map((row) => row.id);

  const newText = makeDocText(4, 90);
  const bumped = [
    makeDoc('doc-1', 'Newest', '2026-11-12T09:30:00.000Z', '8'),
    ...THREE_DOCS.slice(1),
  ];
  const second = makeGwsStub({ docs: bumped, texts: { ...THREE_TEXTS, 'doc-1': newText } });
  const summary = await syncOwnedDocs({ brain, gws: second.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.exported, 1);
  assert.strictEqual(summary.unchanged, 2);
  assert.strictEqual(second.countOf('export'), 1, 'only the bumped doc is exported');

  const rows = chunkRows(brain, 'doc-1');
  assert.strictEqual(rows.map((row) => row.content).join(''), newText);
  assert.strictEqual(rows.length, chunkText(newText).length);
  assert.ok(rows.every((row) => !oldIds.includes(row.id)), 'old chunk rows are replaced, not reused');
  assert.strictEqual(JSON.parse(rows[0].metadata).version, '8');
  assert.strictEqual(JSON.parse(rows[0].metadata).doc_sha256, sha256(newText));
  assert.deepStrictEqual(
    [...chunkRows(brain, 'doc-2'), ...chunkRows(brain, 'doc-3')],
    otherRows,
    'other docs are untouched',
  );
});

test('the same text under a new version updates metadata only', async () => {
  const first = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS });
  const brain = makeFakeBrain();
  await syncOwnedDocs({ brain, gws: first.gws, accountEmail: 'owner@example.com' });
  const idsBefore = chunkRows(brain, 'doc-1').map((row) => row.id);

  const bumped = [makeDoc('doc-1', 'Newest', THREE_DOCS[0].modifiedTime, '9'), ...THREE_DOCS.slice(1)];
  const second = makeGwsStub({ docs: bumped, texts: THREE_TEXTS });
  const summary = await syncOwnedDocs({ brain, gws: second.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.exported, 0);
  assert.strictEqual(summary.unchanged, 3);
  const rows = chunkRows(brain, 'doc-1');
  assert.deepStrictEqual(rows.map((row) => row.id), idsBefore, 'chunks are not rewritten when their hash matches');
  assert.ok(rows.every((row) => JSON.parse(row.metadata).version === '9'), 'metadata carries the new version');
  assert.strictEqual(brain.calls.deleted.length, 0, 'no row is deleted for a metadata-only update');
});

// ── Authorship tiers ────────────────────────────────────────────────

test('a revision by another user makes the doc multi; solo docs stay solo', async () => {
  const stub = makeGwsStub({
    docs: THREE_DOCS,
    texts: THREE_TEXTS,
    revisionPages: {
      'doc-2': { revisions: [{ lastModifyingUser: { me: true } }, { lastModifyingUser: { me: false } }] },
    },
  });
  const brain = makeFakeBrain();

  const summary = await syncOwnedDocs({ brain, gws: stub.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.exported, 3);
  const authorshipOf = (docId) => JSON.parse(chunkRows(brain, docId)[0].metadata).authorship;
  assert.strictEqual(authorshipOf('doc-1'), 'solo');
  assert.strictEqual(authorshipOf('doc-2'), 'multi');
  assert.strictEqual(authorshipOf('doc-3'), 'solo');
});

test('an unreadable revision list is unknown, never solo', async () => {
  const stub = makeGwsStub({ docs: [THREE_DOCS[0]], texts: THREE_TEXTS, revisionPages: { 'doc-1': { error: { message: 'boom' } } } });
  const brain = makeFakeBrain();
  await syncOwnedDocs({ brain, gws: stub.gws, accountEmail: 'owner@example.com' });
  assert.strictEqual(JSON.parse(chunkRows(brain, 'doc-1')[0].metadata).authorship, 'unknown');
});

// ── The size caps ───────────────────────────────────────────────────

test('over-budget docs are dropped oldest-first and a 1.2 MB doc is too_large', async () => {
  const docs = [
    makeDoc('doc-a', 'A', '2026-11-10T10:00:00.000Z', '1'),
    makeDoc('doc-b', 'B', '2026-11-09T10:00:00.000Z', '1'),
    makeDoc('doc-huge', 'Huge', '2026-11-08T10:00:00.000Z', '1'),
    makeDoc('doc-c', 'C', '2026-11-07T10:00:00.000Z', '1'),
    makeDoc('doc-d', 'D', '2026-11-06T10:00:00.000Z', '1'),
  ];
  const texts = {
    'doc-a': makeDocText(10, 100),
    'doc-b': makeDocText(10, 100),
    'doc-huge': 'h'.repeat(Math.ceil(MAX_DOC_BYTES * 1.2)),
    'doc-c': makeDocText(10, 100),
    'doc-d': makeDocText(1, 20),
  };
  // Pre-existing rows for the docs that will fall outside the budget must be deleted.
  const stale = (docId, index) => ({
    id: `stale-${docId}-${index}`,
    source: 'drive',
    source_id: `drive-doc:${docId}:${index}`,
    memory_type: 'drive_doc_chunk',
    metadata: JSON.stringify({ doc_id: docId, version: '0' }),
  });
  const brain = makeFakeBrain([stale('doc-c', 0), stale('doc-d', 0), stale('doc-huge', 0)]);
  const stub = makeGwsStub({ docs, texts });

  const summary = await syncOwnedDocs({
    brain,
    gws: stub.gws,
    accountEmail: 'owner@example.com',
    maxTotalBytes: 2100,
  });

  assert.strictEqual(summary.docs, 5);
  assert.strictEqual(summary.exported, 2, 'the two newest docs fit');
  assert.strictEqual(summary.skipped.too_large, 1);
  assert.strictEqual(summary.skipped.over_budget, 2, 'everything after the first overflow is dropped');
  assert.strictEqual(summary.bytes, 2 * Buffer.byteLength(texts['doc-a'], 'utf8'));
  assert.strictEqual(chunkRows(brain, 'doc-a').length > 0, true);
  assert.strictEqual(chunkRows(brain, 'doc-b').length > 0, true);
  for (const docId of ['doc-huge', 'doc-c', 'doc-d']) {
    assert.strictEqual(chunkRows(brain, docId).length, 0, `${docId} keeps no rows`);
  }
  assert.ok(brain.rows.every((row) => !row.id.startsWith('stale-')), 'pre-existing over-budget rows are deleted');
});

test('the total budget defaults to 50 MB and is overridable by MEMDA_DOCS_MAX_BYTES', async () => {
  assert.strictEqual(DEFAULT_MAX_TOTAL_BYTES, 50 * 1024 * 1024);
  const stub = makeGwsStub({ docs: [THREE_DOCS[0]], texts: THREE_TEXTS });
  const brain = makeFakeBrain();

  const previous = process.env.MEMDA_DOCS_MAX_BYTES;
  process.env.MEMDA_DOCS_MAX_BYTES = '10';
  try {
    const summary = await syncOwnedDocs({ brain, gws: stub.gws, accountEmail: 'owner@example.com' });
    assert.strictEqual(summary.exported, 0);
    assert.strictEqual(summary.skipped.over_budget, 1);
  } finally {
    if (previous === undefined) delete process.env.MEMDA_DOCS_MAX_BYTES;
    else process.env.MEMDA_DOCS_MAX_BYTES = previous;
  }
});

// ── A doc that leaves the owned list loses its rows ────────────────

test('a doc removed from the owned list loses its rows', async () => {
  const first = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS });
  const brain = makeFakeBrain();
  await syncOwnedDocs({ brain, gws: first.gws, accountEmail: 'owner@example.com' });
  assert.strictEqual(chunkRows(brain, 'doc-3').length > 0, true);

  const second = makeGwsStub({ docs: THREE_DOCS.slice(0, 2), texts: THREE_TEXTS });
  const summary = await syncOwnedDocs({ brain, gws: second.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.docs, 2);
  assert.strictEqual(summary.removed, 1);
  assert.strictEqual(chunkRows(brain, 'doc-3').length, 0);
  assert.strictEqual(chunkRows(brain, 'doc-1').length > 0, true);
});

// ── One bad export never aborts the sync ───────────────────────────

test('one failing export is counted and the rest still sync', async () => {
  const stub = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS, failExports: ['doc-2'] });
  const brain = makeFakeBrain();

  const summary = await syncOwnedDocs({ brain, gws: stub.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.skipped.export_error, 1);
  assert.strictEqual(summary.exported, 2);
  assert.strictEqual(chunkRows(brain, 'doc-2').length, 0);
  assert.strictEqual(chunkRows(brain, 'doc-1').length > 0, true);
  assert.strictEqual(chunkRows(brain, 'doc-3').length > 0, true);
});

test('a failing export keeps the copy already stored for that doc', async () => {
  const first = makeGwsStub({ docs: THREE_DOCS, texts: THREE_TEXTS });
  const brain = makeFakeBrain();
  await syncOwnedDocs({ brain, gws: first.gws, accountEmail: 'owner@example.com' });
  const stored = chunkRows(brain, 'doc-2').map((row) => row.content).join('');

  const bumped = [THREE_DOCS[0], makeDoc('doc-2', 'Middle', THREE_DOCS[1].modifiedTime, '4'), THREE_DOCS[2]];
  const second = makeGwsStub({ docs: bumped, texts: THREE_TEXTS, failExports: ['doc-2'] });
  const summary = await syncOwnedDocs({ brain, gws: second.gws, accountEmail: 'owner@example.com' });

  assert.strictEqual(summary.skipped.export_error, 1);
  assert.strictEqual(chunkRows(brain, 'doc-2').map((row) => row.content).join(''), stored);
});

// ── chunkText keeps every character ────────────────────────────────

test('chunkText loses no character and never exceeds the chunk size', () => {
  const cases = {
    'paragraphs': makeDocText(70, 100),
    'single long paragraph, no sentence ends': 'x'.repeat(DOC_CHUNK_CHARS * 3 + 17),
    'sentence split': `${'This is a sentence about the owner. '.repeat(400)}`,
    'blank line runs': `a\n\n\n\nb\n${'\n'.repeat(5)}c`,
    'mixed': `title\n\n${makeDocText(3, 120)}\n\n${'y'.repeat(DOC_CHUNK_CHARS + 5)}\n`,
    'exactly at the limit': 'z'.repeat(DOC_CHUNK_CHARS),
    'empty': '',
  };
  for (const [name, text] of Object.entries(cases)) {
    const chunks = chunkText(text);
    assert.strictEqual(chunks.join(''), text, `${name}: chunks concatenate back to the input`);
    assert.ok(chunks.every((chunk) => chunk.length <= DOC_CHUNK_CHARS), `${name}: every chunk <= ${DOC_CHUNK_CHARS}`);
    if (text !== '') assert.ok(chunks.length >= 1, `${name}: non-empty text yields at least one chunk`);
  }
  assert.deepStrictEqual(chunkText(''), [], 'empty text yields no chunks (insertMemory rejects empty content)');
  assert.strictEqual(chunkText('z'.repeat(DOC_CHUNK_CHARS)).length, 1);
  assert.strictEqual(chunkText('z'.repeat(DOC_CHUNK_CHARS + 1)).length, 2);
});

// ── listOwnedDocs ──────────────────────────────────────────────────────────

test('listOwnedDocs follows nextPageToken, dedupes and orders newest-first', async () => {
  const stub = makeGwsStub({
    pages: [
      [makeDoc('doc-old', 'Old', '2026-01-01T00:00:00.000Z', '1'), makeDoc('doc-new', 'New', '2026-11-01T00:00:00.000Z', '2')],
      [makeDoc('doc-mid', 'Mid', '2026-06-01T00:00:00.000Z', '5'), makeDoc('doc-new', 'New', '2026-11-01T00:00:00.000Z', '2')],
    ],
  });
  const docs = await listOwnedDocs(stub.gws);
  assert.deepStrictEqual(docs.map((doc) => doc.id), ['doc-new', 'doc-mid', 'doc-old']);
  assert.strictEqual(stub.calls.length, 2, 'the second page is requested with the first page token');
});

test('revisionAuthorship returns unknown when Drive returns nothing usable', async () => {
  const empty = makeGwsStub({ revisionPages: { 'doc-1': { revisions: [] } } });
  assert.strictEqual(await revisionAuthorship(empty.gws, 'doc-1'), 'unknown');
  const failed = makeGwsStub({ revisionPages: { 'doc-1': null } });
  assert.strictEqual(await revisionAuthorship(failed.gws, 'doc-1'), 'unknown');
});

// ── The MEMDA_DRIVE_DOC_TEXT gate in run.js ────────────────────────

const runPath = require.resolve('../skills/_bundled/gws-workspace/run');
const setupPath = require.resolve('../skills/_bundled/gws-workspace/setup');
const driveDocsPath = require.resolve('../memory/drive-docs');
const voicePath = require.resolve('../memory/drive-doc-voice');
// The real module entries, captured before any test replaces them: run.js must be loaded
// against the REAL drive-docs in the last case below, and against a stub in the others.
const realDriveDocsCache = require.cache[driveDocsPath];
const realVoiceCache = require.cache[voicePath];

const SETUP_STUB = {
  getCredentials: async () => ({ access_token: 'stub-token' }),
  listAccounts: () => [],
};

// The sync job reaches Google over HTTPS (skills/_bundled/gws-workspace/google-rest.js),
// never a `gws` binary, so a run-level case cannot rely on a missing CLI failing. Every case
// below drives `https.request` through this double instead — deterministic, no real socket.
//
// `reply(parsedUrl)` returns `{ statusCode, payload }`; the payload is JSON-serialized the way
// a Google Workspace endpoint would answer, and a non-2xx status is what googleRestRequest turns
// into a rejected request (`run.js` then reports `{ error }`, never throws).
function withHttpsStub(reply, fn) {
  const original = https.request;
  const requests = [];
  https.request = (url, opts, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = () => true;
    req.destroy = (err) => { if (err) process.nextTick(() => req.emit('error', err)); return req; };
    req.end = () => {
      process.nextTick(() => {
        const parsed = new URL(String(url));
        requests.push({ method: (opts && opts.method) || 'GET', url: parsed.toString(), pathname: parsed.pathname });
        const { statusCode, payload } = reply(parsed);
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.headers = { 'content-type': 'application/json' };
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(payload)));
        res.emit('end');
      });
    };
    return req;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => { https.request = original; })
    .then(() => requests);
}

// An endpoint that answers 200 with no files: the drive metadata sync is a clean no-op.
const replyEmpty = () => ({ statusCode: 200, payload: {} });
// A failing Google endpoint: googleRestRequest rejects, run.js reports `{ error }`.
const replyServerError = () => ({ statusCode: 500, payload: { error: { message: 'boom' } } });

function withStubbedRun(fn) {
  const savedRun = require.cache[runPath];
  const savedConfig = process.env.MEMDA_SKILL_CONFIG;
  const savedFlag = process.env.MEMDA_DRIVE_DOC_TEXT;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (savedRun) require.cache[runPath] = savedRun; else delete require.cache[runPath];
      require.cache[driveDocsPath] = realDriveDocsCache;
      if (realVoiceCache) require.cache[voicePath] = realVoiceCache; else delete require.cache[voicePath];
      if (savedConfig === undefined) delete process.env.MEMDA_SKILL_CONFIG; else process.env.MEMDA_SKILL_CONFIG = savedConfig;
      if (savedFlag === undefined) delete process.env.MEMDA_DRIVE_DOC_TEXT; else process.env.MEMDA_DRIVE_DOC_TEXT = savedFlag;
    });
}

function loadRunModules({ flag, syncOwnedDocs, classifyDocVoice }) {
  process.env.MEMDA_SKILL_CONFIG = JSON.stringify({ services: 'drive' });
  if (flag === undefined) delete process.env.MEMDA_DRIVE_DOC_TEXT;
  else process.env.MEMDA_DRIVE_DOC_TEXT = flag;
  require.cache[setupPath] = { id: setupPath, filename: setupPath, loaded: true, exports: SETUP_STUB };
  require.cache[driveDocsPath] = syncOwnedDocs
    ? { id: driveDocsPath, filename: driveDocsPath, loaded: true, exports: { syncOwnedDocs } }
    : realDriveDocsCache;
  if (classifyDocVoice) {
    require.cache[voicePath] = { id: voicePath, filename: voicePath, loaded: true, exports: { classifyDocVoice } };
  } else if (realVoiceCache) {
    require.cache[voicePath] = realVoiceCache;
  }
  delete require.cache[runPath];
  return require('../skills/_bundled/gws-workspace/run');
}

function driveResultIsMetadataOnly(result) {
  assert.strictEqual(result.inserted, 0);
  assert.strictEqual(result.skipped, 0);
  assert.strictEqual(result.total, 0);
  return true;
}

test('MEMDA_DRIVE_DOC_TEXT=0 leaves the drive metadata sync alone', () => withHttpsStub(replyEmpty, () => withStubbedRun(async () => {
  const seen = [];
  const run = loadRunModules({ flag: '0', syncOwnedDocs: async () => { seen.push('called'); return { docs: 0 }; } });

  const results = await run._internal.syncAccount({}, SETUP_STUB, 'owner@example.com');

  assert.deepStrictEqual(seen, [], 'syncOwnedDocs must not run with the flag off');
  assert.strictEqual(results.driveDocs, undefined);
  assert.ok(driveResultIsMetadataOnly(results.drive), 'the drive metadata sync still ran');
})));

test('the flag is ON by default and then runs syncOwnedDocs', () => withHttpsStub(replyEmpty, () => withStubbedRun(async () => {
  const seen = [];
  const run = loadRunModules({
    flag: undefined,
    syncOwnedDocs: async (deps) => {
      seen.push(deps);
      return { docs: 0, exported: 0, unchanged: 0, removed: 0, skipped: { too_large: 0, over_budget: 0, export_error: 0 }, bytes: 0 };
    },
  });

  const results = await run._internal.syncAccount({}, SETUP_STUB, 'owner@example.com');

  assert.strictEqual(seen.length, 1, 'the default-on flag runs syncOwnedDocs');
  assert.strictEqual(seen[0].accountEmail, 'owner@example.com');
  assert.strictEqual(typeof seen[0].gws, 'function', 'run.js injects a token/profile-bound gws runner');
  assert.ok(driveResultIsMetadataOnly(results.drive), 'the drive metadata sync is unchanged');
  assert.deepStrictEqual(results.driveDocs.skipped, { too_large: 0, over_budget: 0, export_error: 0 });
})));

test('a failing Google endpoint leaves the drive-docs sync reporting, never throwing', () => withHttpsStub(replyServerError, () => withStubbedRun(async () => {
  const run = loadRunModules({ flag: undefined });
  const brain = makeFakeBrain();

  const results = await run._internal.syncAccount(brain, SETUP_STUB, 'owner@example.com');

  assert.ok(results.driveDocs.error, 'a failed listing is reported on the summary');
  assert.strictEqual(results.driveDocs.docs, 0);
  assert.strictEqual(brain.rows.length, 0, 'a failed listing deletes nothing');
})));

test('a sync that wrote or removed a doc runs classifyDocVoice', () => withHttpsStub(replyEmpty, () => withStubbedRun(async () => {
  const calls = [];
  const run = loadRunModules({
    flag: undefined,
    syncOwnedDocs: async () => ({ docs: 2, exported: 1, unchanged: 0, removed: 0, skipped: { too_large: 0, over_budget: 0, export_error: 0 }, bytes: 12 }),
    classifyDocVoice: async (deps) => {
      calls.push(deps);
      return {
        docs: 2, solo_docs: 1, paragraphs: 3, voice: 1,
        excluded: { quote: 0, template: 0, agent: 0, agent_unchecked: 0, not_solo: 2 },
        agent_index: 'unavailable', docs_with_agent_overlap: 0,
      };
    },
  });

  const brain = {};
  const results = await run._internal.syncAccount(brain, SETUP_STUB, 'owner@example.com');

  assert.strictEqual(calls.length, 1, 'exported > 0 runs the classifier');
  assert.strictEqual(calls[0].brainDb, brain, 'the classifier is handed the same brain run.js synced with');
  assert.ok(results.driveDocVoice, 'the verdict rides on the sync result');
  assert.strictEqual(results.driveDocVoice.voice, 1);
})));

test('a sync that wrote nothing does not classify', () => withHttpsStub(replyEmpty, () => withStubbedRun(async () => {
  const calls = [];
  const run = loadRunModules({
    flag: undefined,
    syncOwnedDocs: async () => ({ docs: 2, exported: 0, unchanged: 2, removed: 0, skipped: { too_large: 0, over_budget: 0, export_error: 0 }, bytes: 12 }),
    classifyDocVoice: async () => { calls.push(1); return {}; },
  });

  const results = await run._internal.syncAccount({}, SETUP_STUB, 'owner@example.com');

  assert.strictEqual(calls.length, 0, 'nothing written or removed -> no classify call');
  assert.strictEqual(results.driveDocVoice, undefined);
})));

// ── Which document paragraphs are the owner's voice ───────

describe('classifyDocVoice', () => {
  let dir;
  let dbHandle;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-doc-voice-'));
  });

  after(() => {
    try { if (dbHandle) dbHandle.close(); } catch { /* expected: the fixture handle is already released */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function freshBrain(name) {
    dbHandle = cloneDb(dir, { name });
    return dbHandle;
  }

  function insertChunk({ id, docId, content, authorship, chunkIndex = 0, chunkCount = 1 }) {
    const metadata = {
      doc_id: docId, name: docId, version: '1', modified_time: '2026-11-10T00:00:00.000Z',
      authorship, chunk_index: chunkIndex, chunk_count: chunkCount,
      doc_sha256: 'x', bytes: content.length, account: 'owner@example.com',
    };
    dbHandle.prepare(
      `INSERT INTO memories (id, source, source_id, source_channel, memory_type, content, metadata, timestamp)
       VALUES (?, 'drive', ?, 'owner@example.com', 'drive_doc_chunk', ?, ?, '2026-11-10T00:00:00.000Z')`,
    ).run(id, `drive-doc:${docId}:${chunkIndex}`, content, JSON.stringify(metadata));
  }

  function readRow(id) {
    const row = dbHandle.prepare('SELECT content, metadata FROM memories WHERE id = ?').get(id);
    return { content: row.content, metadata: JSON.parse(row.metadata) };
  }

  const noAgent = () => ({ overlap: () => 0 });

  test('a mostly-quoted paragraph is a quote; an apostrophe-only paragraph is prose', () => {
    freshBrain('q.db');
    const quoted = '"We hold these truths to be self evident for every person"';
    const prose = "Don't stop believing in the plan we wrote for the team yesterday";
    insertChunk({ id: 'q-1', docId: 'doc-q', content: `${quoted}\n\n${prose}`, authorship: 'solo' });

    const summary = driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: noAgent() });

    assert.strictEqual(summary.excluded.quote, 1);
    assert.strictEqual(summary.voice, 1);
    assert.deepStrictEqual(readRow('q-1').metadata.voice_paragraphs, [1]);
    assert.strictEqual(readRow('q-1').metadata.voice_excluded.quote, 1);

    // The quote detector itself: straight + curly double quotes count, an apostrophe does not.
    assert.ok(driveDocVoice.quotedShare(quoted) >= 0.5);
    assert.strictEqual(driveDocVoice.quotedShare(prose), 0);
    assert.ok(driveDocVoice.quotedShare('“A fully curly quoted sentence inside here”') >= 0.5);
    assert.ok(driveDocVoice.quotedShare('He said "hi" and then quietly left the room') < 0.5);
  });

  test('the same boilerplate in 3 docs is a template; in 2 docs it is not', () => {
    freshBrain('t.db');
    const boilerplate = 'This standing paragraph is repeated in every one of the owned documents here';
    const inTwo = 'This shared paragraph appears in exactly two of the owned documents today';
    for (const n of [1, 2, 3]) {
      insertChunk({
        id: `t3-${n}`, docId: `doc-t3-${n}`,
        content: `${boilerplate}\n\nUnique note number ${n} about the garden and the planting plan`,
        authorship: 'solo',
      });
    }
    for (const n of [1, 2]) {
      insertChunk({
        id: `t2-${n}`, docId: `doc-t2-${n}`,
        content: `${inTwo}\n\nAnother unique note number ${n} about the club events and the planting work`,
        authorship: 'solo',
      });
    }

    const summary = driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: noAgent() });

    assert.strictEqual(summary.excluded.template, 3, 'the 3-doc boilerplate is a template in all three');
    assert.strictEqual(summary.docs, 5);
    for (const n of [1, 2, 3]) {
      assert.deepStrictEqual(readRow(`t3-${n}`).metadata.voice_paragraphs, [1], `doc-t3-${n} keeps only its unique note`);
    }
    for (const n of [1, 2]) {
      assert.deepStrictEqual(readRow(`t2-${n}`).metadata.voice_paragraphs, [0, 1], `doc-t2-${n} is not a template (1 other doc)`);
    }
    assert.strictEqual(summary.voice, 3 + 4);
  });

  test('an agent-overlap paragraph is excluded and counted; a missing index fails closed', () => {
    freshBrain('a.db');
    const own = 'I wrote this note myself about the garden planning and the planting plan';
    const drafted = 'The assistant drafted this paragraph about the garden and the planting milestones';
    insertChunk({ id: 'a-1', docId: 'doc-a', content: `${own}\n\n${drafted}`, authorship: 'solo' });

    const index = { overlap: (text) => (String(text).includes('assistant drafted') ? 0.6 : 0) };
    const summary = driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: index });

    assert.strictEqual(summary.agent_index, 'ok');
    assert.strictEqual(summary.excluded.agent, 1);
    assert.strictEqual(summary.voice, 1);
    assert.strictEqual(summary.docs_with_agent_overlap, 1, 'one owned doc has an agent paragraph');
    assert.deepStrictEqual(readRow('a-1').metadata.voice_paragraphs, [0]);

    // No index at all: every solo paragraph is agent_unchecked and NOTHING is voice evidence.
    const unchecked = driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: null });
    assert.strictEqual(unchecked.agent_index, 'unavailable');
    assert.strictEqual(unchecked.voice, 0);
    assert.strictEqual(unchecked.excluded.agent_unchecked, 2);
    assert.strictEqual(unchecked.docs_with_agent_overlap, 0);
    assert.deepStrictEqual(readRow('a-1').metadata.voice_paragraphs, []);
  });

  test('a multi doc contributes no voice paragraphs (not_solo per paragraph)', () => {
    freshBrain('m.db');
    insertChunk({
      id: 'm-1', docId: 'doc-m',
      content: 'First paragraph we wrote together about the plan\n\nSecond paragraph from the same shared document',
      authorship: 'multi',
    });

    const summary = driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: noAgent() });

    assert.strictEqual(summary.docs, 1);
    assert.strictEqual(summary.solo_docs, 0);
    assert.strictEqual(summary.paragraphs, 2);
    assert.strictEqual(summary.excluded.not_solo, 2);
    assert.strictEqual(summary.voice, 0);
    assert.deepStrictEqual(readRow('m-1').metadata.voice_paragraphs, []);
  });

  test('a second run is identical apart from voice_checked_at and never edits content', () => {
    freshBrain('idem.db');
    const content = 'A first paragraph the owner wrote about the garden\n\nA second paragraph the owner wrote about the plot';
    insertChunk({ id: 'idem-1', docId: 'doc-idem', content, authorship: 'solo' });

    driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: noAgent() });
    const first = readRow('idem-1');
    driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: noAgent() });
    const second = readRow('idem-1');

    const strip = (metadata) => { const copy = { ...metadata }; delete copy.voice_checked_at; return copy; };
    assert.strictEqual(second.content, content, 'content is never changed');
    assert.deepStrictEqual(strip(second.metadata), strip(first.metadata));
    assert.strictEqual(typeof second.metadata.voice_checked_at, 'string');
    assert.strictEqual(dbHandle.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 1, 'no row is added or removed');
  });

  test('document pairs come only from voice_paragraphs; no verdict still reports the corpus gap', async () => {
    freshBrain('e.db');
    const voiceSentence = 'The garden plan for next month focuses on planting the new flower beds along every path.';
    const quotedSentence = '"We should water the beds every morning" the gardener wrote in the margin';
    insertChunk({ id: 'e-solo', docId: 'doc-e-solo', content: `${voiceSentence}\n\n${quotedSentence}`, authorship: 'solo' });
    insertChunk({ id: 'e-multi', docId: 'doc-e-multi', content: 'A shared paragraph the whole team edited together over several weeks.', authorship: 'multi' });

    driveDocVoice.classifyDocVoice({ brainDb: dbHandle, agentIndex: noAgent() });
    assert.deepStrictEqual(readRow('e-solo').metadata.voice_paragraphs, [0]);
    assert.deepStrictEqual(readRow('e-multi').metadata.voice_paragraphs, []);

    const complete = async (messages) => {
      const lines = String(messages[0].content).split('\n').filter((line) => /^\d+\. /.test(line));
      return JSON.stringify(lines.map((line) => `Neutral ${line.replace(/^\d+\.\s*/, '')}`));
    };
    const embed = async (texts) => texts.map((_, index) => [index, 1]);

    const result = await writingPairs.buildPairs({ surface: 'document', target: 5, complete, embed, brainDb: dbHandle });
    assert.strictEqual(result.written, 1);
    const pairs = dbHandle.prepare(
      "SELECT content, metadata FROM memories WHERE source = 'memda-writing' AND memory_type = 'writing_pair'",
    ).all();
    assert.strictEqual(pairs.length, 1);
    assert.ok(pairs[0].content.startsWith('The garden plan for next month'), pairs[0].content);
    assert.ok(!pairs[0].content.includes('water the beds'), 'the quoted paragraph is never a candidate');
    assert.ok(!pairs[0].content.includes('shared paragraph'), 'a multi doc is never voice');
    assert.strictEqual(JSON.parse(pairs[0].metadata).source_memory_id, 'e-solo', 'the pair points at the chunk row');

    // A chunk row with no verdict (the classifier never ran) keeps the existing document gap.
    freshBrain('e-none.db');
    insertChunk({ id: 'e-none', docId: 'doc-e-none', content: voiceSentence, authorship: 'solo' });
    const gap = await writingPairs.buildPairs({ surface: 'document', target: 5, complete, embed, brainDb: dbHandle });
    assert.strictEqual(gap.written, 0);
    assert.strictEqual(gap.gap, 'no_document_corpus');
    assert.deepStrictEqual(writingPairs.candidateUnits({ surface: 'document', brainDb: dbHandle }), []);
  });

  test('splitParagraphs is the chunker\'s own split (reversible, reused by the classifier)', () => {
    const { splitParagraphs } = driveDocs;
    const text = `title line\n\npara one words here\n\n${'long '.repeat(700)}\n`;
    const parts = splitParagraphs(text);
    assert.strictEqual(parts.join(''), text, 'the split loses nothing, so a paragraph index is stable');
    assert.deepStrictEqual(splitParagraphs(''), []);
    assert.strictEqual(splitParagraphs('solo line').length, 1);
  });
});
