'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  analyzeLocalPreviewClaims,
  buildLocalPreviewVerificationNudge,
  extractLoopbackUrls,
} = require('../coding/local-preview-contract');

test('extractLoopbackUrls finds localhost and 127 URLs only', () => {
  const urls = extractLoopbackUrls('Open http://localhost:9091/ and https://example.com and http://127.0.0.1:3000/index.html');
  assert.deepEqual(urls.map((url) => url.raw), [
    'http://localhost:9091/',
    'http://127.0.0.1:3000/index.html',
  ]);
});

test('analyzeLocalPreviewClaims blocks positive localhost claims without preview tool evidence', () => {
  const analysis = analyzeLocalPreviewClaims('Server is back up. http://localhost:9091/ -> HTTP 200, serving index.html', []);
  assert.equal(analysis.hasPositiveClaim, true);
  assert.equal(analysis.ok, false);
  assert.deepEqual(analysis.unsupportedUrls.map((url) => url.raw), ['http://localhost:9091/']);
  assert.match(buildLocalPreviewVerificationNudge(analysis), /check_url/);
});

test('analyzeLocalPreviewClaims allows explicit unreachable localhost statements', () => {
  const analysis = analyzeLocalPreviewClaims('I checked http://localhost:9091/ and it is not reachable: connection refused.', []);
  assert.equal(analysis.hasPositiveClaim, false);
  assert.equal(analysis.ok, true);
});

test('analyzeLocalPreviewClaims accepts same-origin managed server evidence', () => {
  const analysis = analyzeLocalPreviewClaims('The preview is live at http://localhost:9091/.', [{
    tool: 'start_static_server',
    ok: true,
    result: {
      ok: true,
      url: 'http://127.0.0.1:9091/index.html',
      health: { ok: true, url: 'http://127.0.0.1:9091/index.html' },
    },
  }]);
  assert.equal(analysis.hasPositiveClaim, true);
  assert.equal(analysis.ok, true);
  assert.equal(analysis.verifiedUrls.length, 1);
});
