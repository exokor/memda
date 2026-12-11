'use strict';

// A Memda session log the archiver moved aside (`<id>.jsonl.zst` beside it) is restored
// BEFORE the session is opened or appended to. The restore is an injected spy that stands in for restoreUnit; nothing here
// touches a real data directory or a running CTM.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const memdaTranscript = require('../lib/memda-transcript');
const sessionIdHelpers = require('@memda/shared/session-id');
const { createMemdaSession } = require('../lib/session-create/transcript');
const sessionCreate = require('../lib/session-create/transcript');

const hasZstd = typeof zlib.zstdCompressSync === 'function';
let tmp;
let prevDataDir;

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-archived-open-')));
  prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = path.join(tmp, 'data');
});

after(() => {
  memdaTranscript.setRestoreHook(null);
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = prevDataDir;
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  memdaTranscript.setRestoreHook(null);
  memdaTranscript._internal.clearAppendState();
});

function logLines(id) {
  return [
    { type: 'session_meta', provider: 'memda', sessionId: 's', chatSessionId: id, agentMode: 'chat', agentKind: 'memda-chat', taskType: 'chat', uuid: 'm1', timestamp: '2026-09-01T00:00:00Z' },
    { type: 'user', provider: 'memda', uuid: 'u1', timestamp: '2026-09-01T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n';
}

// A session whose original log is gone and whose `<id>.jsonl.zst` sits beside it.
function archivedFixture(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const id = `memda-${name}`;
  const file = path.join(dir, `${id}.jsonl`);
  const text = logLines(id);
  fs.writeFileSync(`${file}.zst`, zlib.zstdCompressSync(Buffer.from(text)));
  return { dir, id, file, text };
}

// Stands in for restoreUnit: decodes the archive back to the plain path.
function restoreSpy(fixture, { works = true } = {}) {
  const calls = [];
  const fn = async (input) => {
    calls.push(input);
    if (works) fs.writeFileSync(fixture.file, fixture.text);
    return { restored: works ? [{ path: fixture.file }] : [], plain: [], failed: works ? [] : [{ path: fixture.file, code: 'archive_missing' }] };
  };
  fn.calls = calls;
  return fn;
}

function sessionDeps({ transcript, created, file }) {
  const recorded = [];
  return {
    recorded,
    deps: {
      addStartupTaskWithRetry: async () => {}, attentionMarkerMs: () => 0, broadcastSessionList() {}, dbModule: { upsertSession() {} },
      detachOwnerMutation: async () => {}, handleMemdaMessage: async () => {}, hostname: 'h', logError() {}, now: () => 1,
      recordMemdaTranscriptAppend: () => {}, resolveMemdaDefaultModelSelectionFromOwner: async () => ({ model_id: 'm', model_provider: 'p' }),
      sendMemdaHistoryErrorFrame() {}, sendMemdaSessionCreated() {}, sendMemdaSessionHistory: async () => {},
      setSession: (id, session) => recorded.push(['setSession', id, session]), setSessionAttentionFields() {}, setupQueueForSession() {},
      smartRoutingManager: { normalizeAutoRoutingMode: (v) => v, normalizeAgentFilter: (v) => v },
      telemetry: { track() {} }, memdaActivityRecency: {}, memdaActivityRecencyEnabled: false,
      memdaTranscript: {
        ...transcript,
        createSession(filePath, opts) {
          created.push({ filePath, plainExisted: fs.existsSync(filePath) });
          return transcript.createSession(filePath, opts);
        },
      },
      memdaTranscriptPathForSession: () => file, wsSend() {},
    },
  };
}

function openState(fixture, extra = {}) {
  return {
    agentType: 'memda', id: 's', cwd: tmp, ws: null, preparedLaunchPlan: { modelPreference: null },
    msg: { _isRestore: true, chatSessionId: fixture.id, ...extra },
    launchParams: {
      existingTitle: null, hasExplicitClientTitle: false, label: '', title: 'T', model_id: 'm', model_provider: 'p',
      requestedTitle: 'T', memdaResumeRequest: true,
    },
  };
}

test('opening a session whose log is archived restores it first; createSession never sees an absent file', { skip: !hasZstd }, async () => {
  const fixture = archivedFixture('open-ok');
  const restore = restoreSpy(fixture);
  memdaTranscript.setRestoreHook(restore);
  const created = [];
  const { deps, recorded } = sessionDeps({ transcript: memdaTranscript, created, file: fixture.file });
  sessionCreate.configure(() => deps);

  assert.equal(fs.existsSync(fixture.file), false, 'the fixture starts archived: no plain log');
  assert.equal(await createMemdaSession(openState(fixture)), true);

  assert.equal(restore.calls.length, 1);
  assert.deepEqual(restore.calls[0], { sourcePath: fixture.file, provider: 'memda' });
  assert.equal(created.length, 1, 'createSession ran once');
  assert.equal(created[0].plainExisted, true, 'createSession saw the RESTORED log, not an absent one');
  assert.ok(fs.readFileSync(fixture.file, 'utf8').startsWith(fixture.text), 'restored bytes are kept, nothing was truncated');
  const session = recorded.find((r) => r[0] === 'setSession')[2];
  assert.equal(session.agentMode, 'chat', 'the session meta was read from the restored log');
});

test('a failed restore stops the open; nothing is created', { skip: !hasZstd }, async () => {
  const fixture = archivedFixture('open-fail');
  const restore = restoreSpy(fixture, { works: false });
  memdaTranscript.setRestoreHook(restore);
  const created = [];
  const { deps, recorded } = sessionDeps({ transcript: memdaTranscript, created, file: fixture.file });
  sessionCreate.configure(() => deps);

  await assert.rejects(() => createMemdaSession(openState(fixture)), (error) => error.code === 'memda_transcript_restore_failed');
  assert.equal(restore.calls.length, 1);
  assert.equal(created.length, 0, 'createSession was never called');
  assert.equal(recorded.length, 0, 'no session was registered');
  assert.equal(fs.existsSync(fixture.file), false, 'no fresh empty log was created next to the archive');
});

test('an archived log with no restore available refuses with restore_first', { skip: !hasZstd }, async () => {
  const fixture = archivedFixture('open-nohook');
  await assert.rejects(() => memdaTranscript.ensureMemdaTranscriptPlain(fixture.file), (error) => error.code === 'restore_first');
  assert.throws(() => memdaTranscript.createSession(fixture.file, { reset: false, sessionId: 's' }), (error) => error.code === 'restore_first');
  assert.equal(fs.existsSync(fixture.file), false, 'createSession on an archived path created nothing');
});

test('a plain or absent log passes the restore guard untouched', async () => {
  const plain = path.join(tmp, 'plain.jsonl');
  fs.writeFileSync(plain, 'x\n');
  const spy = async () => { throw new Error('must not be called'); };
  assert.deepEqual(await memdaTranscript.ensureMemdaTranscriptPlain(plain, { restore: spy }), { restored: false, state: 'plain' });
  assert.deepEqual(await memdaTranscript.ensureMemdaTranscriptPlain(path.join(tmp, 'absent.jsonl'), { restore: spy }), { restored: false, state: 'missing' });
});

test('an append to an archived log restores first and lands after the archived bytes', { skip: !hasZstd }, async () => {
  const fixture = archivedFixture('append-ok');
  const restore = restoreSpy(fixture);
  memdaTranscript.setRestoreHook(restore);

  const result = memdaTranscript.appendUserMessage(fixture.file, { sessionId: 's', chatSessionId: fixture.id, text: 'second' });
  assert.equal(result.offset, Buffer.byteLength(fixture.text), 'the offset continues from the archive\'s logical size, not 0');
  await memdaTranscript.flushAll();

  assert.equal(restore.calls.length, 1);
  const lines = fs.readFileSync(fixture.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3, 'two archived records plus the new one, in one file');
  assert.equal(JSON.parse(lines[2]).message.content[0].text, 'second');
});

test('an append to an archived log without a restore is refused, never forked into a fresh file', { skip: !hasZstd }, async () => {
  const fixture = archivedFixture('append-refused');
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    memdaTranscript.appendUserMessage(fixture.file, { sessionId: 's', chatSessionId: fixture.id, text: 'lost?' });
    await memdaTranscript.flushAll();
  } finally {
    console.error = original;
  }
  assert.equal(fs.existsSync(fixture.file), false, 'no plain file was created next to the archive');
  assert.ok(errors.some((line) => line.includes('append failed')), 'the refusal was reported');
});

// ------------------------------------------------------------------------------------------------
// A transcript whose only surviving bytes are a `<id>.jsonl.bak` twin. The boot opener restores
// it (a copy; the twin is kept) BEFORE the meta is read or the fresh-file writer runs, under every id
// spelling the session-id resolver accepts for the session -- never a one-line stub beside it. An
// ambiguous twin stops the open with a report; a plain log that exists is never repaired from its twin.
// ------------------------------------------------------------------------------------------------

function twinFixture(name, { bare, twinName }) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const id = bare;
  const file = path.join(dir, `${id}.jsonl`);
  const text = logLines(id);
  fs.writeFileSync(path.join(dir, `${twinName}.jsonl.bak`), text);
  return { dir, id, file, text, twinPath: path.join(dir, `${twinName}.jsonl.bak`) };
}

