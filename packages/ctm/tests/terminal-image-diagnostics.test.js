'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { sanitizeTerminalImageDiagnostic } = require('../lib/terminal-image-diagnostics');

test('terminal image diagnostics preserve state evidence without paths, content, or bytes', () => {
  const clean = sanitizeTerminalImageDiagnostic({
    event: 'image-ack-timeout',
    attachmentId: 'att-1',
    details: {
      elapsedMs: 5001,
      composerKnown: true,
      baselineTokens: ['[Image #1]'],
      currentTokens: ['[Image #1]', '[Image #2]'],
      baselineBufferTokens: ['[Image #1]'],
      currentBufferTokens: ['[Image #1]', '[Image #2]'],
      path: '/private/image.png',
      filename: 'image.png',
      promptText: 'private prompt',
      nested: { content: 'private composer content', source: 'provider_output' },
      reason: 'Failed while reading /Users/' + 'private' + '/project/shot.png from https://private.example.test/image',
      windowsReason: 'Failed at C:\\Users\\Private\\shot.png',
      bytes: Buffer.from('secret'),
    },
    metrics: Array.from({ length: 30 }, (_, index) => ({
      event: 'snapshot', index, at: 1000 + index, path: '/tmp/private.png', content: 'private',
    })),
  });
  assert.equal(clean.event, 'image-ack-timeout');
  assert.equal(clean.attachmentId, 'att-1');
  assert.equal(clean.details.elapsedMs, 5001);
  assert.equal(clean.details.nested.source, 'provider_output');
  assert.deepEqual(clean.details.currentBufferTokens, ['[Image #1]', '[Image #2]']);
  assert.equal(clean.metrics.length, 20);
  assert.equal(JSON.stringify(clean).includes('/private'), false);
  assert.equal(JSON.stringify(clean).includes('private prompt'), false);
  assert.equal(JSON.stringify(clean).includes('/Users/example-owner'), false);
  assert.equal(JSON.stringify(clean).includes('private.example.test'), false);
  assert.equal(JSON.stringify(clean).includes('C:\\Users\\Private'), false);
  assert.match(clean.details.reason, /\[redacted-path\].*\[redacted-url\]/);
  assert.equal(JSON.stringify(clean).includes('secret'), false);
});

test('terminal image diagnostics allow only the declared lifecycle event names', () => {
  assert.equal(sanitizeTerminalImageDiagnostic({ event: 'arbitrary-client-event' }).event, 'image-client-evidence');
  assert.equal(sanitizeTerminalImageDiagnostic({ event: 'image-retry' }).event, 'image-retry');
});
