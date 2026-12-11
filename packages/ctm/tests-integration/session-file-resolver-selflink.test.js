// Regression test for codex-resume-identity self-link: a Codex thread whose
// agent_sessions row is SELF-LINKED (ctm_session_id === agent_session_id, the shape
// standalone-rollout import leaves behind) must not be treated as "owned by another
// CTM session" when a real tab's boot-restore asks resolveSessionFiles() to find it.
// lib/session-file-resolver.js:229-276 used to block on any claimedOwner !== requester;
// it now delegates to lib/codex-thread-ownership.js's classifyCodexThreadOwner(), which
// distinguishes a reclaimable self-link from a real foreign owner.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const tempDb = require('../tests/helpers/temp-db');

function isoNoMillis(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function rolloutTimestampParts(date) {
  // rollout-YYYY-MM-DDTHH-MM-SS-<id>.jsonl, per the live Codex naming convention.
  const pad = (n) => String(n).padStart(2, '0');
  return {
    day: [String(date.getUTCFullYear()), pad(date.getUTCMonth() + 1), pad(date.getUTCDate())],
    stamp: `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T`
      + `${pad(date.getUTCHours())}-${pad(date.getUTCMinutes())}-${pad(date.getUTCSeconds())}`,
  };
}

function writeRollout({ codexHome, threadId, cwd, timestamp }) {
  const { day, stamp } = rolloutTimestampParts(timestamp);
  const dir = path.join(codexHome, 'sessions', ...day);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-${stamp}-${threadId}.jsonl`);
  const iso = isoNoMillis(timestamp);
  fs.writeFileSync(filePath, [
    JSON.stringify({
      timestamp: iso,
      type: 'session_meta',
      payload: { id: threadId, timestamp: iso, cwd },
    }),
    JSON.stringify({
      timestamp: iso,
      type: 'event_msg',
      payload: { type: 'user_message', message: 'imported standalone rollout prompt' },
    }),
  ].join('\n') + '\n');
  return filePath;
}

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-selflink-data-'));
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-selflink-codex-home-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-selflink-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-selflink-cwd-'));
  process.env.CTM_DATA_DIR = dataDir;
  process.env.CODEX_HOME = codexHome;
  delete require.cache[require.resolve('../db.js')];
  const db = require('../db.js');
  tempDb.cloneDb(dataDir, { dbModule: db });
  return { dataDir, codexHome, homeDir, cwd, db };
}

function teardown({ dataDir, codexHome, homeDir, cwd, db }) {
  try { db.closeDb(); } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(codexHome, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
  delete process.env.CTM_DATA_DIR;
  delete process.env.CODEX_HOME;
}

test('a self-linked codex thread with no real owner tab is reclaimable, not blocked', async () => {
  const ctx = setup();
  const { db, codexHome, homeDir, cwd } = ctx;
  try {
    delete require.cache[require.resolve('../lib/session-file-resolver')];
    const { resolveSessionFiles } = require('../lib/session-file-resolver');

    const threadA = 'A0000000-0000-4000-8000-00000000000A';
    const now = new Date();
    const rolloutPath = writeRollout({ codexHome, threadId: threadA, cwd, timestamp: now });

    // Real tab T: a ctm_sessions row + a startup_tasks row (cmd 'codex'), no agent link yet.
    db.upsertSession('tab-t-0000-0000-0000-000000000001', {
      provider: 'codex',
      cwd,
      projectPath: cwd,
      title: 'Tab T',
    });
    db.addStartupTask('tab-t-0000-0000-0000-000000000001', 'Tab T', 'codex', [], cwd, null, 'pty', null);

    // Standalone-import self-link: agent_sessions row A points ctm_session_id back at A itself
    // (a shadow ctm_sessions row A is created as a side effect of upsertSession), no startup task for A.
    db.upsertSession(threadA, {
      agentSessionId: threadA,
      provider: 'codex',
      cwd,
      projectPath: cwd,
      jsonlPath: rolloutPath,
      title: 'standalone import',
    });

    const resolved = await resolveSessionFiles({
      db: db.getDomainDb('core'),
      sessionId: 'tab-t-0000-0000-0000-000000000001',
      homeDir,
      resolveCodexLink: true,
      liveCtmSessionIds: ['tab-t-0000-0000-0000-000000000001'],
    });

    assert.notStrictEqual(resolved.recoveredCodex, null, 'expected a recoveredCodex result');
    assert.notStrictEqual(resolved.recoveredCodex.blocked, true, 'a reclaimable self-link must not block restore');
    assert.strictEqual(resolved.recoveredCodex.agentSessionId, threadA);
    assert.strictEqual(resolved.recoveredCodex.reclaim, true);
    assert.ok(resolved.recoveredCodex.rolloutPath, 'expected rolloutPath to be set');
    assert.strictEqual(resolved.recoveredCodex.historyMode, 'legacy');
    assert.strictEqual(resolved.recoveredCodex.metadataPresent, true);
    assert.strictEqual(resolved.recoveredCodex.mtimeMs, fs.statSync(rolloutPath).mtimeMs);
    assert.strictEqual(resolved.recoveredCodex.ownerCtmSessionId, '', 'legacy reclaim admission stays falsy');
    assert.strictEqual(resolved.recoveredCodex.directResumeCandidate, null);
    const withLiveIdentity = await resolveSessionFiles({
      db: db.getDomainDb('core'), sessionId: 'tab-t-0000-0000-0000-000000000001', homeDir,
      resolveCodexLink: true, sessionHint: { provider: 'codex', agentSessionId: threadA },
      liveCtmSessionIds: ['tab-t-0000-0000-0000-000000000001'],
    });
    assert.strictEqual(withLiveIdentity.recoveredCodex.directResumeCandidate.rolloutPath, rolloutPath);
    assert.strictEqual(withLiveIdentity.recoveredCodex.directResumeCandidate.ownership.state, 'self_linked');
    assert.strictEqual(withLiveIdentity.recoveredCodex.ownerCtmSessionId, '');
  } finally {
    teardown(ctx);
  }
});

test('a codex thread genuinely owned by a second live tab is blocked', async () => {
  const ctx = setup();
  const { db, codexHome, homeDir, cwd } = ctx;
  try {
    delete require.cache[require.resolve('../lib/session-file-resolver')];
    const { resolveSessionFiles } = require('../lib/session-file-resolver');

    const threadA = 'A0000000-0000-4000-8000-00000000000B';
    const now = new Date();
    const rolloutPath = writeRollout({ codexHome, threadId: threadA, cwd, timestamp: now });

    db.upsertSession('tab-t-0000-0000-0000-000000000002', {
      provider: 'codex', cwd, projectPath: cwd, title: 'Tab T',
    });
    db.addStartupTask('tab-t-0000-0000-0000-000000000002', 'Tab T', 'codex', [], cwd, null, 'pty', null);

    // A real second tab T2 owns the thread (a genuine, non-self-link claim).
    db.upsertSession('tab-t2-0000-0000-0000-00000000000', {
      provider: 'codex', cwd, projectPath: cwd, title: 'Tab T2',
    });
    db.addStartupTask('tab-t2-0000-0000-0000-00000000000', 'Tab T2', 'codex', [], cwd, null, 'pty', null);
    db.upsertSession('tab-t2-0000-0000-0000-00000000000', {
      agentSessionId: threadA, provider: 'codex', cwd, projectPath: cwd, jsonlPath: rolloutPath,
    });

    const resolved = await resolveSessionFiles({
      db: db.getDomainDb('core'),
      sessionId: 'tab-t-0000-0000-0000-000000000002',
      homeDir,
      resolveCodexLink: true,
      liveCtmSessionIds: ['tab-t-0000-0000-0000-000000000002', 'tab-t2-0000-0000-0000-00000000000'],
    });

    assert.strictEqual(resolved.recoveredCodex.blocked, true);
    assert.strictEqual(resolved.recoveredCodex.reason, 'agent-owned-by-other-ctm');
    assert.strictEqual(resolved.recoveredCodex.ownerCtmSessionId, 'tab-t2-0000-0000-0000-00000000000');
  } finally {
    teardown(ctx);
  }
});

test('a self-linked codex thread that itself has a startup task (a live orphaned tab) is blocked', async () => {
  const ctx = setup();
  const { db, codexHome, homeDir, cwd } = ctx;
  try {
    delete require.cache[require.resolve('../lib/session-file-resolver')];
    const { resolveSessionFiles } = require('../lib/session-file-resolver');

    const threadA = 'A0000000-0000-4000-8000-00000000000C';
    const now = new Date();
    const rolloutPath = writeRollout({ codexHome, threadId: threadA, cwd, timestamp: now });

    db.upsertSession('tab-t-0000-0000-0000-000000000003', {
      provider: 'codex', cwd, projectPath: cwd, title: 'Tab T',
    });
    db.addStartupTask('tab-t-0000-0000-0000-000000000003', 'Tab T', 'codex', [], cwd, null, 'pty', null);

    // Self-linked, but A itself ALSO has a startup_tasks row — a live orphaned tab, not
    // a dead standalone-import stub. Reclaiming it would steal a real tab's identity.
    db.upsertSession(threadA, {
      agentSessionId: threadA, provider: 'codex', cwd, projectPath: cwd, jsonlPath: rolloutPath,
    });
    db.addStartupTask(threadA, 'orphaned tab A', 'codex', [], cwd, null, 'pty', null);

    const resolved = await resolveSessionFiles({
      db: db.getDomainDb('core'),
      sessionId: 'tab-t-0000-0000-0000-000000000003',
      homeDir,
      resolveCodexLink: true,
      liveCtmSessionIds: ['tab-t-0000-0000-0000-000000000003'],
    });

    assert.strictEqual(resolved.recoveredCodex.blocked, true);
    assert.strictEqual(resolved.recoveredCodex.reason, 'agent-owned-by-other-ctm');
    assert.strictEqual(resolved.recoveredCodex.ownerCtmSessionId, threadA);
  } finally {
    teardown(ctx);
  }
});