test('a twin-only transcript is restored under the exact name, line count kept, and no stub written', async () => {
  const fixture = twinFixture('r51-exact', { bare: 'r51-exact', twinName: 'r51-exact' });
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file: fixture.file });
  sessionCreate.configure(() => deps);

  assert.equal(fs.existsSync(fixture.file), false, 'the fixture starts with the twin only');
  assert.equal(await createMemdaSession(openState(fixture)), true);
  await memdaTranscript.flushAll();

  const lines = fs.readFileSync(fixture.file, 'utf8').trim().split('\n');
  assert.equal(lines.length, fixture.text.trim().split('\n').length, 'the restored log holds the twin\'s lines');
  assert.equal(JSON.parse(lines[1]).message.content[0].text, 'first');
  assert.equal(created.length, 1, 'createSession ran once');
  assert.equal(created[0].plainExisted, true, 'createSession saw the RESTORED log, not an absent one');
  assert.ok(fs.existsSync(fixture.twinPath), 'the twin is kept: the restore is a copy, never a move');
});

test('a twin under the bare-uuid spelling is restored for a prefixed session id', async () => {
  const bare = 'r51-bare-uuid';
  const dir = path.join(tmp, 'r51-bare');
  fs.mkdirSync(dir, { recursive: true });
  const id = `memda-${bare}`;
  const file = path.join(dir, `${id}.jsonl`);
  const twinPath = path.join(dir, `${bare}.jsonl.bak`);
  const text = logLines(bare);
  fs.writeFileSync(twinPath, text);
  const created = [];
  const recorded = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file });
  deps.setSession = (sessionId, session) => recorded.push(['setSession', sessionId, session]);
  sessionCreate.configure(() => deps);

  assert.equal(await createMemdaSession(openState({ dir, id, file })), true);
  await memdaTranscript.flushAll();

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2, 'the 2-line twin came back as the session log -- not a 1-line stub');
  assert.equal(JSON.parse(lines[0]).type, 'session_meta');
  assert.equal(JSON.parse(lines[1]).message.content[0].text, 'first');
  assert.ok(fs.existsSync(twinPath), 'the bare-spelling twin is still there');
  assert.equal(recorded.find((r) => r[0] === 'setSession')[2].jsonlPath, file, 'the session points at the restored log');
});

