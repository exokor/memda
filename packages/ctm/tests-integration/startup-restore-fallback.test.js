// Regression test for restart restore identity selection.
//
// Contract: startup_tasks is lifecycle state only. It may contain legacy
// agent_session_id/claude_session_id columns, but restore chooses the resumable
// provider-native ID from agent_sessions, which is the CTM↔agent mapping source
// of truth.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const { getResumeSpec } = require('../lib/session-history');
// The CTM project's own directory name (the tools checkout's spelling here, `packages/ctm` in the
// OSS export): the fixture below models the checkout a session was opened in, so its directory comes
// from the layout table, never from a spelled segment (tools/layout-literal-lint.js).
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
const {
  resolveCodexLinkRestoreArgs,
  resolveRestoreCwdFromAgentSession,
  resolveRestoreArgsFromAgentSessions,
} = require('../lib/session-restore');
const { claudeProjectDirForCwd } = require('../lib/resume-cwd');

function makeDb() {
  const d = new Database(':memory:');
  d.prepare(`CREATE TABLE ctm_sessions (
    id TEXT PRIMARY KEY,
    provider TEXT,
    project_path TEXT,
    cwd TEXT,
    title TEXT,
    created_at TEXT
  )`).run();
  d.prepare(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY,
    ctm_session_id TEXT,
    provider TEXT DEFAULT 'claude',
    provider_resume_id TEXT DEFAULT '',
    project_path TEXT DEFAULT '',
    jsonl_path TEXT DEFAULT '',
    file_size INTEGER DEFAULT 0,
    modified_at TEXT DEFAULT '',
    created_at TEXT DEFAULT '',
    updated_at TEXT DEFAULT '',
    slug TEXT DEFAULT ''
  )`).run();
  d.prepare(`CREATE TABLE startup_tasks (
    ctm_session_id TEXT PRIMARY KEY,
    cmd TEXT,
    args TEXT DEFAULT '[]',
    claude_session_id TEXT,
    agent_session_id TEXT,
    cwd TEXT,
    status TEXT DEFAULT 'running',
    created_at TEXT
  )`).run();
  return d;
}

function resolveRestoreArgs(db, task, fsExists = fs.existsSync) {
  const result = resolveRestoreArgsFromAgentSessions({
    db,
    task,
    fsExists,
    getResumeSpec,
    isKnownCodexThreadId: () => true,
  });
  return result.args;
}

test('legacy startup agent id alone is ignored; restore keeps original args', () => {
  const db = makeDb();
  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-1', cmd: 'claude', args: ['--some-flag'],
    claude_session_id: 'legacy-startup-only',
  });
  assert.deepStrictEqual(args, ['--some-flag']);
});

test('agent_sessions mapping drives Claude restore even when startup task has no agent id', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-'));
  const jsonl = path.join(tmp, 'agent-found.jsonl');
  fs.writeFileSync(jsonl, '{"type":"user"}\n');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size, modified_at)
               VALUES ('agent-found', 'ctm-2', ?, 1024, '2026-04-24T05:00:00Z')`).run(jsonl);

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-2', cmd: 'claude', args: [],
    claude_session_id: null,
  });
  assert.deepStrictEqual(args, ['--resume', 'agent-found']);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Claude restore cwd follows the transcript project path, not a stale nested startup cwd', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-cwd-'));
  const projectCwd = path.join(tmp, 'worktree');
  const staleNestedCwd = path.join(projectCwd, CTM_DIR);
  fs.mkdirSync(staleNestedCwd, { recursive: true });
  const projectDir = claudeProjectDirForCwd(projectCwd, { homeDir: tmp });
  const jsonl = path.join(projectDir, 'agent-found.jsonl');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(jsonl, '{"type":"user"}\n');

  const cwd = resolveRestoreCwdFromAgentSession({
    task: { ctm_session_id: 'ctm-2', cmd: 'claude', cwd: staleNestedCwd },
    row: {
      agent_session_id: 'agent-found',
      ctm_session_id: 'ctm-2',
      provider: 'claude',
      project_path: projectCwd,
      jsonl_path: jsonl,
    },
    agentType: 'claude',
    homeDir: tmp,
  });

  assert.strictEqual(cwd.changed, true);
  assert.strictEqual(cwd.cwd, projectCwd);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('agent_sessions mapping drives Codex restore with agent id', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-codex-'));
  const jsonl = path.join(tmp, 'rollout-thread-xyz.jsonl');
  fs.writeFileSync(jsonl, '{"type":"session_meta"}\n');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size, modified_at)
               VALUES ('codex-thread-xyz', 'ctm-codex', 'codex', ?, 1024, '2026-04-24T05:00:00Z')`).run(jsonl);

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-codex', cmd: 'codex', args: [],
    claude_session_id: null,
  });
  assert.deepStrictEqual(args, ['resume', 'codex-thread-xyz']);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Codex restore cwd follows agent_sessions project path, not stale startup worktree cwd', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-codex-cwd-'));
  const projectCwd = path.join(tmp, CTM_DIR);
  const staleWorktreeCwd = path.join(projectCwd, '.claude', 'worktrees', 'telemetry');
  const jsonl = path.join(tmp, 'rollout-thread-cwd.jsonl');
  fs.mkdirSync(staleWorktreeCwd, { recursive: true });
  fs.writeFileSync(jsonl, '{"type":"session_meta"}\n');

  const cwd = resolveRestoreCwdFromAgentSession({
    task: { ctm_session_id: 'ctm-codex-cwd', cmd: 'codex', cwd: staleWorktreeCwd },
    row: {
      agent_session_id: 'codex-thread-cwd',
      ctm_session_id: 'ctm-codex-cwd',
      provider: 'codex',
      project_path: projectCwd,
      jsonl_path: jsonl,
    },
    agentType: 'codex',
  });

  assert.strictEqual(cwd.changed, true);
  assert.strictEqual(cwd.cwd, projectCwd);
  assert.strictEqual(cwd.reason, 'agent_session_project_path');

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Codex restore uses provider_resume_id while keeping agent id tied to JSONL filename', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-codex-alias-'));
  const resumeThreadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
  const rolloutFileId = '5e552c6d-5e55-75de-8241-c386b08366a5';
  const jsonl = path.join(tmp, `rollout-2026-04-28T06-54-17-${rolloutFileId}.jsonl`);
  fs.writeFileSync(jsonl, '{"type":"session_meta"}\n');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
               VALUES (?, 'ctm-codex-alias', 'codex', ?, ?, 1024, '2026-04-24T05:00:00Z')`)
    .run(rolloutFileId, resumeThreadId, jsonl);

  const result = resolveRestoreArgsFromAgentSessions({
    db,
    task: { ctm_session_id: 'ctm-codex-alias', cmd: 'codex', args: [] },
    fsExists: fs.existsSync,
    getResumeSpec,
    isKnownCodexThreadId: (id) => id === resumeThreadId,
  });

  assert.deepStrictEqual(result.args, ['resume', resumeThreadId]);
  assert.strictEqual(result.agentSessionId, rolloutFileId);
  assert.strictEqual(result.resumeSessionId, resumeThreadId);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Codex restore ignores empty CTM self row and repairs bare CTM startup args from transcript row', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-codex-self-row-'));
  const ctmId = '5e55b237-5e55-4285-82fd-38d2c7fb404b';
  const codexThreadId = '5e55e1d7-5e55-710f-8959-5962e9ccdd42';
  const jsonl = path.join(tmp, `rollout-2026-05-17T22-19-17-${codexThreadId}.jsonl`);
  fs.writeFileSync(jsonl, '{"type":"session_meta"}\n');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
               VALUES (?, ?, 'codex', ?, ?, 1024, '2026-05-18T05:23:17Z')`)
    .run(codexThreadId, ctmId, codexThreadId, jsonl);
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
               VALUES (?, ?, 'codex', ?, '', 0, '')`)
    .run(ctmId, ctmId, ctmId);

  const result = resolveRestoreArgsFromAgentSessions({
    db,
    task: { ctm_session_id: ctmId, cmd: 'codex', args: [ctmId] },
    fsExists: fs.existsSync,
    getResumeSpec,
    isKnownCodexThreadId: (id) => id === codexThreadId,
  });

  assert.deepStrictEqual(result.args, ['resume', codexThreadId]);
  assert.strictEqual(result.source, 'agent_sessions');
  assert.strictEqual(result.agentSessionId, codexThreadId);
  assert.strictEqual(result.resumeSessionId, codexThreadId);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Codex restore ignores provider_resume_id claimed by another CTM tab', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-codex-stale-alias-'));
  const staleOtherTabId = '5e5533dc-5e55-70d8-8db4-874d4dbe089b';
  const ownRolloutId = '5e552d24-5e55-7740-8094-3570630a69cf';
  const ownJsonl = path.join(tmp, `rollout-2026-04-27T22-57-28-${ownRolloutId}.jsonl`);
  const otherJsonl = path.join(tmp, `rollout-2026-04-28T23-15-50-${staleOtherTabId}.jsonl`);
  fs.writeFileSync(ownJsonl, '{"type":"session_meta"}\n');
  fs.writeFileSync(otherJsonl, '{"type":"session_meta"}\n');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
               VALUES (?, 'ctm-own', 'codex', ?, ?, 1024, '2026-04-24T05:00:00Z')`)
    .run(ownRolloutId, staleOtherTabId, ownJsonl);
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size, modified_at)
               VALUES (?, 'ctm-other', 'codex', ?, 1024, '2026-04-24T05:00:00Z')`)
    .run(staleOtherTabId, otherJsonl);

  const result = resolveRestoreArgsFromAgentSessions({
    db,
    task: { ctm_session_id: 'ctm-own', cmd: 'codex', args: [] },
    fsExists: fs.existsSync,
    getResumeSpec,
    isKnownCodexThreadId: (id) => id === ownRolloutId || id === staleOtherTabId,
  });

  assert.deepStrictEqual(result.args, ['resume', ownRolloutId]);
  assert.strictEqual(result.agentSessionId, ownRolloutId);
  assert.strictEqual(result.resumeSessionId, ownRolloutId);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Codex restore skips stale alias row when provider_resume_id points at a sibling agent row', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-codex-sibling-alias-'));
  const aliasAgentId = '5e55bff4-5e55-7137-8664-dda53612768d';
  const canonicalAgentId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
  const aliasJsonl = path.join(tmp, `rollout-2026-04-28T09-17-32-${aliasAgentId}.jsonl`);
  const canonicalJsonl = path.join(tmp, `rollout-2026-05-04T10-48-20-${canonicalAgentId}.jsonl`);
  fs.writeFileSync(aliasJsonl, '{"type":"session_meta"}\n');
  fs.writeFileSync(canonicalJsonl, '{"type":"session_meta"}\n');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
               VALUES (?, 'ctm-codex-sibling', 'codex', ?, ?, 2048, '2026-05-09T03:57:14Z')`)
    .run(aliasAgentId, canonicalAgentId, aliasJsonl);
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, provider_resume_id, jsonl_path, file_size, modified_at)
               VALUES (?, 'ctm-codex-sibling', 'codex', ?, ?, 2048, '2026-05-06T22:34:58Z')`)
    .run(canonicalAgentId, canonicalAgentId, canonicalJsonl);

  const result = resolveRestoreArgsFromAgentSessions({
    db,
    task: { ctm_session_id: 'ctm-codex-sibling', cmd: 'codex', args: [] },
    fsExists: fs.existsSync,
    getResumeSpec,
    isKnownCodexThreadId: (id) => id === canonicalAgentId,
  });

  assert.deepStrictEqual(result.args, ['resume', canonicalAgentId]);
  assert.strictEqual(result.agentSessionId, canonicalAgentId);
  assert.strictEqual(result.resumeSessionId, canonicalAgentId);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Codex provider-store fallback resumes provider_resume_id, not JSONL filename id', () => {
  const resumeThreadId = '5e55111d-5e55-7311-8aff-93e3f0473052';
  const rolloutFileId = '5e552c6d-5e55-75de-8241-c386b08366a5';

  const result = resolveCodexLinkRestoreArgs({
    agentSessionId: rolloutFileId,
    providerResumeId: resumeThreadId,
  }, getResumeSpec);

  assert.deepStrictEqual(result.args, ['resume', resumeThreadId]);
  assert.strictEqual(result.agentSessionId, rolloutFileId);
  assert.strictEqual(result.resumeSessionId, resumeThreadId);
});

