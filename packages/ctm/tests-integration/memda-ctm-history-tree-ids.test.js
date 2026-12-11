'use strict';

// The durable parentUuid branch tree only engages when the history the client receives
// carries a uuid on every message AND the parent edges resolve to other displayed
// messages. The Memda jsonl threads parentUuid through intervening tool_call/tool_result
// records, so an assistant's raw parentUuid points to a TOOL PART, not the user message.
// readMemdaCtmHistory must therefore (a) stamp uuid + raw parentUuid on each message and
// (b) compute displayParentUuid = the nearest ANCESTOR that is itself a displayed message,
// walking the COMPLETE record chain through the tool parts (server-side resolution, so the
// client tree is exact rather than reconstructed by an order heuristic).

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads: the legacy
// brand is private data read at run time, so without it LEGACY_PART_RECORD_TYPE derives to '' and the
// legacy-record-type test can never match.
require('../tests/helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readMemdaCtmHistory } = require('../lib/memda-ctm-history');

function writeJsonl(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hist-ids-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { dir, file };
}

test('readMemdaCtmHistory stamps uuid + a tool-part-bridged displayParentUuid', () => {
  const { dir, file } = writeJsonl([
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-06-11T00:00:01.000Z', message: { content: [{ type: 'text', text: 'first prompt' }] } },
    { type: 'memda_part', partType: 'tool_call', uuid: 'tc1', parentUuid: 'u1', timestamp: '2026-06-11T00:00:02.000Z', data: { type: 'tool_call', name: 'run_shell', summary: 'Running: ls' } },
    { type: 'memda_part', partType: 'tool_result', uuid: 'tr1', parentUuid: 'tc1', timestamp: '2026-06-11T00:00:03.000Z', data: { type: 'tool_result', name: 'run_shell', summary: 'Completed', result: 'ok' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'tr1', timestamp: '2026-06-11T00:00:04.000Z', message: { content: [{ type: 'text', text: 'first answer' }] } },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-06-11T00:00:05.000Z', message: { content: [{ type: 'text', text: 'second prompt' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-06-11T00:00:06.000Z', message: { content: [{ type: 'text', text: 'second answer' }] } },
  ]);
  try {
    const h = readMemdaCtmHistory(file);
    const find = (t) => h.find((m) => String(m.content || '').includes(t));
    const u1 = find('first prompt');
    const a1 = find('first answer');
    const u2 = find('second prompt');

    assert.ok(u1 && a1 && u2, 'all three messages present');
    assert.equal(u1.uuid, 'u1');
    assert.equal(a1.uuid, 'a1');
    assert.equal(u2.uuid, 'u2');
    // raw parentUuid preserved (dedup keys on it); displayParentUuid bridges the tool parts
    assert.equal(a1.parentUuid, 'tr1', 'raw parent (tool part) is preserved');
    assert.equal(a1.displayParentUuid, 'u1', 'display-parent bridges past tc1/tr1 to the user');
    assert.equal(u2.displayParentUuid, 'a1', 'user display-parent is the prior assistant');
    assert.equal(u1.displayParentUuid || '', '', 'root user has no display-parent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory: EVERY displayed message in a settled session carries a uuid (tree-engage invariant)', () => {
  // branchTreeActive requires messagesAllHaveUuids — a single uuid-less message (a runtime
  // event or an error boundary) would drop the whole session back to the Phase-1 projection.
  // A realistic settled turn weaves user + tool parts + a runtime event + an error boundary
  // + assistant; all the displayed ones must be stamped.
  const { dir, file } = writeJsonl([
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-06-11T00:00:01.000Z', message: { content: [{ type: 'text', text: 'do a thing' }] } },
    { type: 'memda_part', partType: 'tool_call', uuid: 'tc1', parentUuid: 'u1', timestamp: '2026-06-11T00:00:02.000Z', data: { type: 'tool_call', name: 'run_shell', summary: 'Running: ls' } },
    { type: 'memda_part', partType: 'runtime_event', uuid: 're1', parentUuid: 'tc1', timestamp: '2026-06-11T00:00:03.000Z', data: { type: 'permission_denied', data: { tool: 'run_shell', reason: 'blocked' } } },
    { type: 'memda_part', partType: 'tool_result', uuid: 'tr1', parentUuid: 're1', timestamp: '2026-06-11T00:00:04.000Z', data: { type: 'tool_result', name: 'run_shell', summary: 'Completed', result: 'ok' } },
    { type: 'memda_part', partType: 'error', uuid: 'er1', parentUuid: 'tr1', timestamp: '2026-06-11T00:00:05.000Z', data: { message: 'transient failure' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'er1', timestamp: '2026-06-11T00:00:06.000Z', message: { content: [{ type: 'text', text: 'done' }] } },
  ]);
  try {
    const h = readMemdaCtmHistory(file);
    assert.ok(h.length >= 3, 'user + runtime/boundary system msgs + assistant are present');
    for (const m of h) {
      assert.ok(m.uuid, `every displayed message has a uuid (missing on role=${m.role} content=${String(m.content).slice(0, 30)})`);
    }
    // The display chain threads through the DISPLAYED messages, bridging only the hidden
    // tool parts: u1 <- re1 (runtime, past tc1) <- er1 (boundary, past tr1) <- a1.
    const byId = Object.fromEntries(h.filter((m) => m.uuid).map((m) => [m.uuid, m]));
    assert.equal(byId.re1 && byId.re1.displayParentUuid, 'u1', 'runtime event bridges past the tool_call to the user');
    assert.equal(byId.er1 && byId.er1.displayParentUuid, 're1', 'error boundary displays under the prior runtime message');
    assert.equal(byId.a1.displayParentUuid, 'er1', 'assistant displays under the nearest displayed ancestor (the boundary)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory: an edit-resend sibling shares the same displayParentUuid as the original prompt', () => {
  // Original u2 and edited u2b are appended (append-only) under the same prior assistant a1
  // (their raw parentUuid is a1 directly here). They must be siblings: same displayParentUuid.
  const { dir, file } = writeJsonl([
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-06-11T00:00:01.000Z', message: { content: [{ type: 'text', text: 'p-one' }] } },
    { type: 'memda_part', partType: 'tool_call', uuid: 'tc1', parentUuid: 'u1', timestamp: '2026-06-11T00:00:02.000Z', data: { type: 'tool_call', name: 'run_shell', summary: 's' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'tc1', timestamp: '2026-06-11T00:00:03.000Z', message: { content: [{ type: 'text', text: 'a-one' }] } },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-06-11T00:00:04.000Z', message: { content: [{ type: 'text', text: 'p-two-old' }] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-06-11T00:00:05.000Z', message: { content: [{ type: 'text', text: 'a-two-old' }] } },
    { type: 'user', uuid: 'u2b', parentUuid: 'a1', timestamp: '2026-06-11T00:00:06.000Z', message: { content: [{ type: 'text', text: 'p-two-new' }] } },
    { type: 'assistant', uuid: 'a2b', parentUuid: 'u2b', timestamp: '2026-06-11T00:00:07.000Z', message: { content: [{ type: 'text', text: 'a-two-new' }] } },
  ]);
  try {
    const h = readMemdaCtmHistory(file);
    const find = (t) => h.find((m) => String(m.content || '').includes(t));
    assert.equal(find('p-two-old').displayParentUuid, 'a1');
    assert.equal(find('p-two-new').displayParentUuid, 'a1', 'the edited sibling shares the parent → siblings under a1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readMemdaCtmHistory parents a legacy partial text bubble to its owning user turn', () => {
  // Older Memda streams did not stamp parentUuid on narration `memda_part`
  // rows. When an error/cancel boundary flushes that narration as a durable
  // assistant bubble, the parser still knows the exact open-turn prompt UUID.
  // Preserve that relationship instead of emitting an orphan assistant.
  const { dir, file } = writeJsonl([
    { type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-06-11T00:00:01.000Z', content: 'start the work' },
    {
      type: 'memda_part', partType: 'text', uuid: 'partial-a1',
      timestamp: '2026-06-11T00:00:02.000Z',
      data: { text: 'Work completed before the provider disconnected.' },
    },
    {
      type: 'memda_part', partType: 'error', uuid: 'error-1',
      timestamp: '2026-06-11T00:00:03.000Z',
      data: { message: 'provider disconnected' },
    },
  ]);
  try {
    const history = readMemdaCtmHistory(file);
    const partial = history.find((message) => message.uuid === 'partial-a1');
    assert.ok(partial, 'the interrupted narration remains visible');
    assert.equal(partial.role, 'assistant');
    assert.equal(partial.parentUuid, 'u1');
    assert.equal(partial.displayParentUuid, 'u1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── a CARRIED transcript: the part-record type under BOTH spellings ────────────────────────────────
//
// A Memda chat transcript carries its assistant-part records with `type: 'memda_part'`. The migrator
// never rewrites transcript bytes, so a transcript carried from a real Mac home keeps that legacy
// spelling while the export's rename turns every COMPARISON literal in the readers into the destination
// brand — the carried assistant parts then read as absent and a migrated chat session shows user
// messages only. Every reader routes through packages/shared/transcript-record-type.js, so this pins both
// spellings: the LEGACY one a carried transcript still holds, and the build's CURRENT one.

const recordType = require('@memda/shared/transcript-record-type');

// Load lib/memda-ctm-history.js as an EXPORTED build sees it: the helper's CURRENT constant stands in
// for the destination brand. The real export cannot be run from a test, so the helper module the reader
// requires is stubbed for that ONE load — the reader is re-required with the stub in its cache, exactly
// the seam the export's rename creates.
function loadReaderWithCurrentRecordType(current) {
  const Module = require('node:module');
  const readerPath = require.resolve('../lib/memda-ctm-history');
  // The reader requires the helper by its PACKAGE specifier (the cross-package-requires rule), so the
  // seam must patch that exact request string — patching the old relative one intercepts nothing and the
  // reader keeps the tools-default helper (which serves only the legacy spelling).
  const helperRequest = '@memda/shared/transcript-record-type';
  const savedReader = require.cache[readerPath];
  const realLoad = Module._load;
  const stub = {
    ...recordType,
    PART_RECORD_TYPE: current,
    PART_RECORD_TYPES: Object.freeze([...new Set([current, recordType.LEGACY_PART_RECORD_TYPE])]),
    isPartRecordType: (type) => type === current || type === recordType.LEGACY_PART_RECORD_TYPE,
    isPartRecord: (entry) => Boolean(entry) && typeof entry === 'object'
      && (entry.type === current || entry.type === recordType.LEGACY_PART_RECORD_TYPE),
  };
  Module._load = function patched(request, parent, ...rest) {
    if (request === helperRequest) return stub;
    return realLoad.call(this, request, parent, ...rest);
  };
  try {
    delete require.cache[readerPath];
    return require('../lib/memda-ctm-history');
  } finally {
    Module._load = realLoad;
    if (savedReader) require.cache[readerPath] = savedReader; else delete require.cache[readerPath];
  }
}

function carriedTranscriptRows(partTypes) {
  const rows = [
    { type: 'user', uuid: 'u1', content: 'carried prompt', timestamp: '2026-01-02T10:00:00.000Z' },
  ];
  partTypes.forEach((partType, i) => {
    rows.push({
      type: partType, partType: 'text', uuid: `t${i + 1}`, data: { text: `${partType} answer`, messageId: `am${i + 1}` },
      timestamp: `2026-01-02T10:00:0${i + 1}.000Z`,
    });
  });
  rows.push({ type: 'assistant', uuid: 'a1', content: 'carried final', timestamp: '2026-01-02T10:00:09.000Z' });
  return rows;
}

function narrationTextOf(messages) {
  return messages.filter((m) => m.metadata?.source === 'memda-text-part').map((m) => String(m.content)).join('\n');
}

test('carried transcript: part records under the LEGACY record type are served as assistant messages', () => {
  const legacy = recordType.LEGACY_PART_RECORD_TYPE;
  const { dir, file } = writeJsonl(carriedTranscriptRows([legacy]));
  try {
    const messages = readMemdaCtmHistory(file);
    assert.ok(messages.some((m) => m.role === 'user'), 'the user message is served');
    assert.match(narrationTextOf(messages), new RegExp(`${legacy} answer`),
      'the carried assistant part is served, not dropped');
    assert.ok(messages.some((m) => m.role === 'assistant' && String(m.content).includes('carried final')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('carried transcript: BOTH spellings of the record type are served, current (renamed) and legacy alike', () => {
  const renamed = 'renamed_part'; // stands in for the export's renamed current spelling
  const legacy = recordType.LEGACY_PART_RECORD_TYPE;
  const reader = loadReaderWithCurrentRecordType(renamed);
  const { dir, file } = writeJsonl(carriedTranscriptRows([legacy, renamed]));
  try {
    const narration = narrationTextOf(reader.readMemdaCtmHistory(file));
    assert.match(narration, new RegExp(`${legacy} answer`), 'the carried legacy spelling is served');
    assert.match(narration, /renamed_part answer/, 'the renamed current spelling is served too');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