test('two content twins refuse the open, create nothing, and report counts only', async () => {
  const bare = 'r51-ambiguous';
  const dir = path.join(tmp, 'r51-ambiguous');
  fs.mkdirSync(dir, { recursive: true });
  const id = `memda-${bare}`;
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(path.join(dir, `${id}.jsonl.bak`), logLines(id));
  fs.writeFileSync(path.join(dir, `${bare}.jsonl.bak`), logLines(bare));
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file });
  sessionCreate.configure(() => deps);

  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    await assert.rejects(
      () => createMemdaSession(openState({ dir, id, file })),
      (error) => error.code === 'memda_transcript_bak_ambiguous',
    );
  } finally {
    console.error = original;
  }

  assert.equal(fs.existsSync(file), false, 'no fresh transcript was written beside the twins');
  assert.equal(created.length, 0, 'createSession was never reached');
  assert.ok(errors.some((line) => line.includes('refusing to create') && line.includes('2 .jsonl.bak twin(s)')),
    `the refusal was reported with its count (${errors.join(' | ')})`);
  assert.ok(!errors.join('\n').includes('"first"'), 'the report carries counts, never transcript content');
});

test('a plain transcript shorter than its twin is left alone -- never repaired, never stubbed', async () => {
  const bare = 'r51-shorter';
  const dir = path.join(tmp, 'r51-shorter');
  fs.mkdirSync(dir, { recursive: true });
  const id = bare;
  const file = path.join(dir, `${id}.jsonl`);
  const stub = `${JSON.stringify({ type: 'session_meta', provider: 'memda', uuid: 's1' })}\n`;
  fs.writeFileSync(file, stub);
  fs.writeFileSync(`${file}.bak`, logLines(id));
  assert.ok(fs.statSync(file).size < fs.statSync(`${file}.bak`).size, 'the fixture is a plain-shorter-than-bak pair');
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file });
  sessionCreate.configure(() => deps);

  assert.equal(await createMemdaSession(openState({ dir, id, file })), true);
  await memdaTranscript.flushAll();

  assert.equal(fs.readFileSync(file, 'utf8'), stub, 'the plain log is untouched: no automatic repair');
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1, 'and no stub was appended either');
});

