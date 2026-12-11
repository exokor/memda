'use strict';

// Every transcript reader returns the SAME answer for an archived
// session as for the plain files it was archived from. A Claude transcript is archived through the codec
// into frames with a manifest row (original gone); a Codex rollout is archived as its `.jsonl.zst` sibling.
// Readers covered: the history window (Claude file window + raw Codex window), the conversation import
// (`ingestJsonlFile` -> `_ingestJsonlFileV2`), token usage, the auto-title candidate stat, the Codex metadata
// batch op, the session-file resolver, the JSONL parser, and the positional fd-style reader the windows use.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const Database = require('better-sqlite3');

const codec = require('../lib/transcript-archive-codec');
const transcriptSource = require('../lib/transcript-source');
const { cursorFullGuard, resolveMemberFingerprint } = require('../lib/conversation-import/source-checkpoint');
const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
const { cursorTailGuard } = require('../lib/conversation-import/source-checkpoint');
const { ensureTranscriptTables, ingestJsonlFile } = require('../lib/transcript-store');
const { ensureConversationStoreV2, readConversationItemsV2 } = require('../lib/conversation-store-v2');
const { getTranscriptHistoryWindow } = require('../lib/transcript-history-window');
const { computeSessionTokenUsage } = require('../lib/session-token-usage');
const { runCodexRolloutMetadataBatch, runCodexRolloutMetadataBatchAsync } = require('../lib/codex-rollout-metadata-batch-op');
const { parseSessionFiles } = require('../lib/jsonl-conversation-parser');
const { entryStatForAnalysis } = require('../lib/session-analysis-candidates');
const { resolveSessionFiles } = require('../lib/session-file-resolver');
const sessionHistory = require('../lib/session-history');

const SECRET = crypto.randomBytes(32);
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const CODEX_ID = 'aaaa1111-2222-4333-8444-555566667777';
const CODEX_NAME = `rollout-2026-06-01T10-00-00-${CODEX_ID}.jsonl`;

let tmp;
let plainDir;
let archDir;
let manifestDb;
let prevDataDir;
let prevV2;

