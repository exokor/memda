'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { testFetch } = require('../../../tools/test-http');
const { createAuthoritativeHttpsConnector } = require('../lib/authoritative-https-connector');
const { createExternalConnectorHostApi } = require('../lib/external-connector-host-api');
const { CtmExternalConnectorClient } = require('@memda/agent/coding/ctm-external-connector-client');
const { produceArtifactChecks } = require('@memda/agent/coding/goal/artifact-check-producer');
const { createArtifactManifest, decideVerificationApplicability } = require('@memda/agent/coding/goal/artifact-manifest');
const { parseObjectiveContract } = require('@memda/agent/coding/goal/objective-contract');

async function serve(api) {
  const server = http.createServer((req, res) => api.handle(req, res, new URL(req.url, 'http://localhost')));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function connector(transport) {
  return createAuthoritativeHttpsConnector({ source: 'docs', endpoint: 'https://connector.example.test/read',
    token: 'configured-owner-token', resourceOrigins: ['https://docs.example.test'], refPrefixes: ['gdoc:'], transport });
}

test('owner-auth connector bridge host-selects configured source and verifies both remote artifact classes', async (t) => {
  const calls = [];
  const configured = connector(async ({ headers, body }) => {
    const request = JSON.parse(body.toString('utf8')); calls.push({ headers, request });
    return { statusCode: 200, body: Buffer.from(JSON.stringify({ ref: request.resource,
      content: request.resource.startsWith('gdoc:') ? 'Approved by Platform' : 'authoritative source', revision: 'rev-7' })) };
  });
  const api = createExternalConnectorHostApi({ connectors: [configured], token: 'secret' });
  const fixture = await serve(api); t.after(() => fixture.server.close());
  const reader = new CtmExternalConnectorClient({ baseUrl: fixture.baseUrl, token: 'secret', sessionId: 's1' });
  const readRemoteArtifact = (input) => reader.readArtifact(input);
  const objectiveText = 'Update gdoc:document/tab with exact phrase "Approved by Platform".';
  const contract = parseObjectiveContract({ contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req', text: objectiveText, source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 's1', runtimeTurnId: 't', inputId: 'i' } });
  const checked = await produceArtifactChecks({ cwd: process.cwd(), contract, workspaceRevision: 1,
    artifactManifest: createArtifactManifest({ cwd: process.cwd(), workspaceRevision: 1, artifacts: [
      { ref: 'gdoc:document/tab', class: 'remote_document', intentional: true },
      { ref: 'https://docs.example.test/source', class: 'external_read', intentional: true },
    ] }), readRemoteArtifact });
  assert.equal(decideVerificationApplicability({ artifactManifest: checked }).reason, 'not_required');
  assert.deepEqual(checked.artifacts.map((artifact) => artifact.checks[0].status), ['passed', 'passed']);
  assert.ok(checked.artifacts[0].checks[0].authorizationProvenance.startsWith('ctm_connector:docs:'));
  assert.equal(checked.artifacts[0].checks[0].source, 'docs');
  assert.ok(checked.artifacts[1].checks[0].authorizationProvenance.startsWith('ctm_connector:docs:'));
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.headers.authorization === 'Bearer configured-owner-token'));
});

test('connector bridge rejects caller source spoof, response ref mismatch, and preserves auth-required state', async (t) => {
  let mode = 'mismatch';
  const configured = connector(async ({ body }) => {
    const request = JSON.parse(body.toString('utf8'));
    if (mode === 'auth') return { statusCode: 401, body: Buffer.alloc(0) };
    return { statusCode: 200, body: Buffer.from(JSON.stringify({ ref: `${request.resource}:other`, content: 'x', revision: 'r1' })) };
  });
  const fixture = await serve(createExternalConnectorHostApi({ connectors: [configured], token: 'secret' }));
  t.after(() => fixture.server.close());
  const headers = { authorization: 'Bearer secret', 'x-ctm-session-id': 's1', 'content-type': 'application/json' };
  let response = await testFetch(`${fixture.baseUrl}/api/internal/external-connectors/read`, { method: 'POST', headers,
    body: JSON.stringify({ ref: 'gdoc:document/tab', class: 'remote_document', maxBytes: 100, source: 'evil' }) });
  assert.equal(response.status, 400);
  const client = new CtmExternalConnectorClient({ baseUrl: fixture.baseUrl, token: 'secret', sessionId: 's1' });
  await assert.rejects(client.readArtifact({ ref: 'gdoc:document/tab', class: 'remote_document', maxBytes: 100 }),
    { code: 'CONNECTOR_REF_MISMATCH' });
  mode = 'auth';
  await assert.rejects(client.readArtifact({ ref: 'gdoc:document/tab', class: 'remote_document', maxBytes: 100 }),
    { code: 'CONNECTOR_AUTH_PENDING' });
});
