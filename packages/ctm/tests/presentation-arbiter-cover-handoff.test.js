'use strict';

// Incident: after the reconnect refactor a `lifecycle` decision
// became reachable for the ACTIVE session. index.html's dom adapter only resolves a container for
// the connection family, so when the decision moved connection -> lifecycle, applyPresentation
// found no container and ran neither renderCover nor removeCover: #reconnect-overlay kept
// `.active` + data-reconnect-presentation="connecting" while the socket was open and subscribed
// (`client-reconnect-overlay-stuck` beacons), and the stale dataset fed the next verdict. The
// adapter must own every surface it renders: a decision that is NOT the connection family must
// tear the connection cover down, whatever kind won.

const assert = require('node:assert/strict');
const test = require('node:test');

const CtmPresentation = require('../public/js/presentation-arbiter.js');

function makeDom() {
  const connectionContainer = { id: 'reconnect-overlay', active: false, presentation: 'hidden' };
  const calls = [];
  const dom = {
    // Mirrors index.html: a container only for the connection family.
    getCoverContainer: (kind) => (kind === 'connection' || kind === 'restart' || kind == null) ? connectionContainer : null,
    renderCover: (cover, container) => { calls.push(['render', cover.kind]); container.active = true; container.presentation = cover.presentation || cover.kind; },
    removeCover: (container) => { calls.push(['remove']); container.active = false; container.presentation = 'hidden'; },
  };
  return { dom, connectionContainer, calls };
}

test('a lifecycle decision after a connection cover REMOVES the connection cover', () => {
  const { dom, connectionContainer, calls } = makeDom();
  const store = CtmPresentation.createPresentationStore({ dom, renderSession: () => {} });
  // Incident order: the active session is ALREADY restoring (its own lifecycle cover is up) when
  // the socket drops and then recovers -- no null decision ever occurs in between.
  store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  store.setActiveSession('s1');

  store.updatePresentationState({ connection: 'connecting' });
  assert.equal(connectionContainer.active, true, 'connecting outranks lifecycle and paints the connection cover');

  // The socket recovers while the session is still restoring: the winning decision is now the
  // session's own lifecycle cover, not the connection family.
  store.updatePresentationState({ connection: 'live' });
  const decision = store.getDecision();
  assert.equal(decision.cover?.kind, 'lifecycle', 'precondition: lifecycle wins once connection is live');

  assert.equal(connectionContainer.active, false,
    'the connection cover must be torn down when the decision leaves the connection family');
  assert.equal(connectionContainer.presentation, 'hidden');
  assert.ok(calls.some((c) => c[0] === 'remove'), 'removeCover must run on the connection container');
});

test('a null decision after a connection cover removes it too (unchanged contract)', () => {
  const { dom, connectionContainer } = makeDom();
  const store = CtmPresentation.createPresentationStore({ dom, renderSession: () => {} });
  store.updatePresentationState({ connection: 'stuck' });
  assert.equal(connectionContainer.active, true);
  store.updatePresentationState({ connection: 'live' });
  assert.equal(connectionContainer.active, false);
});

test('a throwing renderSession/renderCover is reported and does not abort the store update', () => {
  const reported = [];
  const dom = {
    getCoverContainer: () => ({}),
    renderCover: () => { throw new Error('render boom'); },
    removeCover: () => {},
  };
  const store = CtmPresentation.createPresentationStore({
    dom,
    renderSession: () => { throw new Error('session boom'); },
    onRenderError: (err, ctx) => reported.push(String(err.message) + ':' + ctx.surface),
  });
  store.updateSessionPresentation('s1', { lifecycle: 'loading' });
  store.setActiveSession('s1');
  assert.doesNotThrow(() => store.updatePresentationState({ connection: 'connecting' }));
  assert.equal(store.getState().connection, 'connecting', 'state must still advance');
  assert.ok(reported.length >= 1, 'render failures are REPORTED, never swallowed and never fatal');
});