function claudeTranscript() {
  const rows = [];
  for (let i = 0; i < 14; i += 1) {
    const at = `2026-06-01T10:${String(i).padStart(2, '0')}:00.000Z`;
    rows.push({ type: 'user', uuid: `u${i}`, parentUuid: i ? `a${i - 1}` : null, sessionId: CLAUDE_ID, cwd: '/work/parity', timestamp: at, message: { role: 'user', content: `Question number ${i} about parity` } });
    rows.push({
      type: 'assistant', uuid: `a${i}`, parentUuid: `u${i}`, sessionId: CLAUDE_ID, cwd: '/work/parity', requestId: `req${i}`, timestamp: at,
      message: {
        id: `msg${i}`, role: 'assistant', model: 'claude-sonnet-4-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: `Answer number ${i} ${'lorem ipsum '.repeat(8)}` }],
        usage: { input_tokens: 100 + i, output_tokens: 50 + i, cache_creation_input_tokens: 10, cache_read_input_tokens: 500 },
      },
    });
  }
  return Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function codexRollout() {
  const rows = [
    { timestamp: '2026-06-01T10:00:00Z', type: 'session_meta', payload: { id: CODEX_ID, cwd: '/work/codex', timestamp: '2026-06-01T10:00:00Z', originator: 'codex-tui', cli_version: '0.9.9', git: { branch: 'main' } } },
    { timestamp: '2026-06-01T10:00:01Z', type: 'turn_context', payload: { model: 'gpt-5', cwd: '/work/codex' } },
  ];
  for (let i = 0; i < 6; i += 1) {
    rows.push({ timestamp: `2026-06-01T10:0${i}:02Z`, type: 'event_msg', payload: { type: 'user_message', message: `codex prompt ${i}` } });
    rows.push({ timestamp: `2026-06-01T10:0${i}:05Z`, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `codex answer ${i}` }] } });
  }
  rows.push({ timestamp: '2026-06-01T10:09:00Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 1200, output_tokens: 300, total_tokens: 1500 }, last_token_usage: { input_tokens: 400, output_tokens: 100, total_tokens: 500 }, model_context_window: 200000 } } });
  return Buffer.from(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

function insertManifest(row) {
  const full = {
    provider: 'claude', member_kind: 'main', unit_id: CLAUDE_ID, ctm_session_id: 'ctm-parity', state: 'archived', size_bytes: 0, sha256: '',
    source_mtime_ms: 1234, source_dev: '', source_ino: '', pin_path: '', archive_path: '', archive_bytes: 0, archive_sha256: '',
    frames_json: '[]', trash_path: '', last_verified_at_ms: 0, state_changed_at_ms: 1, last_error: '', ...row,
  };
  const cols = Object.keys(full);
  manifestDb.prepare(`INSERT INTO source_archive_manifest (${cols.join(',')}) VALUES (${cols.map((c) => `@${c}`).join(',')})`).run(full);
}

// Plain: files sit in plainDir. Archived: the Claude file is gone from archDir but has frames + a manifest row;
// the Codex rollout exists only as its `.jsonl.zst` sibling.
const paths = {};

before(async () => {
  tmp = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'transcript-parity-')));
  prevDataDir = process.env.CTM_DATA_DIR;
  prevV2 = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_DATA_DIR = path.join(tmp, 'data');
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  plainDir = path.join(tmp, 'plain');
  archDir = path.join(tmp, 'arch');
  manifestDb = new Database(':memory:');
  manifestDb.exec(SESSION_DURABILITY_DDL);
  transcriptSource.setDefaultManifestSource({ db: () => manifestDb });

  const claude = claudeTranscript();
  const codex = codexRollout();
  for (const [dir, project] of [[plainDir, 'plain'], [archDir, 'arch']]) {
    const claudeDir = path.join(dir, 'projects', '-work-parity');
    const codexDir = path.join(dir, '.codex', 'sessions', '2026', '06', '01');
    await fs.promises.mkdir(claudeDir, { recursive: true });
    await fs.promises.mkdir(codexDir, { recursive: true });
    paths[project] = { claude: path.join(claudeDir, `${CLAUDE_ID}.jsonl`), codex: path.join(codexDir, CODEX_NAME), codexDir, claudeDir };
  }
  await fs.promises.writeFile(paths.plain.claude, claude);
  await fs.promises.writeFile(paths.plain.codex, codex);
  await fs.promises.writeFile(`${paths.arch.codex}.zst`, zlib.zstdCompressSync(codex));

  const src = path.join(tmp, 'claude.src');
  const arc = path.join(tmp, 'claude.zst');
  await fs.promises.writeFile(src, claude);
  const res = await codec.compressToFrames(src, arc, claude.length, undefined, { frameInputBytes: 2048 });
  assert.ok(res.frames.length > 2, 'the Claude fixture spans several frames');
  insertManifest({
    source_path: paths.arch.claude, state: 'archived', size_bytes: claude.length, sha256: res.sha256, archive_path: arc,
    archive_bytes: res.archiveBytes, archive_sha256: res.archiveSha256, frames_json: JSON.stringify(res.frames),
    source_mtime_ms: Math.round((await fs.promises.stat(paths.plain.claude)).mtimeMs),
  });
});