test('with no twin the writer is unchanged -- one fresh session_meta line', async () => {
  const dir = path.join(tmp, 'r51-none');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'memda-r51-none';
  const file = path.join(dir, `${id}.jsonl`);
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file });
  sessionCreate.configure(() => deps);

  assert.equal(fs.existsSync(`${file}.bak`), false);
  assert.equal(await createMemdaSession(openState({ dir, id, file })), true);
  await memdaTranscript.flushAll();

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, 'a brand-new log: its session_meta line, nothing else');
  assert.equal(JSON.parse(lines[0]).type, 'session_meta');
  assert.equal(created[0].plainExisted, false, 'createSession created the log itself');
});

test('the sync writer refuses a content twin instead of writing beside it', () => {
  const dir = path.join(tmp, 'r51-sync-refusal');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'memda-r51-sync';
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(path.join(dir, 'r51-sync.jsonl.bak'), logLines('r51-sync'));

  for (const reset of [false, true]) {
    assert.throws(
      () => memdaTranscript.createSession(file, { reset, sessionId: 's', chatSessionId: id }),
      (error) => error.code === 'memda_transcript_bak_unrestored',
      `reset=${reset} must not write a fresh transcript beside a twin that has content`,
    );
    assert.equal(fs.existsSync(file), false, 'nothing was created');
  }
});

test('the twin candidates are the resolver\'s spelling list, and a twin with no content is not one', () => {
  const dir = path.join(tmp, 'r51-candidates');
  fs.mkdirSync(dir, { recursive: true });
  // The list is the session-id resolver's OWN (`sessionIdCandidates`), one `.jsonl.bak` per spelling, so
  // it is asserted against the resolver rather than a hand-written pair: the brand pair differs between
  // this tree and the export, and the point is that the two lists cannot drift apart.
  const file = path.join(dir, 'memda-x.jsonl');
  assert.deepEqual(
    memdaTranscript.sessionTranscriptBakCandidates(file),
    sessionIdHelpers.sessionIdCandidates('memda-x').map((spelling) => path.join(dir, `${spelling}.jsonl.bak`)),
    'the candidates ARE the resolver\'s spelling list',
  );
  assert.ok(memdaTranscript.sessionTranscriptBakCandidates(file).includes(path.join(dir, 'x.jsonl.bak')),
    'which includes the bare alias -- the shape');
  fs.writeFileSync(path.join(dir, 'x.jsonl.bak'), '');
  assert.deepEqual(memdaTranscript.contentBakTwinsForSession(file), [],
    'an empty twin has no content to restore');
});

// ------------------------------------------------------------------------------------------------
// The boot never MINTS a transcript silently. The session row's stored transcript
// path (`agent_sessions.jsonl_path`) wins when a file is there -- a migrated hub home keeps its real
// transcript under a nested store, not at the computed `<sessions>/<id>.jsonl`. Every other mint says so
// in exactly ONE line, id + reason, no path and no content; a brand-new session stays silent.
// ------------------------------------------------------------------------------------------------

