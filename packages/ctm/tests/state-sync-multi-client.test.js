'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createClientStateSyncLedger } = require('../lib/state-sync/client-ledger');

test('hidden delayed generation cannot change the focused generation applied baseline', () => {
  const ledger = createClientStateSyncLedger();
  ledger.noteApplied({ clientId: 'hidden', socketGeneration: 1, sessionId: 's', seq: 2 });
  ledger.noteApplied({ clientId: 'focused', socketGeneration: 2, sessionId: 's', seq: 9 });
  ledger.noteAckReceived({ clientId: 'hidden', socketGeneration: 1, sessionId: 's', seq: 2 });
  assert.strictEqual(ledger.snapshotForClient('focused', 2).sessions[0].appliedSeq, 9);
  assert.strictEqual(ledger.snapshotForClient('hidden', 1).sessions[0].appliedSeq, 2);
});

test('server fan-out forwards the host baseSeq verbatim -- no ledger-derived planner', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('for (const client of plan.deliverTo)');
  // The loop carries per-socket applied truth before projecting each bounded background or
  // foreground frame.
  const body = source.slice(start, start + 6200);
  assert.doesNotMatch(body, /CTM_STATE_SYNC_CLIENT_LEDGER_V2_ENABLED/);
  assert.doesNotMatch(body, /planClientFrame/);
  assert.doesNotMatch(body, /snapshotForClient\(/);
  assert.doesNotMatch(body, /baseSeq: Number\(client/);
  // (delivery-path reset): a projection failure no longer requests a recovery
  // keyframe from inside the fan-out loop -- it is diagnostic + skip + frame-undeliverable
  // only (see tests/state-sync-frame-fanout-undeliverable.test.js).
  assert.doesNotMatch(body, /_requestKeyframeGrant\(client/);
  assert.doesNotMatch(source, /client-frame-plan/);
});

test('client-ledger rollback gates worker attach and detach ownership', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const worker = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'headless-term-service.js')));
  const attach = server.slice(server.indexOf('function _notifyStateSyncClientAttached'), server.indexOf('function _subscribeStateSyncClient'));
  const detach = server.slice(server.indexOf('function _notifyStateSyncClientDetached'), server.indexOf('function _noteAckStallZombieSkip'));
  assert.doesNotMatch(attach, /CTM_STATE_SYNC_CLIENT_LEDGER_V2_ENABLED/);
  assert.doesNotMatch(detach, /CTM_STATE_SYNC_CLIENT_LEDGER_V2_ENABLED/);
  assert.match(worker, /case 'client-attached':/);
  assert.match(worker, /case 'client-detached':/);
  assert.doesNotMatch(worker, /STATE_SYNC_CLIENT_LEDGER_V2_ENABLED/);
});

// No call site outside
// diagnostics/dashboards may read the ledger's appliedSeq / ackReceivedSeq / appliedRevision.
// Repo-wide grep, not a scoped slice -- a NEW reader anywhere is exactly the regression this
// pin exists to catch. Every file that mentions any of the three names is enumerated below with
// a one-line reason; an unlisted file, or a listed file whose reads fall outside the allowlisted
// function, fails the test.
test('no non-diagnostic call site reads appliedSeq/ackReceivedSeq/appliedRevision', () => {
  const repoRoot = path.join(__dirname, '..');
  const FIELD_RE = /\b(appliedSeq|ackReceivedSeq|appliedRevision)\b/;

  // file -> reason this file is allowed to mention the fields at all.
  const ALLOWLIST = {
    'lib/state-sync/client-ledger.js':
      'the ledger itself -- these are its own fields, not an outside reader (targets readers, not the owner)',
    'lib/client-health-ingest.js':
      'sanitizeStateSync mirrors the ledger row shape into the client-health beacon row for the dashboard/HTTP beat -- diagnostics only, no decision reads it',
    'lib/resume-client-metrics.js':
      "a client-reported telemetry metric field that happens to share the name `appliedSeq` -- a resume-latency dashboard sanitizer, unrelated to the state-sync ledger's field of the same name",
    'lib/attachment-reconciler-wiring.js':
      "Doc compensation, explicitly NOT deleted: buildReconcilerInputs feeds the attachment reconciler's seq-lag rung (made it null-safe, not removed) -- measured first, retired in a separate change if census shows it dead",
  };

  const candidateFiles = ['server.js'];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(abs); continue; }
      if (entry.isFile() && entry.name.endsWith('.js')) candidateFiles.push(path.relative(repoRoot, abs));
    }
  })(path.join(repoRoot, 'lib'));

  const violations = [];
  for (const relFile of candidateFiles) {
    const source = fs.readFileSync(path.join(repoRoot, relFile), 'utf8');
    if (!FIELD_RE.test(source)) continue;
    const posixRel = relFile.split(path.sep).join('/');
    const allowedReason = ALLOWLIST[posixRel];
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!FIELD_RE.test(line)) continue;
      const trimmed = line.trim();
      // Skip comment-only lines (block-comment continuation `*` or `//`) -- prose mentioning the
      // field name is not a read of it.
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      const codePart = line.split('//')[0];
      if (!FIELD_RE.test(codePart)) continue;
      if (!allowedReason) {
        violations.push(`${posixRel}:${i + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepStrictEqual(violations, [], `unallowlisted reader(s) of appliedSeq/ackReceivedSeq/appliedRevision:\n${violations.join('\n')}`);
});
