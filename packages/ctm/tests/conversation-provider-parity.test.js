'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { messageStableId } = require('../lib/message-identity');

const fixtures = [
  {
    provider: 'claude',
    durable: { role: 'assistant', text: 'Claude answer', parentUuid: 'claude-parent', timestamp: '2026-08-08T12:00:00Z' },
    live: { role: 'assistant', data: { text: 'Claude answer', parentUuid: 'claude-parent' }, timestamp: '2026-08-08T12:00:00Z' },
  },
  {
    provider: 'codex',
    durable: { role: 'assistant', text: 'Codex final', timestamp: '2026-08-08T12:01:00Z' },
    live: { role: 'assistant', data: { text: 'Codex final' }, timestamp: '2026-08-08T12:01:00Z' },
  },
  {
    provider: 'memda',
    durable: { role: 'assistant', text: 'Memda runtime tail', timestamp: '2026-08-08T12:02:00Z' },
    live: { role: 'assistant', data: { text: 'Memda runtime tail' }, timestamp: '2026-08-08T12:02:00Z' },
  },
];

test('Claude, Codex, and Memda durable/live shapes share one stable identity contract', () => {
  for (const fixture of fixtures) {
    assert.equal(
      messageStableId(fixture.live),
      messageStableId(fixture.durable),
      `${fixture.provider} must not fork one logical message across HTTP and WebSocket delivery`,
    );
  }
});