test('startup cached id does not beat a newer Claude agent_sessions row', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-'));
  const oldFile = path.join(tmp, 'old.jsonl'); fs.writeFileSync(oldFile, 'x');
  const newFile = path.join(tmp, 'new.jsonl'); fs.writeFileSync(newFile, 'y');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size, modified_at)
               VALUES ('agent-old', 'ctm-latest', ?, 500, '2026-04-20T10:00:00Z')`).run(oldFile);
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size, modified_at)
               VALUES ('agent-new', 'ctm-latest', ?, 500, '2026-04-24T10:00:00Z')`).run(newFile);

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-latest', cmd: 'claude', args: [],
    claude_session_id: 'agent-old',
    agent_session_id: 'agent-old',
  });
  assert.deepStrictEqual(args, ['--resume', 'agent-new']);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fallback rejected when JSONL file no longer on disk → default empty args', () => {
  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size)
               VALUES ('agent-gone', 'ctm-3', '/definitely/does/not/exist.jsonl', 1024)`).run();

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-3', cmd: 'claude', args: [],
    claude_session_id: null,
  });
  assert.deepStrictEqual(args, []);
});

test('fallback rejected when agent row has file_size=0 (stub/empty) → default empty args', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-'));
  const jsonl = path.join(tmp, 'stub.jsonl');
  fs.writeFileSync(jsonl, '');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size)
               VALUES ('agent-stub', 'ctm-4', ?, 0)`).run(jsonl);

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-4', cmd: 'claude', args: [],
    claude_session_id: null,
  });
  assert.deepStrictEqual(args, []);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('fallback picks most-recently-modified agent when multiple rows exist', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-'));
  const oldFile = path.join(tmp, 'old.jsonl');  fs.writeFileSync(oldFile, 'x');
  const newFile = path.join(tmp, 'new.jsonl');  fs.writeFileSync(newFile, 'y');

  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size, modified_at)
               VALUES ('agent-old', 'ctm-5', ?, 500, '2026-04-20T10:00:00Z')`).run(oldFile);
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size, modified_at)
               VALUES ('agent-new', 'ctm-5', ?, 500, '2026-04-24T10:00:00Z')`).run(newFile);

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-5', cmd: 'claude', args: [],
    claude_session_id: null,
  });
  assert.deepStrictEqual(args, ['--resume', 'agent-new']);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Gemini restore chooses latest mapped agent id without requiring JSONL file_size', () => {
  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, file_size, modified_at)
               VALUES ('gemini-old', 'ctm-gemini', 'gemini', 0, '2026-04-20T10:00:00Z')`).run();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, file_size, modified_at)
               VALUES ('gemini-new', 'ctm-gemini', 'gemini', 0, '2026-04-24T10:00:00Z')`).run();

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-gemini', cmd: 'gemini', args: [],
    agent_session_id: 'gemini-old',
  });
  assert.deepStrictEqual(args, ['--session', 'gemini-new']);
});

