'use strict';

// Split out of request-zone-conformance.test.js: the legacy media kill switch
// (CTM_MEDIA_WRITE_BEHIND=0) needs its own server lifetime, so it no longer restarts the
// shared server in the middle of the other file.

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createRequestZoneServer } = require('../tests/helpers/request-zone-server');
const { testFetch } = require('../../../tools/test-http');

const zone = createRequestZoneServer();
const { PNG, expectStatus, createSession, draftUrl } = zone;

before(() => zone.init({ mediaWriteBehind: '0' }));

after(() => zone.dispose());

test('the legacy media kill switch stays request-zone safe', async () => {
  const sessionId = await createSession();
  const created = await expectStatus(testFetch(draftUrl(
    sessionId, '', '?provider=claude&request_id=fallback-create&filename=fallback.png',
  ), {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'fallback create draft');
  const listed = await expectStatus(testFetch(draftUrl(sessionId)), 200, 'fallback list drafts');
  assert.equal(listed.images.some(item => item.attachmentId === created.attachmentId), true);
  const content = await testFetch(draftUrl(sessionId, `/${created.attachmentId}/content`));
  assert.equal(content.status, 200, `fallback read content: ${await content.text()}`);
  await expectStatus(testFetch(draftUrl(sessionId, `/${created.attachmentId}`), {
    method: 'DELETE', headers: { 'If-Match': created.etag },
  }), 200, 'fallback delete draft');
  await expectStatus(testFetch(`${zone.baseUrl}/api/images/upload?defer_row=1&source=terminal-path&filename=legacy.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'fallback legacy image lane');
  await expectStatus(testFetch(`${zone.baseUrl}/api/mobile/attachments/upload?kind=image&filename=mobile.png`, {
    method: 'POST', headers: { 'Content-Type': 'image/png' }, body: PNG,
  }), 201, 'fallback mobile image lane');
  await expectStatus(testFetch(`${zone.baseUrl}/api/sessions/search?q=fallback`), 200, 'fallback session search');
});

test('request-zone startup rejects a foreign healthy listener on its leased port', async () => {
  await zone.stop();
  const port = Number(new URL(zone.baseUrl).port);
  const requests = [];
  const stranger = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/api/health' || req.url === '/api/services/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => {
    stranger.once('error', reject);
    stranger.listen(port, '127.0.0.1', resolve);
  });

  try {
    await assert.rejects(zone.start({ keepData: true }), /server-fixture readiness identity mismatch/);
    assert.deepEqual(
      requests,
      ['/api/services/status', '/api/instance/manifest'],
      'the stranger may receive only the shared fixture readiness probe plus its identity probe, never this fixture\'s own health, session or DB requests',
    );
  } finally {
    await new Promise((resolve, reject) => stranger.close(error => (error ? reject(error) : resolve())));
    await zone.stop();
  }
});
