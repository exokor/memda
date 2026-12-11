'use strict';

// The coding agent's OWN session name is captured out of the transcript records
// CTM already parses during ingest, and applied to its ctm_sessions row at the single ingest
// choke point (lib/transcript-store.js ingestJsonlFile → lib/agent-title-apply.js).
//
// Integration tier: a real schema (temp-db clone: ctm_sessions + startup_tasks + agent_sessions +
// the v2 conversation tables) and fixture JSONL files under os.tmpdir(). Fixture records are
// stamped with `sessionId` because inherited (parent-session) records must be ignored.
// No wall clock, no timers; a seeded PRNG drives the cases.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbModule = require('../db');
const tempDb = require('../tests/helpers/temp-db');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { ensureTranscriptTables, ingestJsonlFile, parseTranscriptTail } = require('../lib/transcript-store');

let priorV2Ingest;
test.before(() => {
  priorV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
});
test.after(() => {
  if (priorV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = priorV2Ingest;
});

// One real store per test: a cloned schema, its own fixture root, closed and removed on exit.
function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-agent-title-ingest-'));
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    const db = dbModule.getDb();
    const core = dbModule.getDomainDb('core');
    ensureTranscriptTables(db, { skipFtsBackfill: true });
    const projects = path.join(dir, 'claude-projects');
    fs.mkdirSync(projects, { recursive: true });
    return fn({ dir, db, core, projects });
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: the store may already be closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const projectDir = (projects) => {
  const dir = path.join(projects, '-tmp-project');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const records = (list) => `${list.map((record) => JSON.stringify(record)).join('\n')}\n`;
const userRecord = (agentId, text) => ({
  type: 'user', sessionId: agentId, timestamp: '2026-05-17T10:00:00.000Z', cwd: '/tmp/project',
  message: { role: 'user', content: [{ type: 'text', text }] },
});
const aiTitleRecord = (agentId, title) => ({ type: 'ai-title', sessionId: agentId, aiTitle: title });
const customTitleRecord = (agentId, title) => ({ type: 'custom-title', sessionId: agentId, customTitle: title });

function writeTranscript(projects, agentId, list) {
  const file = path.join(projectDir(projects), `${agentId}.jsonl`);
  fs.writeFileSync(file, records(list));
  return file;
}
function appendTranscript(file, list) {
  fs.appendFileSync(file, records(list));
}

// A CTM-claimed row: ctm_sessions + startup_tasks + the agent_sessions ownership link the ingest
// resolves the owner through (any agent id mapped here writes to this row).
function claim(core, { id, agentId, file, title = '', titleSource = '', titleStatus = '', titleStatusReason = '',
  userRenamed = 0, mirrorState = '', mirrorValue = '' }) {
  core.prepare(`INSERT INTO ctm_sessions (id, provider, title, title_source, title_status, title_status_reason,
      user_renamed, title_mirror_state, title_mirror_value) VALUES (?, 'claude', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, title, titleSource, titleStatus, titleStatusReason, userRenamed, mirrorState, mirrorValue);
  core.prepare('INSERT INTO startup_tasks (ctm_session_id, label) VALUES (?, ?)').run(id, title);
  core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path) VALUES (?, ?, ?)')
    .run(agentId, id, file);
}

const rowOf = (core, id) => core.prepare(
  'SELECT title, title_source, title_status, title_status_reason, title_updated_at, user_renamed FROM ctm_sessions WHERE id = ?',
).get(id);
const labelOf = (core, id) => core.prepare('SELECT label FROM startup_tasks WHERE ctm_session_id = ?').get(id)?.label;
const stateOf = (core, id) => core.prepare(
  'SELECT title_mirror_state, title_mirror_value FROM ctm_sessions WHERE id = ?',
).get(id);
const ingest = (db, core, file, agentId) => ingestJsonlFile(db, {
  filePath: file, agentSessionId: agentId, provider: 'claude', coreDb: core,
});

test('ai-title then custom-title are written at tier 2; the restore label is left to the publisher', () => {
  withStore(({ db, core, projects }) => {
    const agent = uuid(101);
    const file = writeTranscript(projects, agent, [userRecord(agent, 'first prompt'), aiTitleRecord(agent, 'Agent Title A')]);
    claim(core, { id: 'ctm-a', agentId: agent, file, title: 'Draft ct title', titleSource: 'ai_title', titleStatus: 'generated' });

    const first = ingest(db, core, file, agent);
    assert.deepEqual(first.titleApply, { applied: 'agent', title: 'Agent Title A', reason: 'provider_ai_title', reassert: false });
    assert.deepEqual(
      { ...rowOf(core, 'ctm-a'), title_updated_at: !!rowOf(core, 'ctm-a').title_updated_at },
      { title: 'Agent Title A', title_source: 'provider_title', title_status: 'imported',
        title_status_reason: 'provider_ai_title', title_updated_at: true, user_renamed: 0 },
    );
    // The restore label is the publisher's job (db.updateStartupTaskLabel carries the sync outbox row).
    assert.equal(labelOf(core, 'ctm-a'), 'Draft ct title', 'the db.js-free applier never writes startup_tasks');

    appendTranscript(file, [customTitleRecord(agent, 'Agent Title B')]);
    const second = ingest(db, core, file, agent);
    assert.equal(second.titleApply.applied, 'agent');
    assert.equal(second.titleApply.reason, 'provider_custom_title');
    assert.equal(rowOf(core, 'ctm-a').title, 'Agent Title B');
    assert.equal(rowOf(core, 'ctm-a').title_status_reason, 'provider_custom_title');
    assert.equal(labelOf(core, 'ctm-a'), 'Draft ct title');
  });
});

test('a custom-title equal to title_mirror_value is CTM\'s own echo, so the ai-title wins', () => {
  withStore(({ db, core, projects }) => {
    const agent = uuid(102);
    const file = writeTranscript(projects, agent, [
      userRecord(agent, 'first prompt'),
      customTitleRecord(agent, 'CTM Name'),
      aiTitleRecord(agent, 'Agent Ai Title C'),
    ]);
    claim(core, { id: 'ctm-echo', agentId: agent, file, mirrorState: 'mirrored', mirrorValue: 'CTM Name' });

    const result = ingest(db, core, file, agent);
    assert.equal(result.titleApply.applied, 'agent');
    assert.equal(result.titleApply.reason, 'provider_ai_title');
    assert.equal(rowOf(core, 'ctm-echo').title, 'Agent Ai Title C');
  });
});

test('a tier-1 row is never rewritten and never asks for a push', () => {
  withStore(({ db, core, projects }) => {
    const agent = uuid(103);
    const file = writeTranscript(projects, agent, [userRecord(agent, 'p'), customTitleRecord(agent, 'U')]);
    claim(core, { id: 'ctm-t1', agentId: agent, file, title: 'U', titleSource: 'user', titleStatus: 'named',
      userRenamed: 1, mirrorState: 'mirrored', mirrorValue: 'U' });

    const result = ingest(db, core, file, agent);
    assert.deepEqual(result.titleApply, { applied: 'none', reason: 'tier1', reassert: false });
    assert.equal(rowOf(core, 'ctm-t1').title, 'U');
    assert.equal(rowOf(core, 'ctm-t1').title_source, 'user');
    assert.equal(labelOf(core, 'ctm-t1'), 'U');
  });
});

test('title records inherited from a parent session file are ignored', () => {
  withStore(({ db, core, projects }) => {
    const parent = uuid(104);
    const child = uuid(105);
    writeTranscript(projects, parent, [userRecord(parent, 'parent prompt')]);
    const childFile = writeTranscript(projects, child, [
      userRecord(child, 'child prompt'),
      // Inherited prefix: the record belongs to the PARENT session id, and the parent's own file
      // exists on disk — shouldDropInheritedClaudeEntry drops it before any title is read.
      aiTitleRecord(parent, 'Parent Agent Title'),
      customTitleRecord(parent, 'Parent Custom Title'),
    ]);
    claim(core, { id: 'ctm-inherited', agentId: child, file: childFile });

    const result = ingest(db, core, childFile, child);
    assert.equal(result.agentTitleSignals, null);
    assert.equal(result.titleApply, undefined, 'inherited records never reach the applier');
    assert.equal(rowOf(core, 'ctm-inherited').title, '');
  });
});

test('a refused delta applies no title', () => {
  withStore(({ db, core, projects }) => {
    const agent = uuid(106);
    const file = writeTranscript(projects, agent, [userRecord(agent, 'p'), aiTitleRecord(agent, 'Delta Title')]);
    claim(core, { id: 'ctm-refused', agentId: agent, file });

    const delta = parseTranscriptTail({ filePath: file, provider: 'claude' });
    assert.deepEqual(delta.agentTitleSignals, { aiTitle: 'Delta Title' });
    const applied = ingestJsonlFile(db, {
      filePath: file, agentSessionId: agent, provider: 'claude', coreDb: core, preParsed: delta,
    });
    assert.equal(applied.titleApply.applied, 'agent');
    core.prepare("UPDATE ctm_sessions SET title='', title_source='', title_status='', title_status_reason='' WHERE id='ctm-refused'").run();

    // The same (now stale) pre-parsed delta is refused by the ingest cursor CAS — no writes, no title.
    const stale = ingestJsonlFile(db, {
      filePath: file, agentSessionId: agent, provider: 'claude', coreDb: core, preParsed: delta,
    });
    assert.equal(stale.refused, 'cursor-moved');
    assert.equal(stale.titleApply, undefined);
    assert.equal(rowOf(core, 'ctm-refused').title, '');
  });
});

test('tier-1 drift asks for one re-assert; convergence is quiet; an unmirrored row pushes once', () => {
  withStore(({ db, core, projects }) => {
    const drifted = uuid(107);
    const driftFile = writeTranscript(projects, drifted, [userRecord(drifted, 'p')]);
    claim(core, { id: 'ctm-drift', agentId: drifted, file: driftFile, title: 'U', titleSource: 'user',
      userRenamed: 1, mirrorState: 'mirrored', mirrorValue: 'U' });

    appendTranscript(driftFile, [customTitleRecord(drifted, 'M')]);
    const drift = ingest(db, core, driftFile, drifted);
    assert.deepEqual(drift.titleApply, { applied: 'none', reason: 'tier1_drift', reassert: true });
    assert.equal(stateOf(core, 'ctm-drift').title_mirror_state, 'drifted');
    assert.equal(rowOf(core, 'ctm-drift').title, 'U');

    // The push lands: the agent's next record equals the CTM name, so the observation is quiet.
    core.prepare("UPDATE ctm_sessions SET title_mirror_state='mirrored', title_mirror_value='U' WHERE id='ctm-drift'").run();
    appendTranscript(driftFile, [customTitleRecord(drifted, 'U'), aiTitleRecord(drifted, 'Some ai title')]);
    const converged = ingest(db, core, driftFile, drifted);
    assert.equal(converged.titleApply.reassert, false);
    assert.equal(converged.titleApply.applied, 'none');
    assert.equal(rowOf(core, 'ctm-drift').title, 'U', 'an ai-title is never drift');

    // A tier-1 row nobody has tried to mirror yet pushes on its FIRST observation.
    const fresh = uuid(108);
    const freshFile = writeTranscript(projects, fresh, [userRecord(fresh, 'p')]);
    claim(core, { id: 'ctm-unmirrored', agentId: fresh, file: freshFile, title: 'U', titleSource: 'user', userRenamed: 1 });
    appendTranscript(freshFile, [customTitleRecord(fresh, 'M')]);
    const first = ingest(db, core, freshFile, fresh);
    assert.deepEqual(first.titleApply, { applied: 'none', reason: 'tier1_unmirrored', reassert: true });
    assert.equal(stateOf(core, 'ctm-unmirrored').title_mirror_state, '', 'a never-attempted row is not labelled drifted');
    assert.equal(rowOf(core, 'ctm-unmirrored').title, 'U');
    core.prepare("UPDATE ctm_sessions SET title_mirror_state='mirrored', title_mirror_value='U' WHERE id='ctm-unmirrored'").run();
    appendTranscript(freshFile, [customTitleRecord(fresh, 'U')]);
    const next = ingest(db, core, freshFile, fresh);
    assert.equal(next.titleApply.reassert, false, 'the push landed — the agent echoes the CTM name');

    // A failed attempt already recorded AT this title is not re-driven from inbound: exit
    // and relink retry it, not the next transcript observation.
    core.prepare("UPDATE ctm_sessions SET title_mirror_state='failed', title_mirror_value='U' WHERE id='ctm-unmirrored'").run();
    appendTranscript(freshFile, [customTitleRecord(fresh, 'M2')]);
    const afterFailure = ingest(db, core, freshFile, fresh);
    assert.deepEqual(afterFailure.titleApply, { applied: 'none', reason: 'tier1_drift', reassert: false });
    assert.equal(rowOf(core, 'ctm-unmirrored').title, 'U');
  });
});

test('a stitched compaction continuation writes through to the row it is stitched to', () => {
  withStore(({ db, core, projects }) => {
    const predecessor = uuid(109);
    const continuation = uuid(110);
    writeTranscript(projects, predecessor, [userRecord(predecessor, 'old prompt')]);
    const continuationFile = writeTranscript(projects, continuation, [
      userRecord(continuation, 'continued prompt'),
      aiTitleRecord(continuation, 'Stitched Title Z'),
    ]);
    // The continuation's own agent id resolves to the SAME ctm row via agent_sessions.
    claim(core, { id: 'ctm-stitched', agentId: predecessor, file: path.join(projectDir(projects), `${predecessor}.jsonl`) });
    core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path) VALUES (?, ?, ?)')
      .run(continuation, 'ctm-stitched', continuationFile);

    const result = ingest(db, core, continuationFile, continuation);
    assert.equal(result.ctmSessionId, 'ctm-stitched');
    assert.equal(result.titleApply.applied, 'agent');
    assert.equal(rowOf(core, 'ctm-stitched').title, 'Stitched Title Z');
  });
});

test('a provider that does not read ai-titles is skipped (titleSpec.readsAiTitle guard)', () => {
  withStore(({ db, core, projects }) => {
    const agent = uuid(111);
    const file = writeTranscript(projects, agent, [userRecord(agent, 'p'), aiTitleRecord(agent, 'Codex style title')]);
    claim(core, { id: 'ctm-codex', agentId: agent, file });
    const result = ingestJsonlFile(db, {
      filePath: file, agentSessionId: agent, provider: 'codex', coreDb: core,
    });
    assert.equal(result.titleApply, undefined, 'codex rollout ingest does not apply agent titles (threads.name is owned elsewhere)');
    assert.equal(rowOf(core, 'ctm-codex').title, '');
  });
});

// The main-thread delta pipeline publishes the title the db-owner worker wrote.
// server.js's `_runTranscriptDeltaPipeline` is a real seam — the file is sliced and the function
// re-bound against spies, the same way conversation-store-v2.test.js drives the watcher handlers.
function deltaPipeline(deps) {
  const serverText = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const body = extractFunctionSource(serverText, '_runTranscriptDeltaPipeline').text;
  return new Function(...Object.keys(deps), `${body}\nreturn _runTranscriptDeltaPipeline;`)(...Object.values(deps));
}

function pipelineFixture(titleApply, { live = true } = {}) {
  const calls = { invalidated: 0, broadcasts: 0, mirror: [], coalesce: [], notified: 0, labels: [] };
  const liveSession = { id: 'ctm-live', title: 'Old title', _titleInfoCache: { cached: true }, clients: [] };
  const sessions = new Map(live ? [['ctm-live', liveSession]] : []);
  const run = deltaPipeline({
    sessions,
    _resolveOwnerCtmSessionId: () => 'ctm-live',
    transcriptDeltaPriority: () => 'background',
    _eventDeltaMaxBytes: 10 * 1024 * 1024,
    dbModule: { getDbPath: () => ':memory:', updateStartupTaskLabel: (id, label) => { calls.labels.push([id, label]); } },
    _detachOwnerMutation: (_label, operation) => operation(),
    _runReadPoolOp: async () => ({ delta: { noNewBytes: false } }),
    _runCtmDbWorkerOp: async () => ({ inserted: 2, sessionRowsInserted: 2, titleApply }),
    _notifyConversationUpdated: () => { calls.notified += 1; },
    _transcriptDeltaCoalescer: { request: (...args) => calls.coalesce.push(args) },
    requestTargetedConversationImport: async () => {},
    _invalidateTitleInfoCache: (session) => { calls.invalidated += 1; session._titleInfoCache = null; },
    broadcastSessionList: () => { calls.broadcasts += 1; },
    mirrorSessionTitle: async (options) => { calls.mirror.push(options); },
  });
  return { run, calls, liveSession, sessions };
}

test('a tier-2 apply updates liveSession.title + broadcasts; a drift asks for one re-assert', async () => {
  const publish = pipelineFixture({ applied: 'agent', title: 'Agent Title', reason: 'provider_ai_title', reassert: false });
  await publish.run('/tmp/one.jsonl', { sessionId: 'agent-1', provider: 'claude', reason: 'claude-file-change' });
  assert.equal(publish.liveSession.title, 'Agent Title');
  assert.equal(publish.liveSession._titleInfoCache, null);
  assert.equal(publish.calls.invalidated, 1);
  assert.equal(publish.calls.broadcasts, 1);
  assert.equal(publish.calls.mirror.length, 0);
  assert.deepEqual(publish.calls.labels, [['ctm-live', 'Agent Title']], 'the restore label moves through the outbox-aware op');

  const parked = pipelineFixture({ applied: 'agent', title: 'Agent Title', reason: 'provider_ai_title', reassert: false }, { live: false });
  await parked.run('/tmp/parked.jsonl', { sessionId: 'agent-1', provider: 'claude', reason: 'claude-file-change' });
  assert.equal(parked.calls.broadcasts, 1, 'a row with no live tab still reaches every list');
  assert.deepEqual(parked.calls.labels, [['ctm-live', 'Agent Title']]);

  const drift = pipelineFixture({ applied: 'none', reason: 'tier1_drift', reassert: true });
  await drift.run('/tmp/two.jsonl', { sessionId: 'agent-1', provider: 'claude', reason: 'claude-file-change' });
  assert.equal(drift.liveSession.title, 'Old title', 'a tier-1 row is never rewritten by an agent name');
  assert.equal(drift.calls.broadcasts, 0);
  assert.deepEqual(drift.calls.labels, []);
  assert.equal(drift.calls.mirror.length, 1);
  assert.equal(drift.calls.mirror[0].sessionId, 'ctm-live');
  assert.equal(drift.calls.mirror[0].force, true);
  assert.equal(drift.calls.mirror[0].db.getDbPath(), ':memory:');
});

// Interleave 200 records (ai-title / custom-title / user rename / tier-3
// write) in a pseudo-random order over 50 seeds. The final title must equal the oracle — last
// user rename if any, else the last custom-title unless it is CTM's own echo, else the last
// ai-title, else the tier-3 value — and no writer path may lift tier 3 to tier 1.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('the tier oracle holds under 200 interleaved records over 50 seeds', () => {
  withStore(({ db, core, projects }) => {
    for (let seed = 1; seed <= 50; seed += 1) {
      const rnd = mulberry32(seed);
      const id = `ctm-oracle-${seed}`;
      const agent = uuid(2000 + seed);
      const file = writeTranscript(projects, agent, [userRecord(agent, `prompt ${seed}`)]);
      claim(core, { id, agentId: agent, file });
      // Independent model of the precedence rules, advanced by the op that just ran — the row
      // under check is never read back to decide what the row should be.
      const model = { expected: '', renamed: 0, mirrorValue: '' };
      // One observation batch (a single record here) → the name the applier must land on:
      // tier 1 is frozen; otherwise a non-echo custom-title wins, else the ai-title, else nothing.
      const applyBatch = ({ custom = '', ai = '' }) => {
        if (model.renamed) return model.expected;
        const name = (custom && custom !== model.mirrorValue) ? custom : ai;
        if (!name || name === model.expected) return model.expected;
        return name;
      };
      const check = (step) => {
        const row = rowOf(core, id);
        assert.equal(row.title, model.expected, `seed ${seed} step ${step}: title`);
        assert.equal(row.user_renamed, model.renamed, `seed ${seed} step ${step}: tier-1 flag`);
        if (model.renamed) {
          assert.equal(row.title, model.mirrorValue, `seed ${seed} step ${step}: the pushed CTM name is the title`);
          assert.notEqual(row.title_source, 'provider_title', `seed ${seed} step ${step}: no ingest lifts a tier-1 row`);
        } else {
          assert.notEqual(row.title_source, 'user', `seed ${seed} step ${step}: no ingest invents a user rename`);
        }
      };
      for (let step = 0; step < 200; step += 1) {
        const roll = rnd();
        if (roll < 0.35) {
          const value = `ai ${seed}-${step}`;
          appendTranscript(file, [aiTitleRecord(agent, value)]);
          ingest(db, core, file, agent);
          model.expected = applyBatch({ ai: value });
        } else if (roll < 0.7) {
          const value = `custom ${seed}-${step}`;
          appendTranscript(file, [customTitleRecord(agent, value)]);
          ingest(db, core, file, agent);
          model.expected = applyBatch({ custom: value });
        } else if (roll < 0.85) {
          // The rename op (tier 1) — and CTM's outbound push of that name, which is what the
          // agent's own later custom-title record echoes.
          const value = `user ${seed}-${step}`;
          core.prepare(`UPDATE ctm_sessions SET title = ?, user_renamed = 1, title_source = 'user',
              title_status = 'named', title_status_reason = 'user', title_mirror_state = 'mirrored',
              title_mirror_value = ? WHERE id = ?`).run(value, value, id);
          model.renamed = 1;
          model.mirrorValue = value;
          model.expected = value;
        } else {
          const current = rowOf(core, id);
          if (!current.user_renamed && current.title_source !== 'provider_title') {
            const value = `tier3 ${seed}-${step}`;
            core.prepare(`UPDATE ctm_sessions SET title = ?, title_source = 'ai_title', title_status = 'generated',
                title_status_reason = 'ai_title' WHERE id = ?`).run(value, id);
            model.expected = value;
          }
        }
        check(step);
      }
    }
  });
});

// Alternate agent renames and CTM pushes over 100 steps with injected
// push failures. A push is only ever requested for a value that is NOT the CTM title, a
// successful push converges the agent (its next record equals the title), and a failed attempt
// leaves the row retryable — the last attempt's state is what decides.
test('drift convergence over 100 steps with injected push failures', () => {
  withStore(({ db, core, projects }) => {
    const agent = uuid(3001);
    const file = writeTranscript(projects, agent, [userRecord(agent, 'p')]);
    claim(core, { id: 'ctm-converge', agentId: agent, file, title: 'U', titleSource: 'user',
      titleStatus: 'named', userRenamed: 1, mirrorState: 'mirrored', mirrorValue: 'U' });

    const rnd = mulberry32(20261023);
    let pushes = 0; let succeeded = 0;
    for (let step = 0; step < 100; step += 1) {
      const driftedName = `drift ${step}`;
      appendTranscript(file, [customTitleRecord(agent, driftedName)]);
      const observed = ingest(db, core, file, agent);
      assert.equal(rowOf(core, 'ctm-converge').title, 'U', 'a user rename is never overwritten');
      if (!observed.titleApply.reassert) continue;
      pushes += 1;
      // A push is requested only for a value that differs from the CTM title.
      assert.notEqual(driftedName, rowOf(core, 'ctm-converge').title);
      if (rnd() < 0.7) {
        // The push landed: mirrorSessionTitle persists value=title, and the agent's next record
        // echoes the name CTM pushed (the laundered custom-title).
        succeeded += 1;
        core.prepare("UPDATE ctm_sessions SET title_mirror_state='mirrored', title_mirror_value='U' WHERE id='ctm-converge'").run();
        appendTranscript(file, [customTitleRecord(agent, 'U')]);
        const next = ingest(db, core, file, agent);
        assert.equal(next.titleApply.reassert, false, 'converged: no second push for the same observed value');
      } else {
        core.prepare("UPDATE ctm_sessions SET title_mirror_state='failed' WHERE id='ctm-converge'").run();
      }
    }
    assert.ok(pushes > 0 && succeeded > 0, `expected both outcomes (pushes=${pushes}, succeeded=${succeeded})`);
    assert.ok(pushes <= 101, 'never more pushes than observations');
    assert.equal(rowOf(core, 'ctm-converge').title_source, 'user');
  });
});
