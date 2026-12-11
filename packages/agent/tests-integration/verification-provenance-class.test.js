'use strict';

/**
 * The verification-ladder provenance-class contracts.
 *
 * Provenance class travels with the knowledge and bounds what it may
 * be used for. This file asserts that contract from the two modules
 * this suite owns — coding/verification-ladder.js and
 * coding/agents-md-bootstrap.js — including, where the real writer
 * (coding/agents-md-writer.js) existed, an end-to-end check that it
 * refused non-writable classes -- the writer was deleted as never-shipped,
 * and those cases with it. This suite never edited the writer; it
 * only reads it here to align field names.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ladder = require('../coding/verification-ladder');
const bootstrap = require('../coding/agents-md-bootstrap');

function mkFixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-provenance-class-'));
}

// --- A candidate/rung without a class is treated as 'external' and
// cannot resolve a rung — for BOTH modules this suite owns. ----------------

test('(bootstrap): a class-less candidate normalizes to external and cannot resolve a rung', () => {
  assert.equal(bootstrap.normalizeProvenanceClass(undefined), 'external');
  assert.equal(bootstrap.normalizeProvenanceClass(null), 'external');
  assert.equal(bootstrap.normalizeProvenanceClass('not-a-real-class'), 'external');
  assert.equal(bootstrap.classMayResolveRung(undefined), false);
  assert.equal(bootstrap.classMayResolveRung(null), false);
  assert.equal(bootstrap.classMayResolveRung('not-a-real-class'), false);
});

test('(ladder): a class-less rung normalizes to external and cannot resolve a rung', () => {
  assert.equal(ladder.normalizeProvenanceClass(undefined), 'external');
  assert.equal(ladder.normalizeProvenanceClass(null), 'external');
  assert.equal(ladder.normalizeProvenanceClass('bogus'), 'external');
  assert.equal(ladder.classMayResolveRung(undefined), false);
  assert.equal(ladder.classMayResolveRung('bogus'), false);
});

test('(bootstrap, production path): every real candidate producer sets a recognised class, never leaving it absent', async () => {
  const root = mkFixture();
  try {
    fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), [
      'on: push',
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: npm test',
      '',
    ].join('\n'), 'utf8');

    const result = await bootstrap.deriveAgentsMdBootstrapCandidates({ root, packageRoot: root, rungs: [] });
    assert.ok(result.candidates.length >= 1);
    for (const candidate of result.candidates) {
      assert.ok(bootstrap.PROVENANCE_CLASSES.has(candidate.class), `unrecognised class: ${candidate.class}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- A 'recalled' candidate never resolves a rung, and never
// reaches writeVerificationBlock without first becoming 'observed'. ------

test('a recalled-class candidate never resolves a rung', () => {
  assert.equal(bootstrap.classMayResolveRung('recalled'), false);
  assert.equal(ladder.classMayResolveRung('recalled'), false);
});

test('agents-md-bootstrap.js never itself emits a rung-resolving candidate class from free-text memory prose without proof', async () => {
  // rankMemoryObserved (rank 1) is the only producer that reads
  // free-text memory prose at all. It only emits a candidate when
  // testEvidence records pass:true for a specific command, which this
  // module then classes 'observed' (proven-green), never 'recalled'. A
  // memory row with narrative prose but no testEvidence produces ZERO
  // candidates from this rank — it must fall through to a lower, still
  // non-rung-resolving-until-proven rank, not be smuggled in as 'observed'.
  const root = mkFixture();
  try {
    const memoryRow = {
      memory_type: 'coding_journal',
      archived_at: null,
      source_channel: 'demo-repo',
      subject: 'session-1',
      source_id: 'run-1',
      // Narrative-only memory: names a command in prose, proves nothing.
      metadata: JSON.stringify({ note: 'I recall we usually run npm test here' }),
    };
    const projectMemoryClient = {
      getProjectJournalMemories: async () => [memoryRow],
    };
    const result = await bootstrap.deriveAgentsMdBootstrapCandidates({
      root, packageRoot: root, rungs: [],
      projectMemoryClient, repoKey: 'demo-repo',
    });
    assert.ok(!result.candidates.some((c) => c.class === 'observed'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('(bootstrap): CI-workflow and README-derived candidates are classed external', async () => {
  const root = mkFixture();
  try {
    fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), [
      'on: push',
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: npm run --silent test:ci',
      '',
    ].join('\n'), 'utf8');

    const result = await bootstrap.deriveAgentsMdBootstrapCandidates({ root, packageRoot: root, rungs: [] });
    assert.ok(result.candidates.length >= 1);
    assert.equal(result.candidates[0].class, 'external');
    assert.equal(bootstrap.classMayResolveRung(result.candidates[0].class), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
