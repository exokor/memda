'use strict';

// memory/consolidation.js's stale-journal archive pass used to
// call brain.archiveMemoryIfUnrecalled(...) directly instead of routing it through
// _write()/brainWrite() like every other write in the module. Split into its own
// tests-integration file (not tests/memory-consolidation.test.js) because this test
// needs the REAL brain singleton (require('../brain')) — not the module's own
// fakeBrain() fixture — to exercise _write()'s `brain === _realBrain` branch; that
// require makes it a "requires-heavy-module" test per the tier-placement lint, even
// though it opens no DB (test-tier-lint's own classification, not this file's choice).

const test = require('node:test');
const assert = require('node:assert/strict');

const { runMemoryConsolidation } = require('../memory/consolidation');

function allowedGates() {
  return {
    lease: { acquire: () => ({ acquired: true, release() {} }) },
    loadGate: () => ({ ok: true }),
    budgetGate: () => ({ ok: true }),
    activeSessionIds: async () => ({ ok: true, sessionIds: new Set() }),
  };
}

test('stale-journal archive routes through brainWrite, not a direct brain.archiveMemoryIfUnrecalled call', async () => {
  // When options.brain IS the real singleton (require('../brain')), consolidation.js's
  // _write() helper routes every write through brainWrite() instead of calling the
  // fake brain directly (see the module's own header comment on _write). With no DB
  // open and no brain owner reachable, brainWrite() must throw
  // MEMDA_BRAIN_WRITE_UNAVAILABLE for ANY write it actually routes — so a stale-journal
  // archive that reaches this point without throwing proves it bypassed the seam and
  // called brain.archiveMemoryIfUnrecalled() directly.
  const realBrain = require('../brain');
  const originalCandidates = realBrain.listMemoryConsolidationCandidates;
  const originalStale = realBrain.listStaleUnrecalledJournals;
  const originalArchive = realBrain.archiveMemoryIfUnrecalled;
  let archiveCalledDirectly = false;
  realBrain.listMemoryConsolidationCandidates = () => [];
  realBrain.listStaleUnrecalledJournals = () => ([{ id: 'stale-real', timestamp: '2026-05-01T00:00:00.000Z' }]);
  realBrain.archiveMemoryIfUnrecalled = () => { archiveCalledDirectly = true; return true; };
  try {
    await assert.rejects(
      () => runMemoryConsolidation({
        brain: realBrain,
        now: () => Date.parse('2026-07-16T12:00:00.000Z'),
        ...allowedGates(),
      }),
      (error) => error.code === 'MEMDA_BRAIN_WRITE_UNAVAILABLE',
    );
    assert.equal(archiveCalledDirectly, false, 'archiveMemoryIfUnrecalled must be reached only through brainWrite, never called on brain directly');
  } finally {
    realBrain.listMemoryConsolidationCandidates = originalCandidates;
    realBrain.listStaleUnrecalledJournals = originalStale;
    realBrain.archiveMemoryIfUnrecalled = originalArchive;
  }
});