after(async () => {
  transcriptSource.setDefaultManifestSource({});
  manifestDb.close();
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prevDataDir;
  if (prevV2 === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST; else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prevV2;
  await fs.promises.rm(tmp, { recursive: true, force: true });
});

// Replace the fixture directory with a stable token so plain and archived answers compare equal.
function normalize(value, which) {
  const dir = which === 'plain' ? plainDir : archDir;
  return JSON.parse(JSON.stringify(value).split(dir).join('<dir>').split(`${which}/`).join('<dir>/'));
}

test('the archived fixture really has no plain Claude file and no plain Codex file', () => {
  assert.equal(fs.existsSync(paths.arch.claude), false);
  assert.equal(fs.existsSync(paths.arch.codex), false);
  assert.equal(fs.existsSync(`${paths.arch.codex}.zst`), true);
  assert.equal(transcriptSource.statTranscriptSync(paths.arch.claude).state, 'archived');
  assert.equal(transcriptSource.statTranscriptSync(paths.arch.codex).state, 'archived');
});

test('full cursor witnesses use verified logical bytes for plain and archived Claude sources', () => {
  const plainStat = transcriptSource.statTranscriptSync(paths.plain.claude);
  const archivedStat = transcriptSource.statTranscriptSync(paths.arch.claude);
  const offset = plainStat.size;
  const plainWitness = cursorFullGuard(paths.plain.claude, offset);
  assert.equal(cursorFullGuard(paths.arch.claude, offset), plainWitness);

  const archivedMember = { fingerprint: 'known-member' };
  const resolution = resolveMemberFingerprint({
    filePath: paths.arch.claude,
    stat: archivedStat,
    cursorRow: {
      cursor_guard: plainWitness,
      offset,
      parser_version: 17,
    },
    member: archivedMember,
    parserVersion: 17,
  });
  assert.equal(resolution.fingerprint, 'known-member');
  assert.equal(resolution.enrolled, true);
  assert.equal(resolution.guardDisposition, 'verified');
});

function historyDb(which) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE transcript_files (
      jsonl_path TEXT PRIMARY KEY, agent_session_id TEXT NOT NULL, ctm_session_id TEXT,
      provider TEXT, dev TEXT, ino TEXT, size INTEGER DEFAULT 0, mtime_ms REAL DEFAULT 0,
      offset INTEGER DEFAULT 0, partial_line TEXT DEFAULT '', parser_version INTEGER DEFAULT 3,
      cursor_guard TEXT DEFAULT '', status TEXT DEFAULT 'ok', last_error TEXT DEFAULT ''
    );
    CREATE TABLE transcript_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ctm_session_id TEXT, agent_session_id TEXT NOT NULL,
      provider TEXT, jsonl_path TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL,
      timestamp TEXT, content TEXT NOT NULL, byte_start INTEGER DEFAULT 0, byte_end INTEGER DEFAULT 0,
      event_hash TEXT NOT NULL, metadata_json TEXT DEFAULT '{}'
    );
    CREATE TABLE transcript_byte_backfill_ranges (
      jsonl_path TEXT PRIMARY KEY, ctm_session_id TEXT NOT NULL,
      start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, status TEXT NOT NULL
    );
  `);
  const insert = (filePath, id, ctm, provider) => {
    const stat = transcriptSource.statTranscriptSync(filePath); // the stat view's dev/ino ARE the identity fence
    db.prepare(`INSERT INTO transcript_files (jsonl_path,agent_session_id,ctm_session_id,provider,dev,ino,size,mtime_ms,offset,parser_version,cursor_guard,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(filePath, id, ctm, provider, String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.size, 3,
      cursorTailGuard(filePath, stat.size), 'ok');
  };
  insert(paths[which].claude, CLAUDE_ID, 'ctm-claude', 'claude');
  insert(paths[which].codex, CODEX_ID, 'ctm-codex', 'codex');
  return db;
}

// Only what the user sees: state, totals, rendered rows. Cursors and generations embed path digests and fences.
function visible(page) {
  return JSON.parse(JSON.stringify(page, (key, value) => (/cursor|generation|fence|sourceId|itemId|elapsed|Ms$|ms$/i.test(key) ? undefined : value)));
}

test('history window (Claude file window): same rows for the archived transcript', () => {
  const read = (which, options = {}) => {
    const db = historyDb(which);
    try {
      return getTranscriptHistoryWindow(db, { sessionId: 'ctm-claude', provider: 'claude', cursorSecret: SECRET, cols: 100, maxRows: 40, tzOffsetMinutes: 0, ...options });
    } finally { db.close(); }
  };
  const plain = read('plain');
  const archived = read('arch');
  assert.notEqual(plain.state, 'source-missing');
  assert.equal(archived.state, plain.state, JSON.stringify(archived).slice(0, 300));
  assert.deepEqual(normalize(visible(archived), 'arch'), normalize(visible(plain), 'plain'));
  assert.ok(JSON.stringify(plain).includes('Answer number 13'), 'the newest page shows the last answer');
});

