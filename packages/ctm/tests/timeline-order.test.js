'use strict';

const assert = require('assert');
const { test } = require('node:test');

const {
  latestTimelineTimestampMs,
  sortTimelineMessages,
  timelineTimestampMs,
} = require('../lib/timeline-order');

test('sortTimelineMessages canonicalizes mixed timestamp formats chronologically', () => {
  const sorted = sortTimelineMessages([
    { role: 'user', text: 'latest prompt', timestamp: '2026-05-23T16:03:12.280Z' },
    { role: 'assistant', text: 'old answer', timestamp: Date.parse('2026-05-18T17:52:00.000Z') },
    { role: 'user', text: 'old prompt', timestamp: '2026-05-18T17:51:13.511Z' },
    { role: 'user', text: 'middle prompt', timestamp: '2026-05-19T00:54:35.430-07:00' },
  ]);

  assert.deepEqual(sorted.map((message) => message.text), [
    'old prompt',
    'old answer',
    'middle prompt',
    'latest prompt',
  ]);
});

test('sortTimelineMessages keeps stable provider order for missing timestamps', () => {
  const first = { role: 'assistant', text: 'first without time' };
  const second = { role: 'assistant', text: 'second without time' };
  assert.deepEqual(sortTimelineMessages([first, second]), [first, second]);
});

test('timelineTimestampMs and latestTimelineTimestampMs handle nested stream data', () => {
  const messages = [
    { role: 'user', text: 'a', data: { timestamp: '2026-05-18T17:51:13.511Z' } },
    { role: 'assistant', text: 'b', timestamp: Date.parse('2026-05-18T17:52:00.000Z') },
  ];

  assert.equal(timelineTimestampMs({ data: { timestamp: '1770000000' } }), 1770000000000);
  assert.equal(latestTimelineTimestampMs(messages), Date.parse('2026-05-18T17:52:00.000Z'));
});
