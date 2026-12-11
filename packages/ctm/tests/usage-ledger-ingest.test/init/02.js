'use strict';
const S = require('../state');
const testList = require('../parts/01-test-list');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');



// Fix 4 + 7, end to end: a plain /clear row is a boundary the calls after it belong to, a
// non-prompt row containing the command XML is neither stored nor allowed to move attribution,
// and every source uuid of a repeated preferred prompt id is kept as an alias row.
S.test('plain command boundaries and prompt aliases survive the ingest path', () => {
  const dir = testList.makeDir('ul-bounds-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'bbbbbbbb-3333-4444-5555-666666666666';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  const user = (uuid, content, ts, extra = {}) => ({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content }, ...extra });
  testList.writeLines(main, [
    user('u-task', 'the real task', '2026-10-14T09:00:00.000Z'),
    testList.glmAssistant({ id: 'glm_before_clear', ts: '2026-10-14T09:00:01.000Z', output: 3 }),
    user('u-clear', '/clear', '2026-10-14T09:00:02.000Z'),
    // A notification that merely CONTAINS the command text: not a prompt, not a boundary.
    user('u-notify', '<task-notification>\n<command-name>/clear</command-name>\n</task-notification>', '2026-10-14T09:00:03.000Z'),
    // The very next call belongs to the /clear boundary: the notification above did not move it.
    testList.glmAssistant({ id: 'glm_after_clear', ts: '2026-10-14T09:00:04.000Z', output: 4 }),
    // One preferred prompt id, two source uuids.
    user('u-alias-1', 'a redelivered prompt', '2026-10-14T09:00:05.000Z', { promptId: 'p-dup' }),
    user('u-alias-2', 'the same prompt, redelivered', '2026-10-14T09:00:06.000Z', { promptId: 'p-dup' }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  assert.equal(S.createUsageIngestor({ store }).ingestFile(main).done, true);
  const fileId = store.getFile(main).file_id;

  const prompts = testList.dumpTable(store, 'usage_prompts', 'line_offset');
  assert.deepEqual(
    prompts.map((row) => [row.prompt_id, row.kind]),
    [['u-task', 'human'], ['u-clear', 'command'], ['p-dup', 'human']],
    'the plain /clear is a boundary row; the notification is not stored',
  );

  // The call after /clear is charged to the boundary, not to the task before it.
  const byKey = new Map(testList.callRows(store).map((row) => [row.call_key, row]));
  assert.equal(byKey.get(`claude:${sessionId}::glm_before_clear`).prompt_id, 'u-task');
  assert.equal(byKey.get(`claude:${sessionId}::glm_after_clear`).prompt_id, 'u-clear');

  // Both source uuids behind `p-dup` are kept, owned by the file that read them.
  const aliases = store.db
    .prepare("SELECT prompt_id, provider_message_digest, source_file_id FROM usage_prompt_aliases WHERE prompt_id = 'p-dup' ORDER BY provider_message_digest")
    .all();
  assert.equal(aliases.length, 2, 'the second source uuid was not collapsed away');
  const { providerMessageDigestFor } = require('../../../lib/conversation-provider-message-identity');
  assert.deepEqual(
    aliases.map((row) => row.provider_message_digest).sort(),
    [providerMessageDigestFor('u-alias-1'), providerMessageDigestFor('u-alias-2')].sort(),
  );
  for (const row of aliases) assert.equal(row.source_file_id, fileId);

  // A parser-version replay of the same file is a no-op for aliases and keeps them.
  store.db.prepare('UPDATE usage_files SET parser_version = ? WHERE source_path = ?').run(S.PARSER_VERSION - 1, main);
  assert.equal(S.createUsageIngestor({ store }).ingestFile(main).done, true);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM usage_prompt_aliases WHERE prompt_id = 'p-dup'").get().n,
    2,
    'the replay re-records the same aliases rather than duplicating or losing them',
  );
});

S.test('LIVE revisits known files without hints and catalog queues apply backpressure', () => {
  const dir = testList.makeDir('ul-known-');
  const store = testList.open(path.join(dir, 'usage.db'));
  const file = path.join(dir, 'known-session.jsonl');
  testList.writeLines(file, [testList.claudeAssistant({ id: 'known-one', requestId: 'req-one', output: 2 })]);
  const ingestor = S.createUsageIngestor({ store });
  ingestor.ingestFile(file);
  testList.appendLines(file, [testList.claudeAssistant({ id: 'known-two', requestId: 'req-two', output: 3 })]);
  const lane = S.createLiveLane({ store, ingestor, listDir: testList.testListDir });
  assert.equal(lane.tick().filesIngested, 1);
  const sources = Array.from({ length: 2001 }, (_, i) => ({ provider: 'claude', path: path.join(dir, `source-${i}.jsonl`) }));
  assert.equal(lane.requestSources(sources).accepted, false);
  assert.equal(lane.requestSources(sources.slice(0, 200)).accepted, true);
  assert.equal(lane.requestSources(sources.slice(0, 200)).backlog, 200);
});

S.test('known file sweep advances its bounded keyset and wraps without live roots', () => {
  const dir = testList.makeDir('ul-known-cursor-');
  const rows = Array.from({ length: 201 }, (_, i) => ({ file_id: i + 1, provider: 'claude', source_path: path.join(dir, `${i}.jsonl`) }));
  const probes = [];
  const lane = S.createLiveLane({ listDir: () => [], ingestor: {}, store: {
    listKnownFiles(after, limit) { probes.push({ after, limit }); return rows.filter((r) => r.file_id > after).slice(0, limit); },
    getFile() { return null; },
  } });
  assert.equal(lane.tick().knownChecked, 100);
  assert.equal(lane.tick().knownChecked, 100);
  assert.equal(lane.tick().knownChecked, 1);
  assert.equal(lane.tick().knownChecked, 100);
  assert.deepEqual(probes.map((p) => p.after), [0, 100, 200, 0]);
  assert.ok(probes.every((p) => p.limit <= 100));
});

S.test('known unchanged files refresh late sidecars and preserve metadata on torn JSON', () => {
  const dir = testList.makeDir('ul-late-sidecar-');
  const agentsDir = path.join(dir, 'sidecar-session', 'subagents');
  fs.mkdirSync(agentsDir, { recursive: true });
  const source = path.join(agentsDir, 'agent-child.jsonl');
  testList.writeLines(source, [testList.claudeAssistant({ id: 'sidecar-call', requestId: 'sidecar-request', output: 4 })]);
  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  ingestor.ingestFile(source);
  const sidecar = source.replace(/\.jsonl$/, '.meta.json');
  fs.writeFileSync(sidecar, JSON.stringify({ toolUseId: 'parent-one', agentType: 'Explore', description: 'first' }));
  assert.equal(ingestor.refreshMetadata(source).changed, true);
  assert.equal(ingestor.refreshMetadata(source).changed, false);
  fs.writeFileSync(sidecar, JSON.stringify({ toolUseId: 'parent-two', agentType: 'Plan', description: 'corrected' }));
  assert.equal(ingestor.refreshMetadata(source).changed, true);
  fs.writeFileSync(sidecar, '{');
  assert.equal(ingestor.refreshMetadata(source).changed, false);
  const prior = store.db.prepare('SELECT parent_tool_use_id FROM usage_agents WHERE agent_id = ?').get('child');
  fs.writeFileSync(sidecar, 'x'.repeat(65537));
  assert.throws(() => ingestor.refreshMetadata(source), /64 KiB/);
  assert.deepEqual(store.db.prepare('SELECT parent_tool_use_id FROM usage_agents WHERE agent_id = ?').get('child'), prior);
  assert.equal(prior.parent_tool_use_id, 'parent-two');
});

S.test('live discovery reports unexpected directory errors and limits iterator work', () => {
  const dir = testList.makeDir('ul-discovery-cap-');
  const source = path.join(dir, 'root.jsonl');
  testList.writeLines(source, []);
  let visited = 0;
  const listDir = () => [];
  listDir.iterate = function* () { for (let i = 0; i < 1000; i += 1) { visited += 1; yield { name: 'ignored', isFile: false }; } };
  const store = testList.open(path.join(dir, 'usage.db'));
  const lane = S.createLiveLane({ listDir, store, ingestor: S.createUsageIngestor({ store }) });
  lane.setRoots([{ provider: 'claude', path: source }]);
  lane.tick();
  assert.equal(visited, 99, 'root admission consumes one of 100 work units');
  lane.tick();
  assert.equal(visited, 199);
  lane.close();
  const denied = () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); };
  const failing = S.createLiveLane({ listDir: denied, store, ingestor: S.createUsageIngestor({ store }) });
  failing.setRoots([{ provider: 'claude', path: source }]);
  assert.match(failing.tick().errors[0].message, /permission denied/);
});

S.test('LIVE replays stale parser checkpoints even with unchanged size and mtime, and detects same-size replacement', () => {
  const dir = testList.makeDir('ul-live-identity-');
  const source = path.join(dir, 'identity-session.jsonl');
  testList.writeLines(source, [testList.claudeAssistant({ id: 'identity-one', requestId: 'identity-req', output: 2 })]);
  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  ingestor.ingestFile(source);
  const before = store.getFile(source);
  store.db.prepare('UPDATE usage_files SET parser_version = ? WHERE source_path = ?').run(S.PARSER_VERSION - 1, source);
  const lane = S.createLiveLane({ store, ingestor, listDir: () => [] });
  assert.equal(lane.tick().filesIngested, 1);
  assert.equal(store.getFile(source).parser_version, S.PARSER_VERSION);
  assert.equal(store.getFile(source).size_seen, before.size_seen);
  assert.equal(store.getFile(source).mtime_ms, before.mtime_ms);
  const replacement = fs.readFileSync(source, 'utf8').replace('identity-one', 'identity-two');
  fs.writeFileSync(source, replacement);
  const newTime = new Date(before.mtime_ms + 2000);
  fs.utimesSync(source, newTime, newTime);
  assert.equal(lane.tick().filesIngested, 1);
  assert.equal(store.getFile(source).size_seen, before.size_seen);
  assert.notEqual(store.getFile(source).head_sha256, before.head_sha256);
  // The replacement is a NEW response identity (`identity-two`), and the row the old
  // call came from (`identity-one`) is no longer in the file at all -- its id was never observed by
  // the re-read, so the fact is KEPT. The old reading deleted it up front; a vendor rewrite must
  // never be read as "this usage did not happen".
  assert.equal(testList.countCalls(store), 2, 'the replaced row is a second call, not a re-labelled one');
  assert.equal(new Set(testList.callRows(store).map((row) => row.call_key)).size, 2, 'and no key is duplicated');
});

S.test('pressure pauses background parsing and preserves backlog while healthy active roots continue past directory failures', () => {
  const dir = testList.makeDir('ul-live-pressure-');
  const active = path.join(dir, 'active.jsonl');
  const background = path.join(dir, 'background.jsonl');
  testList.writeLines(active, [testList.claudeAssistant({ id: 'active-one', requestId: 'active-req', output: 2 })]);
  testList.writeLines(background, [testList.claudeAssistant({ id: 'background-one', requestId: 'background-req', output: 2 })]);
  const store = testList.open(path.join(dir, 'usage.db'));
  let shedding = true;
  const listDir = () => { throw Object.assign(new Error('denied directory'), { code: 'EACCES' }); };
  const lane = S.createLiveLane({ store, ingestor: S.createUsageIngestor({ store }), listDir, isShedding: () => shedding });
  lane.setRoots([{ provider: 'claude', path: path.join(dir, 'missing.jsonl') }, { provider: 'claude', path: active }]);
  lane.requestSources([{ provider: 'claude', path: background }]);
  const first = lane.tick();
  assert.equal(first.filesIngested, 1);
  assert.equal(first.backlog, 1);
  assert.match(first.errors[0].message, /denied directory/);
  assert.equal(store.getFile(background), null);
  shedding = false;
  assert.equal(lane.tick().filesIngested, 1);
  assert.equal(lane.tick().backlog, 0);
});

S.test('Codex directory discovery excludes stale siblings from the active claim set', () => {
  const dir = testList.makeDir('ul-codex-recent-');
  const root = path.join(dir, 'rollout-root.jsonl');
  const old = path.join(dir, 'rollout-old.jsonl');
  testList.writeLines(root, []); testList.writeLines(old, []);
  const past = new Date(1000);
  fs.utimesSync(old, past, past);
  const store = testList.open(path.join(dir, 'usage.db'));
  const lane = S.createLiveLane({ store, ingestor: S.createUsageIngestor({ store }), listDir: testList.testListDir });
  lane.setRoots([{ provider: 'codex', path: root }]);
  lane.tick();
  assert.equal(lane.currentFiles().has(root), true);
  assert.equal(lane.currentFiles().has(old), false);
});

S.test('scanner byteEnd, parser sourcePath and the schema persist the exact Codex event digest, oversized prompts included', () => {
  const crypto = require('node:crypto');
  const { codexMessageFromEntry } = require('../../../lib/session-history');
  const { normalizeTranscriptMessage, boundParsedMessage } = require('../../../lib/transcript-message-normalization');
  const { messageIdentity } = require('../../../lib/conversation-provider-adapters');
  const { resolveMaxInlineBytes } = require('../../../lib/inline-row-bounds');
  const dir = testList.makeDir('ul-schema4-digest-');
  const source = path.join(dir, 'rollout-digest.jsonl');
  const text = 'z'.repeat(Math.max(resolveMaxInlineBytes() + 100, 300000)) + 'original-tail';
  // The oversize record needs its EXACT source coordinates to have a canonical identity at all,
  // which is exactly what the scanner + parser hand over.
  const prefix = testList.serialize([
    { type: 'session_meta', payload: { id: 'digest-session', session_id: 'digest-session' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_attribution: { root_turn_id: 'digest-turn' } } },
  ]);
  const entry = { type: 'event_msg', timestamp: '2026-10-15T10:00:00Z', payload: { type: 'user_message', message: text } };
  const record = JSON.stringify(entry) + '\r\n';
  fs.writeFileSync(source, prefix + record);
  const store = testList.open(path.join(dir, 'usage.db'));
  S.createUsageIngestor({ store }).ingestFile(source);
  const prompt = store.db.prepare('SELECT * FROM usage_prompts').get();
  const byteStart = Buffer.byteLength(prefix);
  const canonical = boundParsedMessage(normalizeTranscriptMessage(codexMessageFromEntry(entry)), source, { byteStart, byteEnd: byteStart + Buffer.byteLength(record) });
  const digest = crypto.createHash('sha256').update(messageIdentity(canonical, 0).semanticMessageKey).digest('hex');
  assert.equal(prompt.source_event_digest, digest);
  // The stored identity IS the canonical event digest, and the native turn id it
  // was read under is stored beside it.
  assert.equal(prompt.prompt_id, `codex-prompt:${digest}`);
  assert.equal(prompt.native_turn_id, 'digest-turn');
  assert.equal(prompt.content_fingerprint, crypto.createHash('sha256').update(text).digest('hex'));
  assert.equal(prompt.text_truncated, 1);
  // The stored version is what makes an older file re-read through this same bounded path.
  assert.equal(S.PARSER_VERSION, 8, 'the parser version is bumped so stored files are re-read');
  assert.equal(store.getFile(source).parser_version, S.PARSER_VERSION);
});

S.test('requested priority sources bypass full catalog backlog without repeated hints reordering FIFO', () => {
  const dir = testList.makeDir('ul-priority-fair-');
  const catalog = Array.from({ length: 2000 }, (_, index) => ({ provider: 'claude', path: path.join(dir, `catalog-${index}.jsonl`) }));
  const requested = Array.from({ length: 60 }, (_, index) => ({ provider: 'claude', path: path.join(dir, `requested-${index}.jsonl`) }));
  for (const source of [...catalog, ...requested]) fs.writeFileSync(source.path, '\n');
  const visited = [];
  const rows = new Map();
  const lane = S.createLiveLane({ listDir: () => [], store: { listKnownFiles: () => [], getFile: (source) => rows.get(source) || null },
    ingestor: { ingestFile(source) { visited.push(source); rows.set(source, { size_seen: 1, read_offset: 1, mtime_ms: Math.round(fs.statSync(source).mtimeMs), parser_version: S.PARSER_VERSION, status: 'current' }); return { calls: 0, bytes: 1 }; } } });
  for (let i = 0; i < catalog.length; i += 200) assert.equal(lane.requestSources(catalog.slice(i, i + 200)).accepted, true);
  assert.equal(lane.requestSources(requested, { priority: true }).accepted, true);
  assert.equal(lane.requestSources(requested.slice(0, 10), { priority: true }).accepted, true);
  const first = lane.tick();
  assert.equal(visited[0], requested[0].path);
  assert.ok(visited.indexOf(requested[49].path) >= 0);
  assert.equal(visited.includes(requested[50].path), false);
  assert.ok(visited.some((source) => source === catalog[0].path), 'catalog retains fair work in same bounded tick');
  assert.ok(first.filesChecked <= 100);
  lane.requestSources(requested.slice(0, 10), { priority: true });
  lane.tick();
  const afterTail = visited.indexOf(requested[59].path);
  assert.ok(afterTail >= 0, 'unseen priority tail advances before repeated already-served paths');
  assert.ok(afterTail < visited.length);
});

S.test('inactive priority and catalog Claude roots discover native child, grandchild and workflow files, including late arrivals', () => {
  const dir = testList.makeDir('ul-inactive-native-discovery-');
  const store = testList.open(path.join(dir, 'usage.db'));
  const lane = S.createLiveLane({ store, ingestor: S.createUsageIngestor({ store }), listDir: testList.testListDir });
  const main = path.join(dir, 'inactive-session.jsonl');
  testList.writeLines(main, [testList.claudeAssistant({ id: 'main-call', requestId: 'main-request', output: 1 })]);
  const children = path.join(dir, 'inactive-session', 'subagents');
  const workflow = path.join(children, 'workflows', 'workflow-one');
  fs.mkdirSync(workflow, { recursive: true });
  testList.writeLines(path.join(children, 'agent-child.jsonl'), [testList.claudeAssistant({ id: 'child-call', requestId: 'child-request', output: 2 })]);
  testList.writeLines(path.join(children, 'agent-grandchild.jsonl'), [testList.claudeAssistant({ id: 'grandchild-call', requestId: 'grandchild-request', output: 3 })]);
  testList.writeLines(path.join(workflow, 'agent-workflow.jsonl'), [testList.claudeAssistant({ id: 'workflow-call', requestId: 'workflow-request', output: 4 })]);
  assert.equal(lane.requestSources([{ provider: 'claude', path: main }], { priority: true }).accepted, true);
  lane.tick();
  assert.equal(testList.countCalls(store), 4, 'priority root discovers all native sources without liveRoots or backfill');
  const checkpoint = store.getFile(main);
  testList.writeLines(path.join(children, 'agent-late.jsonl'), [testList.claudeAssistant({ id: 'late-call', requestId: 'late-request', output: 5 })]);
  lane.tick(); lane.tick();
  assert.equal(testList.countCalls(store), 5, 'known root re-arms directory discovery after its own transcript stopped changing');
  assert.equal(store.getFile(main).read_offset, checkpoint.read_offset);
  const catalog = path.join(dir, 'catalog-session.jsonl');
  const catalogChildren = path.join(dir, 'catalog-session', 'subagents');
  fs.mkdirSync(catalogChildren, { recursive: true });
  testList.writeLines(catalog, [testList.claudeAssistant({ id: 'catalog-call', requestId: 'catalog-request', output: 1 })]);
  testList.writeLines(path.join(catalogChildren, 'agent-native.jsonl'), [testList.claudeAssistant({ id: 'catalog-native-call', requestId: 'catalog-native-request', output: 1 })]);
  assert.equal(lane.requestSources([{ provider: 'claude', path: catalog }]).accepted, true);
  lane.tick(); lane.tick();
  assert.equal(testList.countCalls(store), 7, 'catalog roots also discover native files');
  lane.close();
});

S.test('discovery root queue deduplicates directories, bounds root work, reports full admission and closes retained iterators', () => {
  const dir = testList.makeDir('ul-discovery-root-cap-');
  let readEntries = 0;
  let closed = 0;
  const listDir = () => [];
  listDir.iterate = function* () {
    try { while (true) { readEntries += 1; yield { name: 'ignored', isFile: false, isDirectory: false }; } }
    finally { closed += 1; }
  };
  const lane = S.createLiveLane({ listDir, store: { listKnownFiles: () => [], getFile: () => null }, ingestor: {} });
  const same = path.join(dir, 'same.jsonl');
  lane.requestSources([{ provider: 'claude', path: same }, { provider: 'claude', path: `${same}.bak` }]);
  assert.equal(lane.tick().discoveryBacklog, 1, 'main and bak share exactly one discovery directory');
  let refused = false;
  for (let offset = 0; offset < 2200; offset += 50) {
    const batch = Array.from({ length: 50 }, (_, i) => ({ provider: 'claude', path: path.join(dir, `root-${offset + i}.jsonl`) }));
    const admitted = lane.requestSources(batch);
    const before = readEntries;
    lane.tick();
    assert.ok(readEntries - before <= 100, 'each root or entry consumes one bounded work unit');
    if (!admitted.accepted) { refused = true; assert.ok(admitted.discoveryBacklog <= 2000); break; }
  }
  assert.equal(refused, true, 'full discovery queue cannot acknowledge a root whose children would be forgotten');
  lane.close();
  assert.ok(closed > 0, 'shutdown returns every retained native directory iterator');
});

S.test('fractional transcript mtime checkpoints match catalog rounding and unchanged sweeps stay current', () => {
  const dir = testList.makeDir('ul-mtime-round-');
  const source = path.join(dir, 'fractional-session.jsonl');
  testList.writeLines(source, [testList.claudeAssistant({ id: 'fractional-call', requestId: 'fractional-request', output: 1 })]);
  const fractionalSeconds = 1700000000.00075;
  fs.utimesSync(source, fractionalSeconds, fractionalSeconds);
  const actual = fs.statSync(source);
  assert.equal(Math.round(actual.mtimeMs), Math.floor(actual.mtimeMs) + 1, 'the fixture preserves a fractional millisecond that rounds up');
  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  ingestor.ingestFile(source);
  const catalogModifiedAt = new Date(Math.round(actual.mtimeMs)).toISOString();
  assert.equal(store.getFile(source).mtime_ms, Date.parse(catalogModifiedAt), 'checkpoint matches the catalog timestamp authority');
  const lane = S.createLiveLane({ store, ingestor, listDir: testList.testListDir });
  lane.setRoots([{ provider: 'claude', path: source }]);
  assert.equal(lane.tick().filesIngested, 0, 'unchanged fractional mtime does not trigger another ingest');
  fs.utimesSync(source, fractionalSeconds + 1, fractionalSeconds + 1);
  assert.equal(lane.tick().filesIngested, 1, 'a genuine mtime change remains detectable');
  assert.equal(store.getFile(source).mtime_ms, Math.round(fs.statSync(source).mtimeMs));
  lane.close();
});

// An old redaction carries NO event evidence at all. The only thing linking
// it to the re-read human is the exact NATIVE turn the old row was named by, so the fence redacts
// conservatively -- through the ordinary bounded replay, with no repair SQL and no invented proof.
S.test('a legacy NULL-preview native-ID row fences its event-ID replay', () => {
  const dir = testList.makeDir('ul-native-fence-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, 'rollout-2026-10-16T01-00-00-fence.jsonl');
  // A production ROOT rollout: its own thread id IS its session id, so the old native prompt id and
  // the new prompt's native_turn_id are the same value across the identity change.
  const sessionId = 'sess-fence';
  const nativeTurn = 'turn-fence';
  testList.writeLines(rollout, [
    testList.codexSessionMeta({ id: sessionId, session_id: sessionId }),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: nativeTurn } },
    testList.codexResponseItemRecord('a prompt the user later redacted', { turnId: nativeTurn, ts: '2026-10-16T01:00:01.000Z', id: 'msg_fence_1' }),
    testList.codexTurnRecord({ threadId: sessionId, sessionId, responseId: 'resp-fence-1', turnId: nativeTurn, input: 9, output: 1 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  S.createUsageIngestor({ store }).ingestFile(rollout);
  const [fact] = testList.promptRows(store);
  assert.match(fact.prompt_id, /^codex-prompt:[0-9a-f]{64}$/);

  // Emulate the PRE-v4/v5 SHAPE in place: the row was named by the NATIVE turn id and carried no
  // preview, no text and no event evidence anywhere (the current columns are simply NULL).
  store.db.prepare(`UPDATE usage_prompts SET prompt_id = ?, preview = NULL, text = NULL,
      source_event_digest = NULL, content_fingerprint = NULL, native_turn_id = NULL
    WHERE session_id = ? AND prompt_id = ?`).run(nativeTurn, fact.session_id, fact.prompt_id);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompt_purges').get().n, 0, 'no tombstone yet');

  // The ordinary bounded re-read: a checkpoint stamped with another parser version is discarded, the
  // source-scoped reset turns the legacy NULL-preview row into a durable tombstone, and the parser
  // re-creates the human under its NEW event id.
  store.db.prepare('UPDATE usage_files SET parser_version = ? WHERE source_path = ?').run(S.PARSER_VERSION - 1, rollout);
  assert.equal(S.createUsageIngestor({ store }).ingestFile(rollout).done, true);

  const replayed = store.db.prepare('SELECT * FROM usage_prompts').all();
  assert.equal(replayed.length, 1, 'the legacy identity is replaced, not duplicated');
  assert.match(replayed[0].prompt_id, /^codex-prompt:[0-9a-f]{64}$/);
  assert.equal(replayed[0].native_turn_id, nativeTurn, 'the exact native correlation is preserved');
  assert.equal(replayed[0].preview, null, 'the unresolved old redaction fences the new event id');
  assert.equal(replayed[0].text, null, 'the stored row holds no text for any detail read to reveal');
  assert.equal(testList.countCalls(store), 1, 'counts and attribution are untouched by a redaction');

  // The fence did not fabricate event proof: the tombstone still has none, so it stays conservative
  // (and the next replay is idempotent for the same reason).
  const tombstone = store.db.prepare('SELECT * FROM usage_prompt_purges WHERE prompt_id = ?').get(nativeTurn);
  assert.ok(tombstone, 'the legacy redaction survived the reset');
  assert.equal(tombstone.source_event_digest, null, 'no event digest was invented');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompt_purge_events').get().n, 0, 'no child proof was invented');
  const revision = store.revision();
  S.createUsageIngestor({ store }).ingestFile(rollout);
  assert.equal(store.revision(), revision, 'a resume of the redacted source writes nothing');
});

// ---------------------------------------------------------------------------------------------
// Codex prompt facts and exact ownership through the real ingest path.
S.test('a response_item-only rollout admits every human and attributes its own call', () => {
  const dir = testList.makeDir('ul-response-item-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, 'rollout-2026-10-16T00-00-00-ri.jsonl');
  const sessionId = 'sess-ri';
  const threadId = 'thread-ri';
  testList.writeLines(rollout, [
    testList.codexSessionMeta({ id: threadId, session_id: sessionId }),
    { type: 'turn_context', payload: { model: 'gpt-5.6-terra' } },
    // NO turn_attribution: a current rollout writes the plain payload.turn_id.
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-ri' } },
    testList.codexResponseItemRecord('first human of the turn', { turnId: 'turn-ri', ts: '2026-10-16T00:00:01.000Z', id: 'msg_ri_1' }),
    testList.codexResponseItemRecord('second human of the same native turn', { turnId: 'turn-ri', ts: '2026-10-16T00:00:02.000Z', id: 'msg_ri_2' }),
    // Injected context is classified non-human and never becomes a prompt.
    testList.codexResponseItemRecord('<environment_context>\n  <cwd>/synthetic</cwd>\n</environment_context>', { turnId: 'turn-ri', ts: '2026-10-16T00:00:03.000Z', id: 'msg_ri_3' }),
    testList.codexTurnRecord({ threadId, sessionId, responseId: 'resp-ri-1', turnId: 'turn-ri', input: 30, output: 3 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  assert.equal(ingestor.ingestFile(rollout).done, true);

  const rows = testList.promptRows(store);
  assert.equal(rows.length, 2, 'two distinct humans on ONE native turn stay two prompts');
  for (const row of rows) {
    assert.match(row.prompt_id, /^codex-prompt:[0-9a-f]{64}$/);
    assert.equal(row.native_turn_id, 'turn-ri', 'the native turn id is stored beside the event identity');
    // The fact is scoped to the turn's owning THREAD, not the file's declared
    // (billing) session -- a root session has the same value for both, so canonical matching is
    // unaffected, while a child's own brief can no longer be billed to the parent.
    assert.equal(row.session_id, threadId);
  }
  assert.notEqual(rows[0].prompt_id, rows[1].prompt_id);

  // The turn's own call is attributed to the MOST RECENT admitted human of that turn, through
  // the source prompt id -- not to the native turn id.
  const call = store.db.prepare('SELECT prompt_id, input, output FROM usage_calls').get();
  assert.equal(call.prompt_id, rows[1].prompt_id);
  const roll = testList.rollupRows(store).filter((row) => row.session_id === sessionId);
  assert.equal(roll.length, 1);
  assert.equal(roll[0].prompt_id, rows[1].prompt_id);

  // Idempotence: a resume of the unchanged file writes nothing and loses nothing.
  const before = testList.promptRows(store);
  assert.equal(ingestor.ingestFile(rollout).done, true);
  assert.deepEqual(testList.promptRows(store), before);
  assert.equal(testList.countCalls(store), 1);
});

S.test('a parser-version replay re-reads an old native-id prompt reading and converges', () => {
  const dir = testList.makeDir('ul-replay-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, 'rollout-2026-10-16T00-10-00-replay.jsonl');
  // A production ROOT rollout declares its own thread id as the session id, so the prompt fact's
  // owning thread and the billing session are the same value.
  const sessionId = 'sess-replay';
  const threadId = sessionId;
  const human = testList.codexResponseItemRecord('the human prompt', { turnId: 'turn-replay', ts: '2026-10-16T00:10:01.000Z', id: 'msg_replay_1' });
  testList.writeLines(rollout, [
    testList.codexSessionMeta({ id: threadId, session_id: sessionId }),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-replay' } },
    human,
    testList.codexTurnRecord({ threadId, sessionId, responseId: 'resp-replay-1', turnId: 'turn-replay', input: 7, output: 1 }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  S.createUsageIngestor({ store }).ingestFile(rollout);
  const now = testList.promptRows(store);
  assert.equal(now.length, 1);

  // Simulate the older reading of this file: the prompt row was stored under the native
  // turn id, and a purge the user asked for was recorded against it (with its event evidence).
  store.db.prepare('UPDATE usage_prompts SET prompt_id = ? WHERE prompt_id = ?').run('turn-replay', now[0].prompt_id);
  assert.equal(store.purgePromptText(sessionId, 'turn-replay'), 1);
  assert.equal(store.db.prepare('SELECT text FROM usage_prompts WHERE prompt_id = ?').get('turn-replay').text, null);

  // A checkpoint stamped with another parser version is discarded -> the source is re-read
  // from 0 with the source-scoped reset, so the new identity is created by the same bounded
  // ingestion path (no repair SQL).
  store.db.prepare('UPDATE usage_files SET parser_version = ? WHERE source_path = ?').run(S.PARSER_VERSION - 1, rollout);
  assert.equal(S.createUsageIngestor({ store }).ingestFile(rollout).done, true);

  const replayed = store.db.prepare('SELECT * FROM usage_prompts').all();
  assert.equal(replayed.length, 1, 'the old identity is replaced, not duplicated');
  assert.match(replayed[0].prompt_id, /^codex-prompt:[0-9a-f]{64}$/);
  // The redaction follows the EVENT, not the shape of the id: a redacted human event cannot
  // reappear under its new identity.
  assert.equal(replayed[0].preview, null);
  assert.equal(replayed[0].text, null, 'a replay must not resurrect purged text');
  assert.equal(store.isPromptPurged(sessionId, replayed[0].prompt_id), false,
    'the tombstone stays keyed by the identity the user purged; the row is redacted by EVENT evidence');
  assert.equal(testList.countCalls(store), 1, 'the call facts are unchanged by the replay');
});

// (delegated-worker prompt attribution): a delegation edge travels the ONE
// ingest path -- parser.line -> drain -> store.upsertBatch -- so the fact the read side
// needs exists after a normal pass, with no second pass and no repair SQL.
S.test('a Codex delegate call is persisted as a delegation edge by the ingest lane', () => {
  const dir = testList.makeDir('ul-delegation-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, 'rollout-2026-10-20T17-16-41-lead.jsonl');
  const rootId = 'sess-lead';
  const workerId = '5e55d66f-5e55-4308-8c26-78f29def8031';
  testList.writeLines(rollout, [
    testList.codexSessionMeta({ id: rootId, session_id: rootId }),
    { type: 'turn_context', payload: { model: 'gpt-6.1-sol' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-lead' } },
    testList.codexResponseItemRecord('launch a worker for this brief', { turnId: 'turn-lead', ts: '2026-10-20T17:16:40.000Z', id: 'msg-lead' }),
    testList.codexTurnRecord({ threadId: rootId, sessionId: rootId, responseId: 'resp-lead-1', turnId: 'turn-lead' }),
    {
      type: 'event_msg',
      timestamp: '2026-10-20T17:16:41.931Z',
      payload: {
        type: 'item_completed',
        thread_id: rootId,
        turn_id: 'turn-lead',
        item: {
          type: 'McpToolCall',
          id: 'exec-49c7b9d0',
          server: 'memda',
          tool: 'memda_delegate_implementation',
          arguments: { brief_path: '/synthetic/brief.md' },
          status: 'completed',
          result: { content: [{ type: 'text', text: JSON.stringify({ ctm_session_id: workerId, generation: 1, accepted: true }) }] },
        },
      },
    },
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const result = S.createUsageIngestor({ store }).ingestFile(rollout);
  assert.equal(result.done, true);

  const rows = store.db.prepare('SELECT * FROM usage_delegations').all();
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.session_id, rootId);
  assert.equal(row.call_id, 'exec-49c7b9d0');
  assert.equal(row.worker_ctm_session_id, workerId);
  assert.equal(row.generation, 1);
  assert.equal(row.tool, 'delegate');
  assert.equal(row.ts, Date.parse('2026-10-20T17:16:41.931Z'));
  assert.equal(row.source_file_id, store.getFile(rollout).file_id, 'the edge is owned by the file that wrote it');
  assert.ok(Number.isInteger(row.line_offset) && row.line_offset > 0);
  // The edge carries the prompt the turn's own call carries, so the two can be joined.
  assert.equal(row.prompt_id, store.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id);
  assert.equal(typeof row.prompt_id, 'string');

  // A second pass over an unchanged file resumes and neither duplicates nor deletes the edge.
  const again = S.createUsageIngestor({ store }).ingestFile(rollout);
  assert.equal(again.done, true);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegations').get().n, 1);
});

// Through the REAL lane: a Claude delegation is settled in a LATER slice, so the
// pending call has to survive the checkpoint (state_json), not just an in-memory parser state.
S.test('a Claude delegation edge survives a real slice boundary and the checkpoint round-trip', () => {
  const dir = testList.makeDir('ul-delegation-claude-');
  const source = path.join(dir, 'lead-session.jsonl');
  const workerId = '5e55d66f-5e55-4308-8c26-78f29def8031';
  // The call lands in pass 1 and its result only exists in pass 2, which is how the live lane
  // sees a lead transcript: the file grows between passes. The assistant line is padded past the
  // 4096-byte head fingerprint so appending cannot change `head_sha256` -- otherwise the pass
  // would be a from-0 re-read and the checkpoint round-trip would not be exercised at all.
  testList.writeLines(source, [
    testList.claudeUser('u-brief', 'delegate this brief', '2026-10-20T12:00:00.000Z'),
    testList.claudeAssistant({
      id: 'msg_tool', requestId: 'req-tool', ts: '2026-10-20T12:00:01.000Z', stopReason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'toolu_1', name: 'mcp__memda__memda_delegate_implementation', input: {} },
        { type: 'text', text: 'pad '.repeat(1200) },
      ],
    }),
  ]);
  assert.ok(fs.statSync(source).size > 4096, 'the head fingerprint is fixed before the result arrives');

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  const first = ingestor.ingestFile(source);
  assert.equal(first.done, true, 'the first pass consumed everything that was on disk');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegations').get().n, 0);
  // The pending call really is IN the checkpoint: this is what makes the next pass able to
  // settle it, rather than losing the call to a process restart between the two lines.
  const checkpoint = JSON.parse(store.getFile(source).state_json);
  assert.deepEqual(Object.keys(checkpoint.pending_delegations), ['toolu_1']);

  testList.appendLines(source, [
    { type: 'user', uuid: 'u-result', timestamp: '2026-10-20T12:00:05.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1',
        content: JSON.stringify({ ctm_session_id: workerId, generation: 1, accepted: true }) }] } },
  ]);
  const second = ingestor.ingestFile(source);
  assert.equal(second.done, true);
  const rows = store.db.prepare('SELECT * FROM usage_delegations').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].session_id, 'lead-session');
  assert.equal(rows[0].call_id, 'toolu_1');
  assert.equal(rows[0].worker_ctm_session_id, workerId);
  assert.equal(rows[0].tool, 'delegate');
  // The prompt the CALL ran under -- the human brief the assistant line followed.
  assert.equal(rows[0].prompt_id, store.db.prepare('SELECT prompt_id FROM usage_prompts').get().prompt_id);
  assert.equal(typeof rows[0].prompt_id, 'string');
});

// (usage-attribution follow-ups) through the REAL lane: the auto-compaction summary row
// reuses the promptId of the prompt it continues and arrives in a LATER slice.
S.test('a later auto-compaction summary that reuses a promptId never relabels the stored row', () => {
  const dir = testList.makeDir('ul-r1-summary-');
  const projects = path.join(dir, 'projects');
  const sessionId = '4c1c9b0e-1111-4111-8111-111111111111';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);
  const promptId = '4c1c9b0e-2222-4222-8222-222222222222';

  // The prompt the user typed owns the id the summary will reuse. The assistant line pads the file
  // past the 4096-byte head fingerprint so the append below is an INCREMENTAL read -- two DRAINS
  // are what the bug needs, because claude-parse.js dedups prompt ids only WITHIN one drain.
  testList.writeLines(main, [
    { ...testList.claudeUser('u-brief', 'write the brief', '2026-10-20T12:00:00.000Z'), promptId, sessionId },
    testList.claudeAssistant({
      id: 'msg_1', requestId: 'req_1', ts: '2026-10-20T12:00:01.000Z',
      content: [{ type: 'text', text: 'pad '.repeat(1200) }],
    }),
  ]);
  assert.ok(fs.statSync(main).size > 4096, 'the head fingerprint is fixed before the summary arrives');

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  assert.equal(ingestor.ingestFile(main).done, true);
  const head = store.getFile(main).head_sha256;
  assert.equal(
    store.db.prepare('SELECT kind FROM usage_prompts WHERE prompt_id = ?').get(promptId).kind,
    'human',
    'the human row is stored first',
  );

  // The MEASURED summary shape: isCompactSummary + isVisibleInTranscriptOnly, and the CONTINUED
  // prompt's own id (its own uuid is a different one).
  testList.appendLines(main, [
    { type: 'user', uuid: 'u-summary', promptId, sessionId, isCompactSummary: true, isVisibleInTranscriptOnly: true,
      timestamp: '2026-10-20T12:00:02.000Z',
      message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } },
  ]);
  assert.equal(ingestor.ingestFile(main).done, true);
  assert.equal(store.getFile(main).head_sha256, head, 'the pass was incremental, not a from-0 re-read');

  const row = store.db.prepare('SELECT prompt_id, kind, preview, text FROM usage_prompts WHERE prompt_id = ?').get(promptId);
  assert.equal(row.kind, 'human', 'the originating row decides the kind');
  assert.equal(row.preview, 'write the brief', 'the summary did not overwrite the prompt it continues');
  assert.equal(row.text, 'write the brief');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompts').get().n, 1, 'still ONE row for the id');
});

// Through the REAL lane: an ACCEPTED delegate result with no `generation` key.
S.test('a generation-less delegate result in a later slice still yields its edge at generation 1', () => {
  const dir = testList.makeDir('ul-r2-legacy-delegate-');
  const source = path.join(dir, 'lead-legacy.jsonl');
  const workerId = '5e5571b8-5e55-4b53-8bc2-0d3940ba7d18';
  testList.writeLines(source, [
    testList.claudeUser('u-brief', 'delegate the legacy brief', '2026-10-10T12:00:00.000Z'),
    testList.claudeAssistant({
      id: 'msg_tool', requestId: 'req-tool', ts: '2026-10-10T12:00:01.000Z', stopReason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'toolu_legacy', name: 'mcp__memda__memda_delegate_implementation', input: {} },
        { type: 'text', text: 'pad '.repeat(1200) },
      ],
    }),
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  ingestor.ingestFile(source);
  testList.appendLines(source, [
    { type: 'user', uuid: 'u-result', timestamp: '2026-10-10T12:00:05.000Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_legacy',
        // The pre-10-13 shape: the session id and the acceptance flag, NO generation key.
        content: JSON.stringify({ ctm_session_id: workerId, accepted: true, route: 'default' }) }] } },
  ]);
  assert.equal(ingestor.ingestFile(source).done, true);

  const rows = store.db.prepare('SELECT * FROM usage_delegations').all();
  assert.equal(rows.length, 1, 'the legacy result is a real edge, not a dropped one');
  assert.equal(rows[0].worker_ctm_session_id, workerId);
  assert.equal(rows[0].generation, 1, 'a delegate always creates generation 1');
  assert.equal(rows[0].tool, 'delegate');
});

// ---------------------------------------------------------------------------
// Through the REAL lane: the LAUNCH ATTEMPT of a call whose result the transport deadline
// ate. One case is a Codex `memda_delegate_implementation` (`exec-1993e909-...`) whose item_completed
// line carries `status: 'failed'`; another is a Claude `memda_resume_worker` held past the deadline.
// ---------------------------------------------------------------------------
S.test('a Codex deadline call persists its ATTEMPT and no edge, and a re-read replaces the stale attempt', () => {
  const dir = testList.makeDir('ul-attempt-');
  const codexDir = path.join(dir, 'codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const rollout = path.join(codexDir, 'rollout-2026-10-20T17-16-41-lead.jsonl');
  const rootId = 'sess-lead-attempt';
  const completedAt = Date.parse('2026-10-20T17:16:41.931Z');
  testList.writeLines(rollout, [
    testList.codexSessionMeta({ id: rootId, session_id: rootId }),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-lead' } },
    testList.codexResponseItemRecord('launch a worker for this brief', { turnId: 'turn-lead', ts: '2026-10-20T17:16:40.000Z', id: 'msg-lead' }),
    testList.codexTurnRecord({ threadId: rootId, sessionId: rootId, responseId: 'resp-lead-1', turnId: 'turn-lead' }),
    {
      type: 'event_msg',
      timestamp: '2026-10-20T17:16:41.931Z',
      payload: {
        type: 'item_completed',
        thread_id: rootId,
        turn_id: 'turn-lead',
        item: {
          type: 'McpToolCall',
          id: 'exec-1993e909',
          server: 'memda',
          tool: 'memda_delegate_implementation',
          arguments: { brief_path: '/synthetic/brief.md' },
          status: 'failed',
          duration: { secs: 30, nanos: 0 },
          result: { content: [{ type: 'text', text: 'Memda MCP tool memda_delegate_implementation exceeded its transport deadline: 30000ms' }] },
        },
      },
    },
  ]);

  const store = testList.open(path.join(dir, 'usage.db'));
  assert.equal(S.createUsageIngestor({ store }).ingestFile(rollout).done, true);

  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegations').get().n, 0,
    'a deadline result proves no accepted delegation');
  const attempts = store.db.prepare('SELECT * FROM usage_delegation_attempts').all();
  assert.equal(attempts.length, 1, 'the launch is on record all the same');
  const [attempt] = attempts;
  assert.equal(attempt.session_id, rootId);
  assert.equal(attempt.call_id, 'exec-1993e909');
  assert.equal(attempt.tool, 'delegate');
  assert.equal(attempt.arg_key, '/synthetic/brief.md');
  // The CALL START: the completion instant minus the item's own duration.
  assert.equal(attempt.ts, completedAt - 30000);
  assert.equal(attempt.source_file_id, store.getFile(rollout).file_id, 'the attempt is owned by the file that wrote it');
  assert.ok(Number.isInteger(attempt.line_offset) && attempt.line_offset > 0);
  // The attempt carries the prompt the turn's own call carries, so the two can be joined.
  assert.equal(attempt.prompt_id, store.db.prepare('SELECT prompt_id FROM usage_calls').get().prompt_id);
  assert.equal(typeof attempt.prompt_id, 'string');

  // A second pass over an unchanged file resumes and neither duplicates the attempt...
  assert.equal(S.createUsageIngestor({ store }).ingestFile(rollout).done, true);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegation_attempts').get().n, 1);

  // ...while a re-read FROM 0 (here forced by an older parser_version, the same discard rule a head
  // change uses) deletes the facts this file wrote before writing the new ones: the stale attempt is
  // GONE rather than sitting beside the fresh one.
  store.db.prepare('UPDATE usage_files SET parser_version = 6 WHERE source_path = ?').run(rollout);
  store.db.prepare(`INSERT INTO usage_delegation_attempts
    (session_id,call_id,prompt_id,tool,arg_key,ts,source_file_id,line_offset) VALUES (?,?,?,?,?,?,?,?)`)
    .run(rootId, 'exec-stale', null, 'delegate', '/synthetic/brief.md', 1, store.getFile(rollout).file_id, 999);
  assert.equal(S.createUsageIngestor({ store }).ingestFile(rollout).done, true);
  const after = store.db.prepare('SELECT call_id FROM usage_delegation_attempts').all().map((r) => r.call_id);
  assert.deepEqual(after, ['exec-1993e909'], 'the stale attempt is replaced by the re-read\'s own');
});

S.test('a vendor rewrite that drops the pre-compaction prefix deletes none of the facts it wrote', () => {
  const dir = testList.makeDir('ul-vendor-rewrite-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'dddddddd-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);
  const workerId = '5e55d66f-5e55-4308-8c26-78f29def8031';

  // A: the pre-compaction segment -- a human prompt, two ordinary calls, an Agent spawn, and a
  // delegation call with its accepted result (so the segment carries all six fact kinds).
  const segmentA = [
    testList.claudeUser('u-a', 'the first task', '2026-10-20T12:00:00.000Z'),
    testList.claudeAssistant({ id: 'msg_a1', requestId: 'req_a1', ts: '2026-10-20T12:00:01.000Z', output: 11 }),
    testList.claudeAssistant({
      id: 'msg_a2', requestId: 'req_a2', ts: '2026-10-20T12:00:02.000Z', stopReason: 'tool_use', output: 3,
      content: [testList.taskBlock('tu_spawn_a'), { type: 'text', text: 'pad '.repeat(1200) }],
    }),
    testList.claudeAssistant({
      id: 'msg_a3', requestId: 'req_a3', ts: '2026-10-20T12:00:03.000Z', stopReason: 'tool_use', output: 4,
      content: [{ type: 'tool_use', id: 'toolu_del', name: 'mcp__memda__memda_delegate_implementation', input: {} }],
    }),
    testList.delegationResult('u-a-result', 'toolu_del', workerId, '2026-10-20T12:00:04.000Z'),
  ];
  // B: the compact boundary the vendor keeps as its new first row.
  const segmentB = [
    testList.compactBoundary({ uuid: 'u-compact', promptId: 'p-compact', sessionId, ts: '2026-10-20T12:00:05.000Z' }),
  ];
  // C: what was written after the boundary.
  const segmentC = [
    testList.claudeUser('u-c', 'the second task', '2026-10-20T12:00:06.000Z'),
    testList.claudeAssistant({ id: 'msg_c1', requestId: 'req_c1', ts: '2026-10-20T12:00:07.000Z', output: 7 }),
  ];

  testList.writeLines(main, [...segmentA, ...segmentB, ...segmentC]);
  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  assert.equal(ingestor.ingestFile(main).done, true);

  assert.deepEqual(testList.factCounts(store), { calls: 4, prompts: 3, spawns: 1, delegations: 1, attempts: 1 });
  const rollupBefore = testList.rollupRows(store);
  const tokensBefore = testList.sumTokens(store);

  // The vendor's rewrite: everything before the last compact boundary is gone, and the new bytes
  // land on the SAME path with a new inode and a new head fingerprint. The store therefore
  // re-reads from 0 -- which, before the fix, deleted every fact this file had written.
  const rewritten = path.join(dir, 'rewritten.tmp');
  testList.writeLines(rewritten, [...segmentB, ...segmentC]);
  fs.renameSync(rewritten, main);
  assert.equal(ingestor.ingestFile(main).done, true);

  // A's facts are all still here: the re-read never observed the vendor ids they came from, and a
  // fact whose source row the vendor deleted cannot be re-created by anything.
  assert.equal(testList.countCalls(store), 4, 'A: three calls, C: one -- none of them lost');
  assert.deepEqual(
    testList.callRows(store).map((row) => row.call_key).sort(),
    ['claude:' + sessionId + '::msg_a1', 'claude:' + sessionId + '::msg_a2', 'claude:' + sessionId + '::msg_a3', 'claude:' + sessionId + '::msg_c1'],
  );
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_prompts WHERE prompt_id = ?').get('u-a').n, 1, "A's prompt row survives");
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_spawns WHERE tool_use_id = ?').get('tu_spawn_a').n, 1, "A's spawn survives");
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegations WHERE call_id = ?').get('toolu_del').n, 1, "A's edge survives");
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_delegation_attempts WHERE call_id = ?').get('toolu_del').n, 1, "A's attempt survives");

  // Totals equal A + B + C, no key is duplicated, and the rollup did not move with the rewrite.
  const keys = testList.callRows(store).map((row) => row.call_key);
  assert.equal(new Set(keys).size, keys.length, 'no call key is duplicated');
  assert.deepEqual(testList.sumTokens(store), tokensBefore);
  assert.deepEqual(testList.sumTokens(store), { input: 40, output: 25 }, 'A (11+3+4) + C (7) output tokens');
  assert.deepEqual(testList.rollupRows(store), rollupBefore);

  // The pass left no re-read state behind.
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0);
});

S.test('a mid-turn compaction keeps the prompt whose user row was cut', () => {
  const dir = testList.makeDir('ul-mid-turn-compaction-');
  const projects = path.join(dir, 'projects');
  const sessionId = 'ffffffff-1111-2222-3333-444444444444';
  fs.mkdirSync(projects, { recursive: true });
  const main = path.join(projects, `${sessionId}.jsonl`);

  // The prompt's own row, with the id every later row of the turn repeats.
  const promptRow = (uuid, promptId, text, ts) => ({
    type: 'user', uuid, promptId, timestamp: ts, message: { role: 'user', content: text },
  });
  // A LATER row of the same turn: a tool_result `user` row carrying the SAME promptId. Claude Code
  // can compact in the middle of a turn -- the prompt's own row is cut, this one survives.
  const toolResultRow = (uuid, promptId, toolUseId, ts) => ({
    type: 'user', uuid, promptId, timestamp: ts,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
  });

  const firstCall = testList.claudeAssistant({
    id: 'msg_1', requestId: 'req_1', ts: '2026-10-20T12:00:01.000Z', stopReason: 'tool_use', output: 6,
    content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }],
  });
  const secondCall = testList.claudeAssistant({ id: 'msg_2', requestId: 'req_2', ts: '2026-10-20T12:00:03.000Z', output: 7 });

  testList.writeLines(main, [
    promptRow('u_p', 'pP', 'the human task', '2026-10-20T12:00:00.000Z'),
    firstCall,
    toolResultRow('u_tr', 'pP', 'toolu_1', '2026-10-20T12:00:02.000Z'),
    secondCall,
  ]);
  const store = testList.open(path.join(dir, 'usage.db'));
  const ingestor = S.createUsageIngestor({ store });
  assert.equal(ingestor.ingestFile(main).done, true);

  const promptCount = () => store.db.prepare('SELECT count(*) AS n FROM usage_prompts WHERE prompt_id = ?').get('pP').n;
  const aliasCount = () => store.db.prepare('SELECT count(*) AS n FROM usage_prompt_aliases WHERE prompt_id = ?').get('pP').n;
  assert.equal(promptCount(), 1);
  assert.equal(aliasCount(), 1);
  assert.equal(testList.countCalls(store), 2);

  // The vendor's compaction: the prompt's OWN row and the call it opened are gone; the later
  // tool_result row survives, still carrying `promptId: 'pP'`. New inode, new head -- so the store
  // re-reads this file from 0.
  const rewritten = path.join(dir, 'compacted.tmp');
  testList.writeLines(rewritten, [toolResultRow('u_tr', 'pP', 'toolu_1', '2026-10-20T12:00:02.000Z'), secondCall]);
  fs.renameSync(rewritten, main);
  assert.equal(ingestor.ingestFile(main).done, true);

  // The surviving tool_result row is NOT a prompt row, so it observes nothing: `pP` was never
  // observed and the sweep keeps the prompt fact and its aliases. Observing every record's
  // promptId instead would delete them -- the data loss this change exists to prevent.
  assert.equal(promptCount(), 1, "the prompt survives although its own row was cut");
  assert.equal(aliasCount(), 1, 'and so does its alias');
  assert.deepEqual(
    testList.callRows(store).map((row) => row.call_key).sort(),
    [`claude:${sessionId}::msg_1`, `claude:${sessionId}::msg_2`],
    'the call whose row the vendor cut is kept; the one still present is re-emitted',
  );
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_prior').get().n, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM usage_reread_seen').get().n, 0);
});