test('history window (raw Codex window): same rows for the archived rollout', () => {
  const read = (which) => {
    const db = historyDb(which);
    try {
      return getTranscriptHistoryWindow(db, { sessionId: 'ctm-codex', provider: 'codex', cursorSecret: SECRET, cols: 100, maxRows: 40, tzOffsetMinutes: 0 });
    } finally { db.close(); }
  };
  const plain = read('plain');
  const archived = read('arch');
  assert.notEqual(plain.state, 'source-missing');
  assert.equal(archived.state, plain.state, JSON.stringify(archived).slice(0, 300));
  assert.deepEqual(normalize(visible(archived), 'arch'), normalize(visible(plain), 'plain'));
});

test('conversation import (_ingestJsonlFileV2): same conversation items from the archived transcript', () => {
  const ingest = (which) => {
    const db = new Database(':memory:');
    try {
      ensureTranscriptTables(db, { skipFtsBackfill: true });
      ensureConversationStoreV2(db);
      const result = ingestJsonlFile(db, { filePath: paths[which].claude, provider: 'claude', agentSessionId: CLAUDE_ID, ctmSessionId: 'ctm-claude' });
      const items = readConversationItemsV2(db, { sessionId: 'ctm-claude' }).map(({ kind, text }) => [kind, text]);
      return { partial: result.partial, items };
    } finally { db.close(); }
  };
  const plain = ingest('plain');
  const archived = ingest('arch');
  assert.ok(plain.items.length >= 14, `plain import produced ${plain.items.length} items`);
  assert.deepEqual(archived, plain);
});

test('token usage: same summary for the archived Claude transcript and Codex rollout', () => {
  for (const [provider, key, model] of [['claude', 'claude', 'claude-sonnet-4-5'], ['codex', 'codex', 'gpt-5']]) {
    const plain = computeSessionTokenUsage({ provider, jsonlPath: paths.plain[key], model });
    const archived = computeSessionTokenUsage({ provider, jsonlPath: paths.arch[key], model });
    assert.ok(plain, `${provider}: plain summary exists`);
    assert.deepEqual(archived, plain, provider);
  }
});

test('JSONL parser: same messages from the archived files', () => {
  const parse = (which) => {
    const r = parseSessionFiles([paths[which].claude, paths[which].codex], {});
    return { messages: r.messages.map((m) => [m.role, m.text]), partialLoad: r.partialLoad };
  };
  const plain = parse('plain');
  const archived = parse('arch');
  assert.ok(plain.messages.length >= 28);
  assert.deepEqual(archived, plain);
});

test('Codex metadata batch op: same metadata for the archived rollout', () => {
  const run = (which) => runCodexRolloutMetadataBatch({ paths: [paths[which].codex] }, null, () => ({ observe() {} }), () => {}).results[0].meta;
  const plain = run('plain');
  const archived = run('arch');
  assert.equal(plain.id, CODEX_ID);
  assert.deepEqual(normalize(archived, 'arch'), normalize(plain, 'plain'));
});

