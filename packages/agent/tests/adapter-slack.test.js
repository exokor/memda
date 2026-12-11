const { describe, it } = require('node:test');
const assert = require('node:assert');
const SlackAdapter = require('../adapters/slack');

describe('SlackAdapter', () => {
  it('normalize() inbound message from non-owner', () => {
    const adapter = new SlackAdapter({ ownerNames: ['Bot User'] });
    const result = adapter.normalize({
      sender: 'Alice Example',
      text: 'Hello team',
      channel: '#engineering',
      ts: '1234567890.123456',
      permalink: 'https://slack.com/msg/1',
      thread_ts: null,
      timestamp: '2026-03-22T10:00:00.000Z',
    });

    assert.strictEqual(result.source, 'slack');
    assert.strictEqual(result.direction, 'inbound');
    assert.strictEqual(result.memory_type, 'message_received');
    assert.strictEqual(result.source_channel, '#engineering');
  });

  it('normalize() outbound message when sender matches ownerNames', () => {
    const adapter = new SlackAdapter({ ownerNames: ['Alice Example'] });
    const result = adapter.normalize({
      sender: 'Alice Example',
      text: 'Hello team',
      channel: '#engineering',
      ts: '1234567890.123456',
      permalink: 'https://slack.com/msg/1',
      thread_ts: null,
      timestamp: '2026-03-22T10:00:00.000Z',
    });

    assert.strictEqual(result.direction, 'outbound');
    assert.strictEqual(result.memory_type, 'message_sent');
  });

  it('normalize() returns null on empty text', () => {
    const adapter = new SlackAdapter({ ownerNames: [] });
    const result = adapter.normalize({
      sender: 'Alice Example',
      text: '',
      channel: '#engineering',
      ts: '123',
    });

    assert.strictEqual(result, null);
  });

  it('normalize() handles missing sender (participants is null)', () => {
    const adapter = new SlackAdapter({ ownerNames: [] });
    const result = adapter.normalize({
      text: 'System notification',
      channel: '#alerts',
      ts: '999',
    });

    assert.strictEqual(result.participants, null);
    assert.strictEqual(result.content, 'System notification');
  });

  it('normalize() generates source_id when ts is missing', () => {
    const adapter = new SlackAdapter({ ownerNames: [] });
    const result = adapter.normalize({
      sender: 'Alice',
      text: 'No timestamp id',
      channel: '#general',
    });

    assert.ok(result.source_id, 'source_id should not be null');
    assert.ok(result.source_id.startsWith('generated-'), 'source_id should be a generated fallback');
  });

  it('feed([]) then poll() returns empty array', async () => {
    const adapter = new SlackAdapter({ ownerNames: [] });
    adapter.feed([]);
    const results = await adapter.poll(null);
    assert.deepStrictEqual(results, []);
  });

  it('feed(messages) then poll(null) returns normalized memories, second poll returns empty', async () => {
    const adapter = new SlackAdapter({ ownerNames: ['Me'] });
    adapter.feed([
      { sender: 'Alice', text: 'Hi', channel: '#general', ts: '1', timestamp: '2026-03-22T10:00:00.000Z' },
      { sender: 'Me', text: 'Hello', channel: '#general', ts: '2', timestamp: '2026-03-22T10:01:00.000Z' },
    ]);

    const first = await adapter.poll(null);
    assert.strictEqual(first.length, 2);
    assert.strictEqual(first[0].direction, 'inbound');
    assert.strictEqual(first[1].direction, 'outbound');

    const second = await adapter.poll(null);
    assert.deepStrictEqual(second, []);
  });
});
