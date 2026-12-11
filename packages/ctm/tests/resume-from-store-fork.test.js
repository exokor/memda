'use strict';

// The REAL fork path: lib/api/resume-from-store.js#forkSessionFromStore.
//
// tests/program-continue-locally.test.js drives `deps.forkSession` as a fake, which pins the CALL but not
// the fork. This file drives the real function with the route's own injected collaborators: the
// conversation is read from a real conversation store (the v2 tables the route reads, seeded exactly as
// tests/resume-from-store.test.js seeds them) and the provider writer / lineage / owner mutation are
// recording fakes. It proves that mode 'fork' reuses the EXISTING path — no second
// transcript rebuilder:
//   * the new session's prompt carries the source's cached exchange (the seed IS the store's plan);
//   * the fork owns a FRESH provider id — a seed is not a second transcript of the source;
//   * the source session's own row is never written (the new CTM id is the only mutation target);
//   * the refusals — continue_source_empty / continue_cwd_unavailable — plus session_not_found.
//
// Hermetic: in-memory sqlite, no port, no CTM, no temp HOME (fs is never touched — every writer is a
// fake). Ports 3456/3457 are never touched.

const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');

const { loadSqliteDriver } = require('../lib/sqlite-driver');
const { ensureConversationStoreV2 } = require('../lib/conversation-store-v2');
const { rebuildTurnIndexForSessions } = require('../lib/conversation-turn-index');
const { buildResumeContext } = require('../lib/resume-from-store');
const { forkSessionFromStore } = require('../lib/api/resume-from-store');

const SOURCE_CTM = 'src-ctm-1';
const SOURCE_AGENT = 'src-agent-1';

const dbs = [];
let Database;
before(() => { Database = loadSqliteDriver({ source: 'resume-from-store-fork-test' }); });
after(() => { for (const d of dbs) { try { d.close(); } catch { /* expected: already closed */ } } });

function freshDb() {
  const db = new Database(':memory:');
  dbs.push(db);
  ensureConversationStoreV2(db);
  return db;
}

// The same shape tests/resume-from-store.test.js seeds (its own seed() helper kept private there).
function seed(db, sessionId, rows) {
  const ins = db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const place = db.prepare(`INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
    VALUES (?,?,?,1)`);
  db.transaction(() => {
    rows.forEach((r, i) => {
      const key = `${sessionId}:${i}`;
      ins.run(key, sessionId, r.turn, r.kind, r.text, Buffer.from(key), r.provenance || '', 'claude', 1_700_000_000_000 + i * 1000);
      place.run(sessionId, key, String(i + 1).padStart(8, '0'));
    });
  })();
  rebuildTurnIndexForSessions(db, [sessionId]);
}

const P = (turn, text) => ({ turn, kind: 'user_prompt', provenance: 'human', text });
const F = (turn, text) => ({ turn, kind: 'assistant_final', text });

/**
 * The route's own deps, with every collaborator that would touch a disk or a DB owner recorded.
 * `identities` stands in for the identity map `db.getSessionIdentity` reads in production.
 */
function depsFor(db, overrides = {}, identities = {}) {
  const calls = { reads: [], mutations: [], claude: [], codex: [], registered: [], lineage: [] };
  let seq = 0;
  const deps = {
    calls,
    identities,
    db: {
      getSessionIdentity(id) {
        calls.reads.push(id);
        return identities[String(id)] || null;
      },
      upsertSession(id, patch) {
        calls.mutations.push({ action: 'upsertSession', args: [id, patch] });
        return { id };
      },
    },
    getDbPath: () => ':memory:',
    buildResumeContext: (input) => buildResumeContext(db, input),
    randomUUID: () => `uid-${++seq}`,
    writeClaudeTranscript(seed, opts) {
      calls.claude.push({ seed, opts });
      return { jsonlPath: `/fake/${opts.sessionId}.jsonl`, seedBytes: 123, seedSha256: 'sha-claude' };
    },
    randomUUIDv7: () => `thread-${++seq}`,
    writeCodexRollout(seed, opts) {
      calls.codex.push({ seed, opts });
      return { rolloutPath: `/fake/${opts.threadId}.jsonl`, seedBytes: 456, seedSha256: 'sha-codex' };
    },
    registerCodexThread: (threadId, opts) => { calls.registered.push({ threadId, opts }); return Promise.resolve(); },
    recordResumeLineage: (theDb, record) => { calls.lineage.push({ db: theDb, record }); return Promise.resolve(); },
    homeDir: '/fake-home',
    codexHome: '/fake-codex-home',
    ...overrides,
  };
  return deps;
}

