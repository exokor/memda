'use strict';

// A stale-tab regression: while the running
// primary was older than the code on disk, every client was told backendRestartRequired=true,
// so any tab that hid (or went blurred-idle) self-reported geometryOwnerEligible=false. The
// server treated that flag as an ABSOLUTE ownership ban:
//   - handleClientInfo demoted the owner ('restart-required-stale-tab') even when it was the
//     ONLY viewer, killing the in-flight activation each time the user tabbed away;
//   - _electPrimaryViewer returned null (all viewers filtered), so the sole visible tab was
//     rendered as a SECONDARY (dimensions_mismatch);
//   - the claim handler hard-threw 'owner-ineligible', so the tab could never re-own.
// Net: the session could have NO geometry owner and terminal input stayed
// locked until the next primary restart.
//
// The contract under test: ineligibility is RELATIVE, never absolute. A stale tab loses
// arbitration to any eligible viewer, but a sole stale viewer still owns the terminal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { staleOwnerArbitration } = require('../lib/geometry-focus-owner');
const { createSessionGeometryAuthorityAdapter } = require('../lib/session-runtime/geometry-authority-adapter');

test('staleOwnerArbitration: eligible candidates always allowed', () => {
  assert.deepEqual(
    staleOwnerArbitration({ candidateEligible: true, eligibleCompetitorExists: true }),
    { allowed: true, reason: 'eligible' },
  );
  // Absent clientBuild info (older clients) counts as eligible, matching the
  // `!== false` convention every server-side consumer of the flag uses.
  assert.deepEqual(
    staleOwnerArbitration({ candidateEligible: undefined, eligibleCompetitorExists: true }),
    { allowed: true, reason: 'eligible' },
  );
});

test('staleOwnerArbitration: stale candidate loses only to an eligible competitor', () => {
  assert.deepEqual(
    staleOwnerArbitration({ candidateEligible: false, eligibleCompetitorExists: true }),
    { allowed: false, reason: 'eligible-competitor' },
  );
  assert.deepEqual(
    staleOwnerArbitration({ candidateEligible: false, eligibleCompetitorExists: false }),
    { allowed: true, reason: 'sole-viewer-fallback' },
  );
});

// --- behavioral: _electPrimaryViewer extracted from server.js ---

const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const geometryAuthoritySource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-geometry-authority-handler.js'), 'utf8');

function electionContext(viewers, session) {
  if (!Array.isArray(session.clients)) session.clients = viewers.map(viewer => viewer.ws);
  const geometry = createSessionGeometryAuthorityAdapter({
    authority: {
      lease: () => ({}),
      recordDimensions: () => ({ status: 'noop' }),
      viewers: () => viewers,
      primaryClient: () => null,
    },
  });
  return () => geometry.electPrimary(session, 's1', {
    focusOwnerEnabled: true,
    hysteresisEnabled: false,
    gridProvenance: false,
    mayHoldFocus: () => true,
    staleOwnerDecision: staleOwnerArbitration,
  });
}

test('a sole geometry-ineligible viewer is still elected primary (never a null owner)', () => {
  const staleWs = { readyState: 1, clientBuild: { geometryOwnerEligible: false } };
  const viewers = [{ ws: staleWs, cols: 168, rows: 46, source: 'measured', interactAt: 10 }];
  const elect = electionContext(viewers, {});
  const primary = elect();
  assert.ok(primary, 'sole viewer must be elected even while geometry-ineligible');
  assert.equal(primary.ws, staleWs);
});

test('an eligible viewer always beats a geometry-ineligible one, regardless of recency', () => {
  const staleWs = { readyState: 1, clientBuild: { geometryOwnerEligible: false } };
  const freshWs = { readyState: 1, clientBuild: { geometryOwnerEligible: true } };
  const viewers = [
    { ws: staleWs, cols: 168, rows: 46, source: 'measured', interactAt: 100 },
    { ws: freshWs, cols: 168, rows: 46, source: 'measured', interactAt: 1 },
  ];
  const elect = electionContext(viewers, {});
  const primary = elect();
  assert.ok(primary);
  assert.equal(primary.ws, freshWs, 'eligible viewer must win arbitration over the stale tab');
});

// --- wiring pins: the two absolute-ban sites must consult competitor existence ---

test('handleClientInfo demotes a stale owner only when an eligible replacement viewer exists', () => {
  const start = serverSource.indexOf('function handleClientInfo(');
  const end = serverSource.indexOf('function handleClientTheme(');
  const block = serverSource.slice(start, end > start ? end : start + 4000);
  assert.match(
    block,
    /geometryOwnerEligible === false[\s\S]*_sessionHasEligibleGeometryCandidate[\s\S]*_handoffGeometryFocusAfterDeparture/,
    'the stale-client demote must be gated on an eligible replacement existing',
  );
  assert.match(
    block,
    /geometry-focus-owner-retained[\s\S]*sole-viewer-stale-fallback/,
    'retaining the sole stale owner must be countable in the diagnostics ring',
  );
});

test('the v2 claim handler rejects an ineligible claimant only when an eligible viewer is present', () => {
  const start = geometryAuthoritySource.indexOf('function handleSessionGeometryClaim(');
  const end = geometryAuthoritySource.indexOf('module.exports');
  const block = geometryAuthoritySource.slice(start, end > start ? end : start + 8000);
  assert.match(
    block,
    /geometryOwnerEligible === false\s*&&[\s\S]{0,200}_sessionHasEligibleGeometryCandidate/,
    "'owner-ineligible' must be a lost arbitration, not an absolute ban",
  );
});
