'use strict';

// Hardening regressions: exhausted-claim staleness guard and 429 Retry-After
// handling in the Slack web client.
//
// The dead-letter fallback and the ID-based owner gate lived in the bundled
// Slack inbound skill; both that skill and the
// two describes that pinned it were deleted. What remains here pins live code only.

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const slackWebApiModule = require('../lib/slack-web');

const CHANNEL = 'D0DEADBEEF1';
const HOUR_MS = 60 * 60 * 1000;

let tempDir = null;

function backdate(id, ms) {
  brain.getDb()
    .prepare('UPDATE channel_message_events SET updated_at = ? WHERE id = ?')
    .run(new Date(Date.now() - ms).toISOString(), id);
}

describe('exhausted claims require staleness before they are a candidate', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-dead-letter-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    brain.getDb().prepare('DELETE FROM channel_message_events').run();
    brain.getDb().prepare('DELETE FROM activity_log').run();
  });

  const claimRef = (messageId) => ({
    channel: 'slack', conversationId: CHANNEL, threadId: messageId, messageId,
  });

  it('listExhaustedChannelMessageEvents requires staleness (in-flight final attempt is safe)', () => {
    const c = brain.claimChannelMessageEvent(claimRef('x1'));
    brain.getDb().prepare('UPDATE channel_message_events SET attempts = 3 WHERE id = ?').run(c.id);

    // Fresh updated_at: the final attempt may still be running — NOT a candidate.
    assert.equal(brain.listExhaustedChannelMessageEvents({ channel: 'slack' }).length, 0);

    backdate(c.id, HOUR_MS);
    const rows = brain.listExhaustedChannelMessageEvents({ channel: 'slack' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].message_id, 'x1');
  });
});

describe('slackWebApi honors 429 Retry-After once', () => {
  it('retries after a bounded wait and succeeds', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 429,
          headers: { get: (h) => (h === 'retry-after' ? '0' : null) },
          json: async () => ({ ok: false, error: 'ratelimited' }),
        };
      }
      return {
        status: 200,
        headers: { get: () => null },
        json: async () => ({ ok: true, messages: [] }),
      };
    };
    const data = await slackWebApiModule.slackWebApi('conversations.history', { channel: CHANNEL }, {
      token: 'xoxp-test',
      fetchImpl,
    });
    assert.equal(data.ok, true);
    assert.equal(calls, 2);
  });
});