test('OpenCode restore targets the pinned ses_ id without requiring a JSONL transcript', () => {
  // OpenCode keeps history in its own SQLite db (file_size 0, no jsonl_path). Restart-restore must
  // still select the row and resume the exact session by its ses_… id (history replays in the TUI).
  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, file_size, modified_at)
               VALUES ('ses_abc123', 'ctm-oc', 'opencode', 0, '2026-04-24T10:00:00Z')`).run();

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-oc', cmd: 'opencode', args: [],
    agent_session_id: 'ses_abc123',
  });
  assert.deepStrictEqual(args, ['--session', 'ses_abc123']);
});

test('OpenCode restore falls back to --continue when only a non-ses_ id is mapped', () => {
  // When the conversation importer has not yet resolved the real ses_… id, the only mapped id is the
  // CTM tab UUID; restore must still resume (continue the last session in cwd) rather than start fresh.
  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, file_size, modified_at)
               VALUES ('5e55d1c0-5e55-49a8-8498-5fd500a89525', 'ctm-oc2', 'opencode', 0, '2026-04-24T10:00:00Z')`).run();

  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-oc2', cmd: 'opencode', args: [],
    agent_session_id: '5e55d1c0-5e55-49a8-8498-5fd500a89525',
  });
  assert.deepStrictEqual(args, ['--continue']);
});

test('non-claude cmd is not affected by fallback', () => {
  const db = makeDb();
  db.prepare(`INSERT INTO agent_sessions (agent_session_id, ctm_session_id, file_size)
               VALUES ('unrelated', 'ctm-6', 1024)`).run();
  const args = resolveRestoreArgs(db, {
    ctm_session_id: 'ctm-6', cmd: 'bash', args: ['-l'],
    claude_session_id: null,
  });
  assert.deepStrictEqual(args, ['-l']);
});