test('async codex metadata reflects a source replacement even with a stale sync memo', async () => {
  const { readCodexRolloutMetadata, readCodexRolloutMetadataAsync, _resetCodexRolloutMetadataMemoForTests } = sessionHistory;
  const dir = path.join(tmp, 'replace');
  await fs.promises.mkdir(dir, { recursive: true });
  const p = path.join(dir, 'rollout-replace.jsonl');
  // > 512 KiB so the sync memo uses its FROZEN key (dev:ino:full), which ignores size and mtime. An
  // in-place rewrite (same inode) therefore leaves that memo key unchanged, pinning the stale row.
  const filler = JSON.stringify({ type: 'event_msg', payload: { type: 'agent_reasoning', text: 'x'.repeat(1024) } });
  const line = (id) => [JSON.stringify({ type: 'session_meta', payload: { id, timestamp: '2026-06-01T10:00:00Z' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: `hello ${id}` } }),
    ...Array.from({ length: 700 }, () => filler)].join('\n') + '\n';
  await fs.promises.writeFile(p, line('id-one'));
  _resetCodexRolloutMetadataMemoForTests();
  assert.equal(readCodexRolloutMetadata(p).id, 'id-one', 'sync reader seeds the frozen memo');
  await fs.promises.writeFile(p, line('id-two')); // same inode, same frozen key
  assert.equal(readCodexRolloutMetadata(p).id, 'id-one', 'the sync memo still serves the stale value (precondition)');
  assert.equal((await readCodexRolloutMetadataAsync(p)).id, 'id-two', 'async metadata reads fresh, not the stale memo');
  // A missing source yields null, matching the sync reader's failure shape.
  assert.equal(await readCodexRolloutMetadataAsync(path.join(dir, 'nope.jsonl')), null);
  _resetCodexRolloutMetadataMemoForTests();
});

test('the async metadata batch (bounded prefix) matches the sync parser for plain and archived rollouts', async () => {
  const runSync = (which) => runCodexRolloutMetadataBatch({ paths: [paths[which].codex] }, null, () => ({ observe() {} }), () => {}).results[0].meta;
  for (const which of ['plain', 'arch']) {
    const syncMeta = runSync(which);
    const asyncRes = await runCodexRolloutMetadataBatchAsync({ paths: [paths[which].codex] }, null, () => ({ observe() {} }), () => {});
    assert.equal(asyncRes.results.length, 1);
    assert.deepEqual(normalize(asyncRes.results[0].meta, which), normalize(syncMeta, which), `${which}: async == sync`);
    assert.equal(asyncRes.results[0].meta.id, CODEX_ID);
  }
});

test('auto-title candidate stat and session-file resolver see the archived files as present', async () => {
  for (const which of ['plain', 'arch']) {
    const stat = entryStatForAnalysis({ filePath: paths[which].claude });
    assert.ok(stat && stat.size > 0, `${which}: candidate stat`);
  }
  assert.equal(entryStatForAnalysis({ filePath: paths.plain.claude }).size, entryStatForAnalysis({ filePath: paths.arch.claude }).size);
  const resolve = async (which) => (await resolveSessionFiles({ sessionId: CLAUDE_ID, projectEntry: '-work-parity', homeDir: path.join(tmp, which), claudeProjectsDir: path.join(tmp, which, 'projects') })).files;
  // The resolver probes <claudeProjectsDir>/<projectEntry>/<id>.jsonl by name through the transcript source.
  assert.deepEqual((await resolve('arch')).map((p) => path.basename(p)), (await resolve('plain')).map((p) => path.basename(p)));
});

test('session-history Codex helpers see the archived rollout: found, parsed, searched', () => {
  assert.equal(sessionHistory.readCodexRolloutMetadata(paths.arch.codex).id, CODEX_ID);
  const plainMessages = [];
  const archivedMessages = [];
  sessionHistory.parseCodexJsonlFileIntoMessages(paths.plain.codex, plainMessages);
  sessionHistory.parseCodexJsonlFileIntoMessages(paths.arch.codex, archivedMessages);
  assert.deepEqual(archivedMessages.map((m) => [m.role, m.text]), plainMessages.map((m) => [m.role, m.text]));
  const tailPlain = [];
  const tailArchived = [];
  sessionHistory.parseCodexJsonlTailFileIntoMessages(paths.plain.codex, tailPlain, { maxBytes: 600 });
  sessionHistory.parseCodexJsonlTailFileIntoMessages(paths.arch.codex, tailArchived, { maxBytes: 600 });
  assert.deepEqual(tailArchived.map((m) => [m.role, m.text]), tailPlain.map((m) => [m.role, m.text]));
});