// A stand-in for db.getSessionIdentity, driven by the test's own identity map.
/** The identity the route's own db.getSessionIdentity would answer for a reachable source session. */
function sourceIdentity({ cwd = '/fake/src-repo', provider = 'claude', title = 'source title' } = {}) {
  return {
    ctm: { id: SOURCE_CTM, cwd, project_path: cwd, provider, title },
    primaryAgent: { provider, project_path: cwd, model: 'a-model', first_message: 'first', git_branch: 'main' },
    primary_agent_session_id: SOURCE_AGENT,
  };
}

/** A store holding the source's cached conversation, plus the identity map its row would answer with. */
function cacheWith(rows = [P('t1', 'first human prompt'), F('t1', 'final answer one'),
  P('t2', 'second human prompt'), F('t2', 'LAST-CACHED-ANSWER')]) {
  const db = freshDb();
  seed(db, SOURCE_CTM, rows);
  return { db, identities: { [SOURCE_CTM]: sourceIdentity() } };
}

test('the fork seeds a NEW session from the source\'s cached conversation, read through the real store', async () => {
  const { db, identities } = cacheWith();
  const deps = depsFor(db, {}, identities);
  const out = await forkSessionFromStore({ sourceCtmSessionId: SOURCE_CTM, cwd: '/fake/local-repo' }, deps);

  // The prompt the new session opens with is the store's own plan — the whole cached exchange, newest
  // turn included — not a summary and not a second rebuilder's idea of the conversation.
  assert.equal(deps.calls.claude.length, 1, 'exactly one provider write (the one existing writer)');
  const { seed, opts } = deps.calls.claude[0];
  const messages = seed.messages;
  const prose = messages.map((m) => m.text).join('\n\n');
  assert.ok(messages.some((m) => m.role === 'user'), 'the seed starts from the source\'s user turn');
  assert.ok(prose.includes('first human prompt'), 'the first cached user turn came across');
  assert.ok(prose.includes('LAST-CACHED-ANSWER'), 'the LAST cached exchange came across');
  assert.ok(prose.startsWith('[CTM] This session continues'), 'the plan kept its own preface');
  assert.equal(opts.cwd, '/fake/local-repo', 'the caller-resolved LOCAL path is the fork\'s cwd');

  // A NEW CTM session and a FRESH provider id (the source's agent session is not reused).
  assert.equal(out.ctmSessionId, 'uid-1', 'the new CTM session is minted, not the source');
  assert.notEqual(out.ctmSessionId, SOURCE_CTM, 'a fork is a new session, never a re-point of the source');
  assert.equal(out.agentSessionId, 'uid-2');
  assert.notEqual(out.agentSessionId, SOURCE_AGENT, 'the fork owns its own provider transcript');
  assert.notEqual(out.agentSessionId, out.ctmSessionId, 'two ids, two namespaces');
  assert.equal(opts.sessionId, out.agentSessionId);

  // Lineage names the SOURCE, so a later reader can see where the conversation came from.
  assert.equal(deps.calls.lineage.length, 1);
  assert.equal(deps.calls.lineage[0].record.sourceCtmSessionId, SOURCE_CTM);
  assert.equal(deps.calls.lineage[0].record.sourceAgentSessionId, SOURCE_AGENT);
  assert.equal(deps.calls.lineage[0].record.agentSessionId, out.agentSessionId);
  assert.equal(deps.calls.lineage[0].record.provider, 'claude');

  // The new session row owns the fresh id; NO row of the source is written here (nothing moves).
  assert.deepEqual(deps.calls.mutations.map((m) => m.args[0]), [out.ctmSessionId]);
  assert.equal(deps.calls.mutations[0].args[1].agentSessionId, out.agentSessionId);
  assert.equal(deps.calls.mutations[0].args[1].cwd, '/fake/local-repo');
  assert.equal(deps.calls.reads.includes(SOURCE_CTM), true, 'the source was READ, never written');
  assert.equal(out.coverage.turnsTotal, 2, 'the plan\'s own coverage is handed back, uninterpreted');
});

