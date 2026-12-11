'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  auditReviewEmptyRendering,
  auditReviewEpilogue,
  auditReviewHtml,
  auditSettledCoverage,
  inlineScripts,
} = require('../lib/review-contract-audit');

const root = path.join(__dirname, '..');
const html = readDashboardClientSource(path.join(__dirname, '..'));
// The conversation response helpers apiSessionMessages / buildSessionSearchResponse
// moved VERBATIM to lib/api/session-messages.js. The settled-coverage audit scans the route source,
// so read server.js plus the moved module (deps prefix stripped) as one text.
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
  + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'lib', 'api', 'session-messages.js')))
    .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
const rowWorker = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(root, 'workers/read-pool-worker.js')));
const rowPage = fs.readFileSync(path.join(root, 'lib/conversation-page-v2.js'), 'utf8');

// The canonical V2 owner pair: the worker's op case dispatches, the producer stamps. Each audit
// violation names the owner that failed, so a missing/wrong/disconnected half can never be
// satisfied by a dead neighbor's text or by the other half's.
const WORKER_DISPATCH_VIOLATION = /canonical row-page worker does not dispatch the v2 producer/;
const PRODUCER_STAMP_VIOLATION = /canonical row-page producer does not stamp the v2 envelope/;

function onlyViolation(violations, expected) {
  assert.equal(violations.length, 1,
    `expected exactly one violation, got ${JSON.stringify(violations)}`);
  assert.match(violations[0].message, expected);
}

// In-memory corruption of the real source: the needle must occur exactly once, so a fixture that
// silently stops matching cannot make a negative control vacuous.
function corruptOnce(source, needle, replacement) {
  assert.equal(source.split(needle).length - 1, 1,
    `fixture needle must occur exactly once in the real source: ${needle}`);
  const corrupted = source.replace(needle, replacement);
  assert.notEqual(corrupted, source, `fixture replacement changed nothing: ${needle}`);
  return corrupted;
}

test('terminal empty rendering requires settled proof', () => {
  assert.deepEqual(auditReviewHtml(html), []);
  const seededRegression = `function render(page) {
    if (page.messages.length === 0) node.textContent = 'No messages in this session.';
  }`;
  assert.equal(auditReviewEmptyRendering(seededRegression).length, 1);
});

test('response helpers centrally stamp settled/readiness', () => {
  assert.deepEqual(auditSettledCoverage(server, { rowWorkerSource: rowWorker, rowPageSource: rowPage }), []);
  const seededRegression = `
    const sendMessages = async () => JSON.stringify([]);
    const sendPaginatedMessagePage = async () => _withConversationFreshness({});
  `;
  assert.match(auditSettledCoverage(seededRegression)[0].message, /sendMessages/);
});

test('canonical row-page worker case dispatches the v2 producer', () => {
  assert.deepEqual(auditSettledCoverage(server, { rowWorkerSource: rowWorker, rowPageSource: rowPage }), []);

  // The real producer stamps, but an absent dispatch source is still this owner's violation.
  onlyViolation(
    auditSettledCoverage(server, { rowPageSource: rowPage }),
    WORKER_DISPATCH_VIOLATION,
  );

  // Renamed dispatch inside the actual op case, with a dead neighbor OUTSIDE that case still
  // holding the real call name: another case's text is not this operation's dispatch.
  const renamedDispatch = corruptOnce(
    rowWorker,
    'conversationV2.runWorkerOp(',
    'conversationV2.notRunWorkerOp(',
  );
  const decoyDispatch = `${renamedDispatch}\n`
    + 'function _decoyRowPageDispatch(conversationV2, d, payload) {\n'
    + '  return conversationV2.runWorkerOp(d, { ...payload });\n'
    + '}\n';
  onlyViolation(
    auditSettledCoverage(server, { rowWorkerSource: decoyDispatch, rowPageSource: rowPage }),
    WORKER_DISPATCH_VIOLATION,
  );

  // A call name kept intact behind a different module literal is not the canonical producer binding.
  const wrongModule = corruptOnce(
    rowWorker,
    "require('../lib/conversation-page-v2')",
    "require('../lib/conversation-page-v2-synthetic')",
  );
  onlyViolation(
    auditSettledCoverage(server, { rowWorkerSource: wrongModule, rowPageSource: rowPage }),
    WORKER_DISPATCH_VIOLATION,
  );
});

test('canonical row-page producer entrypoint stamps the v2 envelope', () => {
  assert.deepEqual(auditSettledCoverage(server, { rowWorkerSource: rowWorker, rowPageSource: rowPage }), []);

  // The real worker dispatches, but an absent producer source is still this owner's violation.
  onlyViolation(
    auditSettledCoverage(server, { rowWorkerSource: rowWorker }),
    PRODUCER_STAMP_VIOLATION,
  );

  // Unstamped entrypoint, with a dead neighbor OUTSIDE runWorkerOp still holding the old call name:
  // whole-file substring presence is not proof of the actual stamp.
  const unstamped = corruptOnce(
    rowPage,
    'protocol.ensureV2ConversationEnvelope(',
    'protocol.unstampedEnvelope(',
  );
  const decoyStamp = `${unstamped}\n`
    + 'function _decoyEnvelopeStamp(protocol, response) {\n'
    + "  return protocol.ensureV2ConversationEnvelope(response, { source: 'decoy', recordDrops: false });\n"
    + '}\n';
  onlyViolation(
    auditSettledCoverage(server, { rowWorkerSource: rowWorker, rowPageSource: decoyStamp }),
    PRODUCER_STAMP_VIOLATION,
  );

  // Renamed real entrypoint (stamp text left in place): the owner itself must be runWorkerOp.
  const renamedEntry = corruptOnce(rowPage, 'function runWorkerOp(', 'function notRunWorkerOp(');
  onlyViolation(
    auditSettledCoverage(server, { rowWorkerSource: rowWorker, rowPageSource: renamedEntry }),
    PRODUCER_STAMP_VIOLATION,
  );
});

test('owned review returns are protected by the common epilogue', () => {
  const reviewScript = html;
  assert.deepEqual(auditReviewEpilogue(reviewScript), []);
  const seededRegression = `async function reviewSession() {
    const reviewRequestId = 1;
    if (problem) return;
  }`;
  assert.equal(auditReviewEpilogue(seededRegression).length, 1);
});
