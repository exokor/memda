'use strict';

// Hotfix regressions for a Slack DM-claim outage.
//
// Root cause chain: a bundled Slack inbound subprocess claimed a DM,
// started LLM reply generation (inner budget 240s), and was SIGTERM-killed at
// the 30s script-skill timeout. The claim row stayed 'claimed' forever, the
// watermark advanced past the message, and it was never answered.
//
// These tests pin the two fixes that remain live:
//   1. Ledger claims are LEASES — stale 'claimed' and retryable 'failed' rows
//      re-claim (bounded by attempts); terminal statuses never do. The ledger is
//      the shared `channel_message_events` table (live — used by slack/inbound/*).
//   2. Timeout inversion is gone — skills declare timeout_ms and the runner honors
//      it. (The bundled-skill-specific budget tests moved away with the skill;
//      they were deleted with the skill they pinned.)

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');

const HOUR_MS = 60 * 60 * 1000;

let tempDir = null;

function backdateEvent(id, ms) {
  const past = new Date(Date.now() - ms).toISOString();
  brain.getDb().prepare('UPDATE channel_message_events SET updated_at = ? WHERE id = ?').run(past, id);
}

describe('channel message claim lease semantics', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-claim-lease-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    brain.getDb().prepare('DELETE FROM channel_message_events').run();
  });

  const ref = (messageId) => ({
    channel: 'slack', conversationId: 'D0EXAMPLE01', threadId: messageId, messageId,
  });

  it('sets synchronous=NORMAL under WAL', () => {
    // 1 = NORMAL. Default FULL paid a per-commit fsync inside the global write lock.
    assert.equal(brain.getDb().pragma('synchronous', { simple: true }), 1);
  });

  it('first claim wins with attempts=1; an immediate duplicate is refused', () => {
    const first = brain.claimChannelMessageEvent(ref('m1'));
    assert.equal(first.claimed, true);
    assert.equal(first.attempts, 1);

    const dup = brain.claimChannelMessageEvent(ref('m1'));
    assert.equal(dup.claimed, false);
    assert.equal(dup.event.status, 'claimed');
  });

  it('re-claims a stale "claimed" row after the lease expires (the killed-subprocess case)', () => {
    const first = brain.claimChannelMessageEvent(ref('m2'));
    backdateEvent(first.id, HOUR_MS); // subprocess died 1h ago, lease is 10min

    const retry = brain.claimChannelMessageEvent(ref('m2'));
    assert.equal(retry.claimed, true);
    assert.equal(retry.retry, true);
    assert.equal(retry.attempts, 2);
  });

  it('re-claims a "failed" row after the retry delay', () => {
    const first = brain.claimChannelMessageEvent(ref('m3'));
    brain.completeChannelMessageEvent(first.id, { status: 'failed', error: 'boom' });
    backdateEvent(first.id, 5 * 60 * 1000); // retry delay is 60s

    const retry = brain.claimChannelMessageEvent(ref('m3'));
    assert.equal(retry.claimed, true);
    assert.equal(retry.attempts, 2);
    // error cleared on re-claim
    const row = brain.getChannelMessageEvent(ref('m3'));
    assert.equal(row.error, null);
    assert.equal(row.status, 'claimed');
  });

  it('does NOT re-claim a fresh "failed" row before the retry delay', () => {
    const first = brain.claimChannelMessageEvent(ref('m4'));
    brain.completeChannelMessageEvent(first.id, { status: 'failed', error: 'boom' });

    const retry = brain.claimChannelMessageEvent(ref('m4'));
    assert.equal(retry.claimed, false);
  });

  it('never re-claims terminal statuses (completed, no_reply, outbound)', () => {
    for (const [messageId, status] of [['m5', 'completed'], ['m6', 'no_reply']]) {
      const c = brain.claimChannelMessageEvent(ref(messageId));
      brain.completeChannelMessageEvent(c.id, { status });
      backdateEvent(c.id, HOUR_MS);
      const retry = brain.claimChannelMessageEvent(ref(messageId));
      assert.equal(retry.claimed, false, `${status} must be terminal`);
    }

    brain.recordChannelOutboundEvent(ref('m7'));
    backdateEvent(brain.getChannelMessageEvent(ref('m7')).id, HOUR_MS);
    const retryOutbound = brain.claimChannelMessageEvent(ref('m7'));
    assert.equal(retryOutbound.claimed, false);
  });

  it('caps retries at maxAttempts and reports exhausted', () => {
    const first = brain.claimChannelMessageEvent(ref('m8'));
    backdateEvent(first.id, HOUR_MS);
    const second = brain.claimChannelMessageEvent(ref('m8'));
    assert.equal(second.attempts, 2);
    backdateEvent(first.id, HOUR_MS);
    const third = brain.claimChannelMessageEvent(ref('m8'));
    assert.equal(third.attempts, 3);
    backdateEvent(first.id, HOUR_MS);

    const fourth = brain.claimChannelMessageEvent(ref('m8'));
    assert.equal(fourth.claimed, false);
    assert.equal(fourth.exhausted, true);
  });

  it('legacy rows (attempts NULL from pre-migration claims) are still retryable', () => {
    const first = brain.claimChannelMessageEvent(ref('m9'));
    brain.getDb().prepare('UPDATE channel_message_events SET attempts = NULL WHERE id = ?').run(first.id);
    backdateEvent(first.id, HOUR_MS);

    const retry = brain.claimChannelMessageEvent(ref('m9'));
    assert.equal(retry.claimed, true);
    assert.equal(retry.attempts, 1); // NULL coalesces to 0, then +1
  });

  it('listStuckChannelMessageEvents surfaces expired leases and due failures only', () => {
    const stuck = brain.claimChannelMessageEvent(ref('s1'));
    backdateEvent(stuck.id, HOUR_MS);

    const failed = brain.claimChannelMessageEvent(ref('s2'));
    brain.completeChannelMessageEvent(failed.id, { status: 'failed', error: 'x' });
    backdateEvent(failed.id, 5 * 60 * 1000);

    brain.claimChannelMessageEvent(ref('s3')); // fresh claim — lease still live

    const done = brain.claimChannelMessageEvent(ref('s4'));
    brain.completeChannelMessageEvent(done.id, { status: 'completed' });
    backdateEvent(done.id, HOUR_MS);

    const exhausted = brain.claimChannelMessageEvent(ref('s5'));
    brain.getDb().prepare('UPDATE channel_message_events SET attempts = 3 WHERE id = ?').run(exhausted.id);
    backdateEvent(exhausted.id, HOUR_MS);

    const rows = brain.listStuckChannelMessageEvents({ channel: 'slack' });
    const ids = rows.map((r) => r.message_id).sort();
    assert.deepEqual(ids, ['s1', 's2']);
  });
});