function storedRowDeps(deps, storedPath) {
  deps.dbModule = {
    upsertSession() {},
    getSessionIdentity: (sessionId) => ({ ctm_session_id: sessionId, primaryAgent: { jsonl_path: storedPath } }),
  };
  return deps;
}

async function withCapturedErrors(run) {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    await run();
  } finally {
    console.error = original;
  }
  return errors;
}

// The nested store a hub home keeps, and the computed path a mint would use, side by side.
function storedHomeFixture(name) {
  const dir = path.join(tmp, name);
  const id = `memda-${name}`;
  return {
    dir,
    id,
    stored: path.join(dir, 'live-data', 'sessions', 'project', 'slug', `${id}.jsonl`),
    minted: path.join(dir, 'sessions', `${id}.jsonl`),
  };
}

test('a stored transcript path whose file is there is the one opened; nothing is minted, nothing logged', async () => {
  const fixture = storedHomeFixture('r51b-stored');
  fs.mkdirSync(path.dirname(fixture.stored), { recursive: true });
  const text = logLines(fixture.id);
  fs.writeFileSync(fixture.stored, text);
  const created = [];
  const { deps, recorded } = sessionDeps({ transcript: memdaTranscript, created, file: fixture.minted });
  storedRowDeps(deps, fixture.stored);
  sessionCreate.configure(() => deps);

  const errors = await withCapturedErrors(() => createMemdaSession(openState({ dir: fixture.dir, id: fixture.id, file: fixture.minted })));
  await memdaTranscript.flushAll();

  assert.equal(created.length, 1, 'createSession ran once');
  assert.equal(created[0].filePath, fixture.stored, 'the STORED path was opened, not the computed one');
  assert.equal(fs.existsSync(fixture.minted), false, 'no transcript was minted at the computed path');
  assert.deepEqual(errors, [], 'a session whose transcript was found says nothing');
  assert.equal(fs.readFileSync(fixture.stored, 'utf8'), text, 'the stored transcript is what the session is on');
  assert.equal(recorded.find((r) => r[0] === 'setSession')[2].jsonlPath, fixture.stored, 'and it is what the row records');
});

test('a stored path whose file is gone mints as before and logs exactly one line', async () => {
  const fixture = storedHomeFixture('r51b-missing');
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file: fixture.minted });
  storedRowDeps(deps, fixture.stored); // the row names a path that is not on this machine any more
  sessionCreate.configure(() => deps);

  // The row id and the chat/agent id are unrelated strings on purpose: the line names the ROW.
  const state = openState({ dir: fixture.dir, id: fixture.id, file: fixture.minted });
  state.id = 'ctm-row-alpha';
  const errors = await withCapturedErrors(() => createMemdaSession(state));
  await memdaTranscript.flushAll();

  assert.equal(fs.existsSync(fixture.minted), true, 'the session still gets a transcript');
  assert.equal(fs.readFileSync(fixture.minted, 'utf8').trim().split('\n').length, 1, 'a fresh one-line log');
  assert.equal(errors.length, 1, `exactly one line (${errors.join(' | ')})`);
  assert.equal(errors[0], `[memda-transcript] minted transcript session=${state.id} reason=stored_path_missing`);
  assert.ok(!/\.jsonl|\/|\.bak/.test(errors[0]), 'ids and reasons only: no path, no file name, no content');
  assert.ok(!errors[0].includes(fixture.id), 'the chat/agent id is not what the line names');
});

test('a brand-new session mints silently -- no stored path and no history is the normal case', async () => {
  const dir = path.join(tmp, 'r51b-new');
  const id = 'memda-r51b-new';
  const file = path.join(dir, `${id}.jsonl`);
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file });
  sessionCreate.configure(() => deps);
  const state = openState({ dir, id, file });
  state.msg._isRestore = false;
  state.launchParams.memdaResumeRequest = false;

  const errors = await withCapturedErrors(() => createMemdaSession(state));
  await memdaTranscript.flushAll();

  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1, 'its own session_meta line');
  assert.deepEqual(errors, [], 'a brand-new session is not a mint worth reporting');
});

