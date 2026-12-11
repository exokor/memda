'use strict';

// The one owner-voice test fixture.
//
// The correction-proof cases moved out of tests-integration/owner-voice.test.js into
// tests-integration/owner-voice-correction-proof.test.js when a staged merge pushed that file past the
// 1500-line entry cap. Both files need the SAME data dir / brain handle, the same pack-and-recall module
// handles, and the same `commitProvedOwnerPrompt` custody builder, so all of it lives here and both
// require it: nothing is duplicated, and the custody proof stays built through the REAL
// binder/trusted-projection chain rather than a literal `proved` JSON blob.
//
// The live-data guard is in `setup()` below: the fixture always creates and owns its own temp data dir
// (an inherited MEMDA_DATA_DIR is never adopted), and the dir it creates
// still goes through `assertDisposableDataDir`. Nothing here reads or writes process.env at module load (test hygiene):
// the env is touched inside setup()/teardown() only, and the brain module -- which captures its data dir
// at load -- is required from setup(), after the env points at this file's temp data dir.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

const { cloneDb, assertDisposableDataDir } = require('../../tests/helpers/temp-brain-db');

const BRAIN_FILENAME = 'memda-brain.db';
const NOW_MS = Date.parse('2026-11-11T12:00:00.000Z');
const CORRECTION = 'my write-up is too corporate. rewrite it.';
// The label on the closing assistant turn of the custody window `commitProvedOwnerPrompt` builds:
// `bindPromptOrigins` refuses a prompt with no valid assistant record at or after its end.
const CUSTODY_ANSWER = 'acknowledged';
// The transport labels CTM's automatic hook and a direct caller carry (lib/mcp-usage-dispatch.js).
const AUTOMATIC = { memoryTelemetry: { client: 'claude', surface: 'automatic' } };
const EXPLICIT = { memoryTelemetry: { client: 'claude', surface: 'explicit' } };