test('positional fd-style ops: a real descriptor for a plain file, a virtual one for an archive, same bytes', () => {
  const read = (p) => {
    const fd = transcriptSource.fileOps.openSync(p, 'r');
    try {
      const st = transcriptSource.fileOps.fstatSync(fd);
      const buf = Buffer.alloc(64);
      const n = transcriptSource.fileOps.readSync(fd, buf, 0, 64, 100);
      return { fd, size: st.size, isFile: st.isFile(), bytes: buf.subarray(0, n).toString('latin1') };
    } finally { transcriptSource.fileOps.closeSync(fd); }
  };
  const plain = read(paths.plain.claude);
  const archived = read(paths.arch.claude);
  assert.ok(plain.fd >= 0, 'a plain file gets a real descriptor');
  assert.ok(archived.fd < 0, 'an archive gets a virtual descriptor');
  assert.equal(archived.size, plain.size);
  assert.equal(archived.isFile, true);
  assert.equal(archived.bytes, plain.bytes);
  assert.throws(() => transcriptSource.fileOps.closeSync(archived.fd), { code: 'EBADF' });
});

test('locateCodexRollout reports found when only the .zst exists (and rollout_missing when nothing does)', () => {
  const fakeState = (rolloutPath) => () => ({
    prepare: () => ({ get: () => ({ id: CODEX_ID, rollout_path: rolloutPath }) }),
    close() {},
  });
  const found = sessionHistory.locateCodexRollout(CODEX_ID, { homeDir: tmp, openStateDb: fakeState(paths.arch.codex) });
  assert.equal(found.status, 'found');
  assert.equal(found.rolloutPath, paths.arch.codex);
  const missing = sessionHistory.locateCodexRollout(CODEX_ID, { homeDir: tmp, openStateDb: fakeState(path.join(tmp, 'nowhere', CODEX_NAME)) });
  assert.equal(missing.status, 'rollout_missing');
});

test('an inherited prefix is dropped when its owner transcript is archived, kept when the owner is gone', async () => {
  const dir = path.join(tmp, 'inherit', 'projects', '-work-inherit');
  await fs.promises.mkdir(dir, { recursive: true });
  const ownerId = '99999999-2222-4333-8444-555555555555';
  const childId = '88888888-2222-4333-8444-555555555555';
  const line = (sessionId, text, at) => JSON.stringify({ type: 'user', uuid: `${sessionId}-${at}`, sessionId, timestamp: `2026-06-01T10:00:0${at}.000Z`, message: { role: 'user', content: text } });
  const child = path.join(dir, `${childId}.jsonl`);
  await fs.promises.writeFile(child, [line(ownerId, 'inherited prefix', 1), line(childId, 'own message', 2)].join('\n') + '\n');
  const texts = () => parseSessionFiles([child], {}).messages.map((m) => m.text);
  assert.deepEqual(texts(), ['inherited prefix', 'own message'], 'orphan prefixes are the only surviving copy');

  const owner = path.join(dir, `${ownerId}.jsonl`);
  const ownerBytes = Buffer.from(line(ownerId, 'inherited prefix', 1) + '\n');
  const src = path.join(tmp, 'owner.src');
  const arc = path.join(tmp, 'owner.zst');
  await fs.promises.writeFile(src, ownerBytes);
  const res = await codec.compressToFrames(src, arc, ownerBytes.length, undefined, { frameInputBytes: 1 << 20 });
  insertManifest({ source_path: owner, unit_id: ownerId, state: 'archived', size_bytes: ownerBytes.length, sha256: res.sha256, archive_path: arc, frames_json: JSON.stringify(res.frames) });
  assert.deepEqual(texts(), ['own message'], 'the archived owner still owns the prefix, so it is not rendered twice');
});