test('the provider id is minted by the writer\'s own deps — a second call never reuses the first', async () => {
  const { db, identities } = cacheWith();
  const deps = depsFor(db, {}, identities);
  const first = await forkSessionFromStore(
    { sourceCtmSessionId: SOURCE_CTM, cwd: '/fake/local-repo', ctmSessionId: 'fork-ctm-1' }, deps);
  const second = await forkSessionFromStore(
    { sourceCtmSessionId: SOURCE_CTM, cwd: '/fake/local-repo', ctmSessionId: 'fork-ctm-2' }, deps);
  assert.equal(first.agentSessionId, 'uid-1', 'a caller-supplied CTM id must not burn the uuid the fork mints');
  assert.equal(second.agentSessionId, 'uid-2', 'a second fork never reuses the first provider id');
  assert.notEqual(first.ctmSessionId, second.ctmSessionId);
  assert.deepEqual(deps.calls.mutations.map((m) => m.args[0]), ['fork-ctm-1', 'fork-ctm-2']);
  assert.ok(deps.calls.mutations.every((m) => m.args[0] !== SOURCE_CTM), 'the source is never the mutation target');
});

test('a codex source forks through the codex writer and registers its own thread', async () => {
  const { db, identities } = cacheWith();
  identities[SOURCE_CTM] = sourceIdentity({ provider: 'codex' });
  const deps = depsFor(db, {}, identities);
  const out = await forkSessionFromStore({ sourceCtmSessionId: SOURCE_CTM, cwd: '/fake/local-repo' }, deps);
  assert.equal(out.provider, 'codex');
  assert.equal(deps.calls.codex.length, 1);
  assert.equal(deps.calls.claude.length, 0, 'a codex session must never get a claude transcript');
  assert.equal(deps.calls.codex[0].opts.threadId, out.agentSessionId);
  assert.equal(deps.calls.codex[0].opts.codexHome, '/fake-codex-home');
  assert.deepEqual(deps.calls.registered.map((r) => r.threadId), [out.agentSessionId]);
  assert.equal(deps.calls.lineage[0].record.provider, 'codex');
  assert.equal(deps.calls.mutations[0].args[1].provider, 'codex');
});

test('a codex thread-registration failure does not sink the fork (the seeded rollout is what it owns)', async () => {
  const { db, identities } = cacheWith();
  identities[SOURCE_CTM] = sourceIdentity({ provider: 'codex' });
  const deps = depsFor(db, {
    registerCodexThread: () => Promise.reject(new Error('codex home is read-only')),
  }, identities);
  const out = await forkSessionFromStore({ sourceCtmSessionId: SOURCE_CTM, cwd: '/fake/local-repo' }, deps);
  assert.equal(out.provider, 'codex');
  assert.equal(deps.calls.codex.length, 1);
  assert.equal(deps.calls.mutations.length, 1);
});

test('no cached conversation is 409 continue_source_empty, and nothing is created', async () => {
  const db = freshDb(); // the store exists and holds nothing for the source
  const deps = depsFor(db, {}, { [SOURCE_CTM]: sourceIdentity() });
  await assert.rejects(
    () => forkSessionFromStore({ sourceCtmSessionId: SOURCE_CTM, cwd: '/fake/local-repo' }, deps),
    (error) => error.code === 'continue_source_empty',
  );
  assert.equal(deps.calls.claude.length + deps.calls.codex.length, 0, 'no transcript for a refusal');
  assert.equal(deps.calls.mutations.length, 0, 'no session row for a refusal');
  assert.equal(deps.calls.lineage.length, 0);
});

test('a source with no local directory is 409 continue_cwd_unavailable', async () => {
  const { db } = cacheWith();
  const deps = depsFor(db, {}, {
    [SOURCE_CTM]: {
      ctm: { id: SOURCE_CTM, cwd: '', project_path: '', provider: 'claude', title: 'source title' },
      primaryAgent: { provider: 'claude' },
      primary_agent_session_id: SOURCE_AGENT,
    },
  });
  await assert.rejects(
    () => forkSessionFromStore({ sourceCtmSessionId: SOURCE_CTM }, deps),
    (error) => error.code === 'continue_cwd_unavailable',
  );
  assert.equal(deps.calls.claude.length, 0);
  assert.equal(deps.calls.mutations.length, 0);
});

test('an unknown source session is session_not_found, before any read of the store', async () => {
  const db = freshDb();
  const deps = depsFor(db, {}, {});
  await assert.rejects(
    () => forkSessionFromStore({ sourceCtmSessionId: 'nope' }, deps),
    (error) => error.code === 'session_not_found',
  );
  assert.equal(deps.calls.mutations.length, 0);
});
