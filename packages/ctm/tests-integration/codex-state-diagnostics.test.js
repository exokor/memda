'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const {
  checkCodexStateIntegrity,
  getCodexStateThreadById,
  repairCodexStateThreadRollout,
  inspectCodexStateThreadRollout,
} = require('../lib/session-history');

function writeRollout(filePath, id, cwd, firstUser = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rows = [JSON.stringify({
    type: 'session_meta',
    payload: {
      id,
      timestamp: '2026-05-04T10:48:20.185Z',
      cwd,
      model: 'gpt-5.5',
      model_provider: 'openai',
      source: 'cli',
      cli_version: '0.128.0',
      git_branch: 'main',
    },
  })];
  if (firstUser) {
    rows.push(JSON.stringify({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: firstUser }],
      },
    }));
  }
  fs.writeFileSync(filePath, rows.join('\n') + '\n');
}

function makeStateDb(homeDir, rows) {
  const codexDir = path.join(homeDir, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  const db = new Database(path.join(codexDir, 'state_5.sqlite'));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      sandbox_policy TEXT NOT NULL DEFAULT '',
      approval_mode TEXT NOT NULL DEFAULT '',
      first_user_message TEXT NOT NULL DEFAULT '',
      model TEXT,
      git_branch TEXT,
      updated_at_ms INTEGER
    )
  `);
  const insert = db.prepare(`
    INSERT INTO threads (
      id, rollout_path, created_at, updated_at, source, model_provider,
      cwd, title, sandbox_policy, approval_mode, first_user_message, model, git_branch
    ) VALUES (?, ?, ?, ?, 'codex_rollout', 'openai', ?, ?, '', '', ?, 'gpt-5.5', 'main')
  `);
  for (const row of rows) {
    insert.run(row.id, row.rolloutPath, 1777916900, 1777916900, row.cwd, row.title || '', row.title || '');
  }
  db.close();
}

test('detects Codex state row mismatch without mutating provider state', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-diagnostic-'));
  try {
    const targetId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
    const staleId = '5e55bff4-5e55-7137-8664-dda53612768d';
    const targetPath = path.join(tmp, '.codex', 'sessions', '2026', '05', '04', `rollout-2026-05-04T10-48-20-${targetId}.jsonl`);
    const stalePath = path.join(tmp, '.codex', 'sessions', '2026', '04', '28', `rollout-2026-04-28T09-17-32-${staleId}.jsonl`);
    writeRollout(targetPath, targetId, '/repo/worktree');
    writeRollout(stalePath, staleId, '/repo/root');
    makeStateDb(tmp, [{
      id: targetId,
      rolloutPath: stalePath,
      cwd: '/repo/root',
      title: 'stale thread',
    }]);

    const result = inspectCodexStateThreadRollout(targetId, targetPath, { homeDir: tmp });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.mismatch, true);
    assert.strictEqual(result.reason, 'state_rollout_mismatch');
    assert.strictEqual(result.stateRolloutId, staleId);
    assert.strictEqual(result.expectedRolloutId, targetId);
    const row = getCodexStateThreadById(targetId, tmp);
    assert.strictEqual(row.rollout_path, stalePath);
    assert.strictEqual(row.cwd, '/repo/root');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repairs Codex state row mismatch to the rollout identified by full UUID', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-repair-'));
  try {
    const targetId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
    const staleId = '5e55bff4-5e55-7137-8664-dda53612768d';
    const targetPath = path.join(tmp, '.codex', 'sessions', '2026', '05', '04', `rollout-2026-05-04T10-48-20-${targetId}.jsonl`);
    const stalePath = path.join(tmp, '.codex', 'sessions', '2026', '04', '28', `rollout-2026-04-28T09-17-32-${staleId}.jsonl`);
    writeRollout(targetPath, targetId, '/repo/worktree', 'repair this exact codex session');
    writeRollout(stalePath, staleId, '/repo/root', 'this is the wrong codex session');
    makeStateDb(tmp, [{
      id: targetId,
      rolloutPath: stalePath,
      cwd: '/repo/root',
      title: 'stale thread',
    }]);

    const before = inspectCodexStateThreadRollout(targetId, targetPath, { homeDir: tmp });
    assert.strictEqual(before.mismatch, true);
    assert.deepStrictEqual(checkCodexStateIntegrity(tmp), { ok: true, reason: 'ok', messages: ['ok'] });

    const repair = repairCodexStateThreadRollout(targetId, targetPath, { homeDir: tmp });

    assert.strictEqual(repair.ok, true);
    assert.strictEqual(repair.repaired, true);
    assert.strictEqual(repair.repairAction, 'updated');
    assert.strictEqual(repair.previousStateRolloutId, staleId);
    const row = getCodexStateThreadById(targetId, tmp);
    assert.strictEqual(row.rollout_path, targetPath);
    assert.strictEqual(row.cwd, '/repo/worktree');
    assert.strictEqual(row.title, 'repair this exact codex session');
    assert.strictEqual(row.first_user_message, 'repair this exact codex session');
    assert.strictEqual(row.model_provider, 'openai');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('refuses Codex state repair when the state DB is not healthy', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-corrupt-'));
  try {
    const targetId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
    const targetPath = path.join(tmp, '.codex', 'sessions', '2026', '05', '04', `rollout-2026-05-04T10-48-20-${targetId}.jsonl`);
    writeRollout(targetPath, targetId, '/repo/worktree', 'do not repair corrupt state');
    fs.mkdirSync(path.join(tmp, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(tmp, '.codex', 'state_5.sqlite'), 'not a sqlite database');

    const integrity = checkCodexStateIntegrity(tmp);
    assert.strictEqual(integrity.ok, false);

    const repair = repairCodexStateThreadRollout(targetId, targetPath, { homeDir: tmp });
    assert.strictEqual(repair.ok, false);
    assert.strictEqual(repair.repaired, false);
    assert.strictEqual(repair.blocked, false);
    assert.strictEqual(repair.repairAttempted, false);
    assert.strictEqual(repair.repairReason, integrity.reason);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejects expected rollout paths whose filename id differs from the resume id', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-invalid-'));
  try {
    const targetId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
    const otherId = '5e55bff4-5e55-7137-8664-dda53612768d';
    const otherPath = path.join(tmp, '.codex', 'sessions', '2026', '04', '28', `rollout-2026-04-28T09-17-32-${otherId}.jsonl`);
    writeRollout(otherPath, otherId, '/repo/root');
    makeStateDb(tmp, [{
      id: targetId,
      rolloutPath: otherPath,
      cwd: '/repo/root',
      title: 'stale thread',
    }]);

    const result = inspectCodexStateThreadRollout(targetId, otherPath, { homeDir: tmp });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.mismatch, false);
    assert.strictEqual(result.reason, 'expected_rollout_filename_mismatch');
    const row = getCodexStateThreadById(targetId, tmp);
    assert.strictEqual(row.rollout_path, otherPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('repairs a healthy Codex state rollout alias before resume', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-repair-'));
  try {
    const targetId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
    const staleId = '5e55bff4-5e55-7137-8664-dda53612768d';
    const targetPath = path.join(tmp, '.codex', 'sessions', '2026', '05', '04', `rollout-2026-05-04T10-48-20-${targetId}.jsonl`);
    const stalePath = path.join(tmp, '.codex', 'sessions', '2026', '04', '28', `rollout-2026-04-28T09-17-32-${staleId}.jsonl`);
    writeRollout(targetPath, targetId, '/repo/worktree');
    writeRollout(stalePath, staleId, '/repo/root');
    makeStateDb(tmp, [{
      id: targetId,
      rolloutPath: stalePath,
      cwd: '/repo/root',
      title: 'stale thread',
    }]);

    const result = repairCodexStateThreadRollout(targetId, targetPath, { homeDir: tmp });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.repaired, true);
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.reason, 'state_rollout_repaired');
    assert.strictEqual(result.previousStateRolloutPath, stalePath);
    assert.ok(result.backupPath.endsWith('.bak'));
    assert.ok(fs.existsSync(result.backupPath));
    const row = getCodexStateThreadById(targetId, tmp);
    assert.strictEqual(row.rollout_path, targetPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('normal resume diagnostics do not mutate provider state when repair is disabled', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-diagnostic-no-repair-'));
  try {
    const targetId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
    const staleId = '5e55bff4-5e55-7137-8664-dda53612768d';
    const targetPath = path.join(tmp, '.codex', 'sessions', '2026', '05', '04', `rollout-2026-05-04T10-48-20-${targetId}.jsonl`);
    const stalePath = path.join(tmp, '.codex', 'sessions', '2026', '04', '28', `rollout-2026-04-28T09-17-32-${staleId}.jsonl`);
    writeRollout(targetPath, targetId, '/repo/worktree');
    writeRollout(stalePath, staleId, '/repo/root');
    makeStateDb(tmp, [{
      id: targetId,
      rolloutPath: stalePath,
      cwd: '/repo/root',
      title: 'stale thread',
    }]);

    const result = repairCodexStateThreadRollout(targetId, targetPath, { homeDir: tmp, repair: false });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.repaired, false);
    assert.strictEqual(result.blocked, false);
    assert.strictEqual(result.repairAttempted, false);
    assert.strictEqual(result.reason, 'state_rollout_mismatch');
    const row = getCodexStateThreadById(targetId, tmp);
    assert.strictEqual(row.rollout_path, stalePath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('does not block resume when Codex state db is unreadable', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-state-corrupt-'));
  try {
    const targetId = '5e552f38-5e55-7d68-8eb5-20847387c81d';
    const targetPath = path.join(tmp, '.codex', 'sessions', '2026', '05', '04', `rollout-2026-05-04T10-48-20-${targetId}.jsonl`);
    writeRollout(targetPath, targetId, '/repo/worktree');
    fs.writeFileSync(path.join(tmp, '.codex', 'state_5.sqlite'), 'not sqlite');

    const result = repairCodexStateThreadRollout(targetId, targetPath, { homeDir: tmp });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.repaired, false);
    // DB unreadable means CTM cannot verify provider state. Codex owns its
    // state/repair flow, so CTM must warn but still allow `codex resume`.
    assert.strictEqual(result.blocked, false);
    assert.match(result.reason, /^state_db_/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