describe('script skill timeout resolution (budget inversion fix)', () => {
  it('a skill-declared timeout_ms overrides the 30s script default', () => {
    // `resolveScriptSkillTimeoutMs` moved verbatim out of the deleted
    // loops/tasks.js into jobs/skill-executor.js and is exported there
    // directly, so this assertion now pins the live module.
    // The `scriptTimeoutMs` values below are pure synchronous arguments to that
    // resolver (no process, timer or deadline is created by this test), so each
    // is tagged `timing-keep` rather than converted.
    const { resolveScriptSkillTimeoutMs: resolve } = require('../jobs/skill-executor');
    assert.equal(resolve({ timeout_ms: 300000 }, { scriptTimeoutMs: 30000 }), 300000); /* timing-keep: pure resolver argument, no timer runs */
    assert.equal(resolve({}, { scriptTimeoutMs: 30000 }), 30000); /* timing-keep: pure resolver argument, no timer runs */
    assert.equal(resolve({ timeout_ms: 99999999 }, { scriptTimeoutMs: 30000 }), 600000); /* timing-keep: pure resolver argument, no timer runs */ // capped
    assert.equal(resolve({ timeout_ms: 'nope' }, { scriptTimeoutMs: 30000 }), 30000); /* timing-keep: pure resolver argument, no timer runs */
  });

  it('script-skill-runner exposes the resolved budget to the child via env', async () => {
    const { runScriptSkill } = require('../skills/script-skill-runner');
    const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-skill-env-'));
    try {
      fs.writeFileSync(path.join(skillDir, 'run.js'),
        'process.stdout.write("BUDGET=" + process.env.MEMDA_SKILL_TIMEOUT_MS);');
      const out = await runScriptSkill(
        { name: 'env-probe', execution: 'script', dir: skillDir, entry: 'run.js' },
        {},
        { timeoutMs: 300000 },
      );
      assert.match(out, /BUDGET=300000/);
    } finally {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }
  });
});
