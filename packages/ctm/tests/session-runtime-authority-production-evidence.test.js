'use strict';
// @test-inputs: ../../shared/storage/contract.js ../db.js ../db/ ../lib/db-domains.js ../lib/read-pool-op-registry.js ../workers/read-pool-worker.js ../workers/read-pool-worker/
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
// (file-size cap design): a source read goes through the logical-source reader, so a
// split entry (`db.js`, `workers/read-pool-worker.js`) composes to the text it always meant, while an
// unsplit file still reads as the plain on-disk text. Without this, an entry that was split after the
// assertions were written reads as its loader and the test goes red on layout, not on behaviour.
const { readLogicalSource } = require('./helpers/source-slice');

const ROOT = path.join(__dirname, '..');
const repoFile = (...parts) => readLogicalSource(path.join(ROOT, '..', ...parts));
const file = (...parts) => readLogicalSource(path.join(ROOT, ...parts));

test('v20 evidence is writable through the DB owner and readable through the bounded read pool', () => {
  const contract = repoFile('shared', 'storage', 'contract.js');
  // db.js and the read-pool worker are split entries: read the PRE-SPLIT program each stands for.
  const { readLogicalSource } = require('./helpers/source-slice');
  const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs().ctm;
  const db = readLogicalSource(`${CTM_DIR}/db.js`);
  const domains = file('lib', 'db-domains.js');
  const registry = file('lib', 'read-pool-op-registry.js');
  const worker = readLogicalSource(`${CTM_DIR}/workers/read-pool-worker.js`);

  assert.equal(/appendSessionRuntimeAuthorityObservation:\s*\{ kind: 'write',[^\n]*domain: 'telemetry'/.test(contract), true);
  assert.equal(db.includes('sessionRuntimeEvidence.appendAuthority'), true);
  assert.equal(/appendSessionRuntimeAuthorityObservation:\s*\(observation\)/.test(db), true);
  assert.equal(domains.includes("'appendSessionRuntimeAuthorityObservation'"), true);
  assert.equal(registry.includes('readSessionRuntimeAuthorityReadiness:'), true);
  assert.equal(worker.includes("case 'readSessionRuntimeAuthorityReadiness':"), true);
  assert.equal(worker.includes('runSessionRuntimeReadPoolOperation('), true);
});
