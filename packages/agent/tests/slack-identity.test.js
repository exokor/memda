'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  classifySlackId,
  isUserId,
  isConversationId,
  canonicalConversationId,
  canonicalMessageKey,
} = require('../lib/slack-identity');

describe('slack-identity classifySlackId', () => {
  it('classifies by id prefix', () => {
    assert.equal(classifySlackId('U0EXAMPLE01'), 'user');
    assert.equal(classifySlackId('W12345678'), 'user'); // enterprise user
    assert.equal(classifySlackId('D0EXAMPLE01'), 'dm');
    assert.equal(classifySlackId('C0EXAMPLE01'), 'channel');
    assert.equal(classifySlackId('G0EXAMPLE01'), 'group');
    assert.equal(classifySlackId('T01234567'), 'team');
    assert.equal(classifySlackId('E0XXXXXXX'), 'enterprise');
    assert.equal(classifySlackId(''), 'unknown');
    assert.equal(classifySlackId(null), 'unknown');
  });

  it('is case-insensitive on the prefix', () => {
    assert.equal(classifySlackId('u0example01'), 'user');
    assert.equal(classifySlackId('d0example01'), 'dm');
  });

  it('prefers conversation object flags over the prefix', () => {
    // A G-prefixed conversation that is actually an MPIM
    assert.equal(classifySlackId({ id: 'G0EXAMPLE01', is_mpim: true }), 'mpim');
    // A C-prefixed id that is actually an IM (flags win)
    assert.equal(classifySlackId({ id: 'C0XXXX', is_im: true }), 'dm');
    assert.equal(classifySlackId({ id: 'C0EXAMPLE01', is_channel: true }), 'channel');
  });

  it('exposes user vs conversation predicates', () => {
    assert.equal(isUserId('U0EXAMPLE01'), true);
    assert.equal(isUserId('D0EXAMPLE01'), false);
    assert.equal(isConversationId('D0EXAMPLE01'), true);
    assert.equal(isConversationId('C0EXAMPLE01'), true);
    assert.equal(isConversationId('G0EXAMPLE01'), true);
    assert.equal(isConversationId('U0EXAMPLE01'), false);
    assert.equal(isConversationId('T01234567'), false);
  });
});

describe('slack-identity canonicalConversationId', () => {
  it('passes conversation ids through unchanged', async () => {
    const resolver = async () => { throw new Error('resolver should not be called'); };
    assert.equal(await canonicalConversationId('D0EXAMPLE01', resolver), 'D0EXAMPLE01');
    assert.equal(await canonicalConversationId('C0EXAMPLE01', resolver), 'C0EXAMPLE01');
    assert.equal(await canonicalConversationId('G0EXAMPLE01', resolver), 'G0EXAMPLE01');
  });

  it('resolves a user id to its DM channel id via the resolver', async () => {
    const resolver = async (userId) => (userId === 'U0EXAMPLE01' ? 'D0EXAMPLE01' : null);
    assert.equal(await canonicalConversationId('U0EXAMPLE01', resolver), 'D0EXAMPLE01');
  });

  it('falls back to the user id when resolution fails (best-effort, still self-dedupes)', async () => {
    const resolver = async () => null;
    assert.equal(await canonicalConversationId('U0EXAMPLE01', resolver), 'U0EXAMPLE01');
  });

  it('accepts a conversation/event object and reads its id', async () => {
    const resolver = async () => 'D0EXAMPLE01';
    assert.equal(await canonicalConversationId({ id: 'U0EXAMPLE01' }, resolver), 'D0EXAMPLE01');
    assert.equal(await canonicalConversationId({ channel: 'C0EXAMPLE01' }, resolver), 'C0EXAMPLE01');
  });

  it('returns null for empty input', async () => {
    assert.equal(await canonicalConversationId('', async () => null), null);
    assert.equal(await canonicalConversationId(null, async () => null), null);
  });
});

describe('slack-identity canonicalMessageKey', () => {
  it('builds {conversationId, messageId, threadId} and canonicalizes the conversation', async () => {
    const resolver = async (u) => (u === 'U0EXAMPLE01' ? 'D0EXAMPLE01' : null);
    const key = await canonicalMessageKey(
      { channelId: 'U0EXAMPLE01', ts: '1782008253.352669', threadTs: '1782008253.352669' },
      resolver,
    );
    assert.deepEqual(key, {
      conversationId: 'D0EXAMPLE01',
      messageId: '1782008253.352669',
      threadId: '1782008253.352669',
    });
  });

  it('the same message seen as U… and D… yields the SAME canonical key', async () => {
    const resolver = async (u) => (u === 'U0EXAMPLE01' ? 'D0EXAMPLE01' : null);
    const viaUser = await canonicalMessageKey({ channelId: 'U0EXAMPLE01', ts: '1782008253.352669' }, resolver);
    const viaChannel = await canonicalMessageKey({ channelId: 'D0EXAMPLE01', ts: '1782008253.352669' }, resolver);
    assert.equal(viaUser.conversationId, viaChannel.conversationId);
    assert.equal(viaUser.messageId, viaChannel.messageId);
  });

  it('accepts snake_case fields (event shape) and null thread', async () => {
    const key = await canonicalMessageKey(
      { channel: 'C0EXAMPLE01', message_ts: '1782003051.755479' },
      async () => null,
    );
    assert.equal(key.conversationId, 'C0EXAMPLE01');
    assert.equal(key.messageId, '1782003051.755479');
    assert.equal(key.threadId, null);
  });
});
