// @test-inputs: ../../../lib/park-composer-draft.js ../../../lib/ws/lifecycle.js ../../../server.js ../../../public/js/terminal/runtime-06.js ../../../server/
'use strict';
const S = require('../state');



function idleSession(overrides = {}) {
  return {
    id: 's1',
    state: 'live',
    liveStatus: 'idle',
    lastMeaningfulActivityAt: 1_000,
    createdAt: 0,
    lastActivatedAt: 0,
    rssMB: 100,
    queueDepth: 0,
    // The park draft verdict is the composer row read
    // from the headless mirror, never browser presence.
    composerDraft: 'empty',
    pinned: false,
    isActiveTab: false,
    isMru: false,
    hasPendingApproval: false,
    hasPendingInput: false,
    hasBackgroundShell: false,
    recentNonStatusActivityAt: 0,
    ...overrides,
  };
}
exports.idleSession = idleSession;