// One fixture per test FILE: node:test hooks bind to the file that registers them, so each file calls
// this once at top level, wires the returned object into its own before()/after(), and reads the live
// handles (brain, writingTools, freshBrainDb, ...) from it after setup().
function createOwnerVoiceFixture() {
  const fixture = {
    BRAIN_FILENAME,
    dataDir: null,
    ownsDataDir: false,
    brain: null,
    mcpServer: null,
    acceptedFinals: null,
    writingTools: null,
    agentMemoryTools: null,
    jobKind: null,
    briefing: null,
  };
  let prevDataDir = null;
  let prevWorkerFlag = null;
  let custodySeq = 0;

  fixture.setup = () => {
    prevDataDir = process.env.MEMDA_DATA_DIR;
    // The fixture ALWAYS owns dataDir: a fresh mkdtemp
    // dir, never the inherited one (under a raw `node --test` from an agent shell that is the live
    // brain's dir, and this fixture deletes brain files). assertDisposableDataDir stays as defence in depth.
    fixture.dataDir = assertDisposableDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-voice-')));
    fixture.ownsDataDir = true;
    process.env.MEMDA_DATA_DIR = fixture.dataDir;
    fs.mkdirSync(fixture.dataDir, { recursive: true });
    // Worker offload off: the dispatch leg must run the local handler. The pool requires the
    // `memda-daemon` role (mcp-server.js canOffloadMcpLookupToWorker), which tests never set — the
    // explicit flag keeps that true even if the runner ever did.
    prevWorkerFlag = process.env.MEMDA_MCP_LOOKUP_WORKER;
    process.env.MEMDA_MCP_LOOKUP_WORKER = '0';
    // brain.js captures its data dir / DEFAULT_DB_PATH at module load, so every module below is
    // required HERE — after the env points at this file's temp data dir.
    // tests/helpers/temp-brain-db (required above) loads brain.js, which binds DATA_DIR/DEFAULT_DB_PATH
    // at load -- under the runner's env. Evict it so the require below binds to this fixture's own dir.
    delete require.cache[require.resolve('../../brain')];
    fixture.brain = require('../../brain');
    fixture.mcpServer = require('../../mcp-server');
    fixture.acceptedFinals = require('../../memory/accepted-finals');
    fixture.writingTools = require('../../memory/writing-pack');
    fixture.agentMemoryTools = require('../../lib/agent-memory-tools');
    fixture.jobKind = require('@memda/shared/job-kind');
    fixture.briefing = require('../../context/agent-memory-briefing');
  };

  fixture.teardown = () => {
    try { fixture.brain?.closeDb(true); } catch { /* expected: a setup failure may leave the handle already closed */ }
    if (prevDataDir === undefined) delete process.env.MEMDA_DATA_DIR; else process.env.MEMDA_DATA_DIR = prevDataDir;
    if (prevWorkerFlag === undefined) delete process.env.MEMDA_MCP_LOOKUP_WORKER; else process.env.MEMDA_MCP_LOOKUP_WORKER = prevWorkerFlag;
    if (fixture.ownsDataDir) fs.rmSync(fixture.dataDir, { recursive: true, force: true });
  };

  // A migrated brain at the path brain.js will open, with the AI-shingle cache dropped.
  fixture.freshBrainDb = () => {
    fixture.brain.closeDb(true);
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(path.join(fixture.dataDir, `${BRAIN_FILENAME}${suffix}`), { force: true });
    }
    require('../../lib/ai-shingle-index')._resetAiShingleIndexCacheForTests();
    return cloneDb(fixture.dataDir, { name: BRAIN_FILENAME, brainModule: fixture.brain });
  };

  fixture.ruleRows = () => fixture.brain.getDb()
    .prepare("SELECT id, content, metadata FROM memories WHERE memory_type = 'writing_rule'").all();

  fixture.recallDeps = () => ({
    ctmContextClient: {
      agentMemoryScope: async (session) => ({ ok: true, session_id: session, provider_session_id: `${session}-prov`, repository_id: '/repo/w', process_generation: 7, client: 'claude' }),
    },
    recall: { recallAgentMemory: async () => ({ status: 'empty', notes: [] }) },
    briefing: fixture.briefing,
    brainWrite: async () => ({ ok: true, changed: false, status: 'active' }),
    writingPack: fixture.writingTools,
  });

  fixture.correctionArgs = () => ({
    query: CORRECTION, parent_agent_session_id: 'sess-w7', job_kind: fixture.jobKind.classifyJobKind(CORRECTION),
  });

  // The RETAINED source that can turn an automatically captured candidate into a verified rule
  // is the CTM turn's OWN custody-bearing projection row — NOT an unscoped primary `user_message`. It
  // is built here through the REAL binder/trusted-projection chain the production ingest uses
  // (`computeAuthorityRevision` -> `bindPromptOrigins` -> `splitTrustedProjectionPage` ->
  // `commitConversationProjectionV2`), so no literal `proved` JSON and no re-implementation of the
  // authority rule exists in these files. `bindPromptOrigins` refuses a prompt with no valid assistant
  // record at or after its end (`window_unclosed`), so the window carries the closing
  // `assistant_final` turn.
  fixture.commitProvedOwnerPrompt = (sessionId, text) => {
    const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
    const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
    const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
    const { commitConversationProjectionV2 } = require('../../memory/conversation-projection-v2');
    const { splitTrustedProjectionPage } = require('../../memory/conversation-projection-custody');

    custodySeq += 1;
    const sourceId = `src-w7-${custodySeq}`;
    const fingerprint = 'd'.repeat(64);
    const start = 100 + custodySeq * 5000;
    const end = start + text.length;
    const answerEnd = end + CUSTODY_ANSWER.length;
    const key = `w7-prompt-${custodySeq}`;
    const origin = {
      origin_id: `w7-origin-${custodySeq}`, ctm_session_id: sessionId, provider_session_id: `${sessionId}-prov`,
      process_generation: 7, actor: 'owner', source: 'owner_ui', submission_id: null,
      text_sha256: sourceTextSha256(text),
      source_cursor: encodeSourceFence({ v: 1, unit: 'byte', source_id: sourceId, source_fingerprint: fingerprint, position: start }),
      coverage_epoch: `epoch-w7-${custodySeq}`,
      source_repository_id: null, source_memory_repository_id: null, matched_stable_key: null, created_at_ms: 7,
    };
    origin.authority_revision = computeAuthorityRevision(origin);
    const bound = bindPromptOrigins({
      items: [
        { stable_key: key, kind: 'user_prompt', text, source_position_start: start, source_position_end: end },
        {
          stable_key: `${key}-answer`, kind: 'assistant_final', text: CUSTODY_ANSWER,
          source_position_start: end, source_position_end: answerEnd,
        },
      ],
      origins: [origin],
      window_complete: true, window_start: 0, window_end: answerEnd, position_unit: 'byte',
      source_id: sourceId, source_fingerprint: fingerprint,
      ctm_session_id: sessionId, provider_session_id: `${sessionId}-prov`,
    });
    assert.equal(bound.state, 'ok', `the custody window was refused: ${bound.reason}`);
    const item = {
      stableKey: key, sessionId, turnId: `turn-${key}`, kind: 'user_prompt', text, provenance: 'human',
      provider: 'claude', model: null, createdAtMs: NOW_MS, positionKey: String(custodySeq).padStart(20, '0'),
    };
    commitConversationProjectionV2(fixture.brain.getDb(), [item], {
      trustedProjectionBindings: splitTrustedProjectionPage(
        [{ ...item, authority: bound.entries.get(key).authority_json }], { originSchema: 1 },
      ).bindings,
    });
  };

  return fixture;
}

module.exports = {
  createOwnerVoiceFixture, BRAIN_FILENAME, NOW_MS, CORRECTION, CUSTODY_ANSWER, AUTOMATIC, EXPLICIT,
};