test('a restore with no stored path mints and logs no_stored_path_with_history', async () => {
  const dir = path.join(tmp, 'r51b-history');
  const id = 'memda-r51b-history';
  const file = path.join(dir, `${id}.jsonl`);
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file });
  deps.dbModule = { upsertSession() {}, getSessionIdentity: () => null }; // a row that names no transcript
  sessionCreate.configure(() => deps);

  const state = openState({ dir, id, file });
  state.id = `ctm-row-${id}`;
  const errors = await withCapturedErrors(() => createMemdaSession(state));
  await memdaTranscript.flushAll();

  assert.equal(fs.existsSync(file), true);
  assert.equal(errors.length, 1, `exactly one line (${errors.join(' | ')})`);
  assert.equal(errors[0], `[memda-transcript] minted transcript session=${state.id} reason=no_stored_path_with_history`);
});

test('a fresh create never reopens a stored path (a reset must not truncate it) and says so', async () => {
  const fixture = storedHomeFixture('r51b-reset');
  fs.mkdirSync(path.dirname(fixture.stored), { recursive: true });
  const storedText = logLines(fixture.id);
  fs.writeFileSync(fixture.stored, storedText);
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file: fixture.minted });
  storedRowDeps(deps, fixture.stored);
  sessionCreate.configure(() => deps);
  const state = openState({ dir: fixture.dir, id: fixture.id, file: fixture.minted });
  state.id = `ctm-row-${fixture.id}`;
  state.msg._isRestore = false;
  state.launchParams.memdaResumeRequest = false; // a reset create: `createSession(reset: true)`

  const errors = await withCapturedErrors(() => createMemdaSession(state));
  await memdaTranscript.flushAll();

  assert.equal(created[0].filePath, fixture.minted, 'the computed path is the one this create writes');
  assert.equal(fs.readFileSync(fixture.stored, 'utf8'), storedText, 'and the stored transcript is left exactly as it was');
  assert.equal(errors.length, 1, `exactly one line (${errors.join(' | ')})`);
  assert.equal(errors[0], `[memda-transcript] minted transcript session=${state.id} reason=stored_path_ignored_on_reset`);
});

test('a stored path that survives only as its `.bak` twin is preferred and restored there', async () => {
  const fixture = storedHomeFixture('r51b-twin');
  fs.mkdirSync(path.dirname(fixture.stored), { recursive: true });
  const text = logLines(fixture.id);
  fs.writeFileSync(`${fixture.stored}.bak`, text); // the row's own spelling survives as the twin
  const created = [];
  const { deps } = sessionDeps({ transcript: memdaTranscript, created, file: fixture.minted });
  storedRowDeps(deps, `${fixture.stored}.bak`);
  sessionCreate.configure(() => deps);

  const errors = await withCapturedErrors(() => createMemdaSession(openState({ dir: fixture.dir, id: fixture.id, file: fixture.minted })));
  await memdaTranscript.flushAll();

  assert.equal(created[0].filePath, fixture.stored, 'the twin\'s plain name is the session path');
  assert.equal(fs.readFileSync(fixture.stored, 'utf8'), text, 'and the twin was restored onto it');
  assert.equal(fs.existsSync(fixture.minted), false, 'nothing was minted at the computed path');
  assert.deepEqual(errors, []);
});

test('an unpinned session takes the default from Memda, and stays unset when Memda cannot be reached', { skip: !hasZstd }, async () => {
  for (const [owner, expected] of [
    [async () => ({ model_id: 'owner-model', model_provider: 'anthropic' }), 'owner-model'],
    [async () => ({ model_id: '', model_provider: '' }), null], // what the owner resolver returns when Memda is unreachable
  ]) {
    const fixture = archivedFixture(`default-${expected}`);
    memdaTranscript.setRestoreHook(restoreSpy(fixture));
    const { deps, recorded } = sessionDeps({ transcript: memdaTranscript, created: [], file: fixture.file });
    deps.resolveMemdaDefaultModelSelectionFromOwner = owner;
    sessionCreate.configure(() => deps);
    const state = openState(fixture);
    state.launchParams.model_id = '';
    state.launchParams.model_provider = '';
    await createMemdaSession(state);
    const session = recorded.find((r) => r[0] === 'setSession')[2];
    assert.equal(session.model_id, expected);
  }
});