test('display metadata and optional async lineage read plain and manifest-only live bytes with explicit DB', async () => {
  const { parseSessionDisplayMetadata } = require('../lib/session-display-metadata');
  const lineage = require('../lib/session-lineage');
  const originalDefault = () => manifestDb;
  transcriptSource.setDefaultManifestSource({ db: null });
  const owners = new Database(':memory:');
  owners.exec('CREATE TABLE agent_sessions (agent_session_id TEXT, ctm_session_id TEXT, slug TEXT, created_at TEXT)');
  owners.prepare('INSERT INTO agent_sessions VALUES (?, ?, ?, ?)').run(CLAUDE_ID, 'ctm-parity', '', '2026-01-01');
  try {
    const plainBytes = await transcriptSource.readTranscriptPrefix(paths.plain.claude, 128 * 1024, { db: manifestDb });
    const archivedBytes = await transcriptSource.readTranscriptPrefix(paths.arch.claude, 128 * 1024, { db: manifestDb });
    assert.deepEqual(archivedBytes, plainBytes);
    const plainMetadata = await parseSessionDisplayMetadata(paths.plain.claude, '/work/parity', '-work-parity', { db: manifestDb });
    const archivedMetadata = await parseSessionDisplayMetadata(paths.arch.claude, '/work/parity', '-work-parity', { db: manifestDb });
    assert.deepEqual(normalize(archivedMetadata, 'arch'), normalize(plainMetadata, 'plain'));
    assert.equal(archivedMetadata.firstMessage, 'Question number 0 about parity');
    const sourceOptions = { db: manifestDb };
    const context = { ctmSessionId: 'ctm-parity', cwd: '/work/parity', createdAt: 1 };
    const plain = await lineage.verifyLineageAsync(paths.plain.claude, context, owners, sourceOptions);
    const archived = await lineage.verifyLineageAsync(paths.arch.claude, context, owners, sourceOptions);
    assert.deepEqual(archived, plain);
    assert.equal(archived.ok, true);
    assert.equal(archived.reason, 'prefix_copy');
    assert.deepEqual(await lineage.readFirstSlugAsync(paths.arch.claude, undefined, sourceOptions),
      await lineage.readFirstSlugAsync(paths.plain.claude, undefined, sourceOptions));
    assert.deepEqual(await lineage.readPrefixSessionIdsAsync(paths.arch.claude, undefined, undefined, sourceOptions),
      await lineage.readPrefixSessionIdsAsync(paths.plain.claude, undefined, undefined, sourceOptions));
    assert.equal(fs.existsSync(paths.arch.claude), false);
  } finally {
    owners.close();
    transcriptSource.setDefaultManifestSource({ db: originalDefault });
  }
});

test('optional async lineage forwards bounded logical source options and rethrows cancellation', async (t) => {
  const lineage = require('../lib/session-lineage');
  const filePath = path.join(tmp, 'lineage-options.jsonl');
  const controller = new AbortController();
  const sourceOptions = { db: manifestDb, signal: controller.signal };
  const calls = [];
  const prefix = t.mock.method(transcriptSource, 'readTranscriptPrefix', async (requested, count, options) => {
    assert.equal(requested, filePath);
    assert.equal(options, sourceOptions);
    calls.push(count);
    return Buffer.from(`${JSON.stringify({ type: 'progress', padding: 'x'.repeat(64 * 1024) })}\n`
      + `${JSON.stringify({ sessionId: CLAUDE_ID, slug: 'logical-slug', cwd: '/work/parity' })}\n`);
  });
  assert.equal((await lineage.readFirstSlugAsync(filePath, undefined, sourceOptions)).slug, 'logical-slug');
  assert.deepEqual(await lineage.readPrefixSessionIdsAsync(filePath, undefined, undefined, sourceOptions), [CLAUDE_ID]);
  assert.deepEqual(calls, [2 * 1024 * 1024, 16 * 1024 * 1024]);
  const cancelled = Object.assign(new Error('logical lineage aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
  prefix.mock.mockImplementation(async () => { throw cancelled; });
  await assert.rejects(lineage.readFirstSlugAsync(filePath, undefined, sourceOptions), error => error === cancelled);
  await assert.rejects(lineage.readPrefixSessionIdsAsync(filePath, undefined, undefined, sourceOptions), error => error === cancelled);
});
