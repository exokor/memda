'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');

let tempDir = null;

describe('slack conversation alias map', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-alias-test-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  it('stores and reads a user→DM-channel alias', () => {
    assert.equal(brain.getSlackDmChannelForUser('U0EXAMPLE01'), null);
    brain.setSlackDmAlias('U0EXAMPLE01', 'D0EXAMPLE01');
    assert.equal(brain.getSlackDmChannelForUser('U0EXAMPLE01'), 'D0EXAMPLE01');
  });

  it('overwrites an existing alias', () => {
    brain.setSlackDmAlias('U0EXAMPLE01', 'D99999999');
    assert.equal(brain.getSlackDmChannelForUser('U0EXAMPLE01'), 'D99999999');
  });

  it('ignores empty input', () => {
    assert.equal(brain.setSlackDmAlias('', 'D1'), false);
    assert.equal(brain.setSlackDmAlias('U1', ''), false);
    assert.equal(brain.getSlackDmChannelForUser(''), null);
  });
});

describe('channel outbound send-once lock', () => {
  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-outbound-test-'));
    brain.initDb(path.join(tempDir, 'brain.db'));
  });
  after(() => {
    try { brain.closeDb(); } catch {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  });

  const base = {
    channel: 'slack',
    conversationId: 'D0EXAMPLE01',
    threadId: '1782008253.352669',
    contentHash: 'abc123',
  };

  it('claims a send once and blocks an immediate duplicate', () => {
    assert.equal(brain.claimOutboundSend({ ...base }).claimed, true);
    assert.equal(brain.claimOutboundSend({ ...base }).claimed, false);
  });

  it('allows a different content hash in the same thread', () => {
    assert.equal(brain.claimOutboundSend({ ...base, contentHash: 'different' }).claimed, true);
  });

  it('allows the same content in a different thread', () => {
    assert.equal(brain.claimOutboundSend({ ...base, threadId: '9999999999.000001' }).claimed, true);
  });

  it('treats a null thread distinctly and consistently', () => {
    assert.equal(brain.claimOutboundSend({ ...base, threadId: null, contentHash: 'nullthread' }).claimed, true);
    assert.equal(brain.claimOutboundSend({ ...base, threadId: null, contentHash: 'nullthread' }).claimed, false);
  });

  it('re-allows the same key once the dedup window has elapsed', () => {
    const key = { ...base, contentHash: 'windowed' };
    assert.equal(brain.claimOutboundSend({ ...key }).claimed, true);
    // windowMs=0 → any prior lock is already expired → re-claim allowed
    assert.equal(brain.claimOutboundSend({ ...key, windowMs: 0 }).claimed, true);
  });

  it('requires channel, conversationId, and contentHash', () => {
    assert.throws(() => brain.claimOutboundSend({ channel: 'slack', conversationId: 'D1' }));
    assert.throws(() => brain.claimOutboundSend({ channel: 'slack', contentHash: 'h' }));
  });
});
