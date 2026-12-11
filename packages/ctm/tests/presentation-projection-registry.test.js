'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const registry = require('../public/js/presentation-projection-registry');
const Presentation = require('../public/js/presentation-arbiter');
const {
  classifiedPresentationFunctions,
  countsForConfig,
  verifyNonOccludingFunctionsExist,
} = require('../bin/occluding-dom-writer-lint');

test('registry captures implementations and replaces globals with arbiter dispatchers', () => {
  const calls = [];
  const root = {
    _renderResumeChip(value) { calls.push(['impl', this, value]); return value + 1; },
  };
  const store = Presentation.createPresentationStore({});
  const result = registry.installOn(root, store);
  assert.ok(result.installed >= 1);
  assert.ok(result.missing.includes('showUpdateBanner'));
  assert.equal(root._renderResumeChip.call(root, 4), 5);
  assert.equal(calls[0][1], root);
  assert.equal(root.__ctmPresentationStore, store);
});

test('registry declares update and resume-chip writers without a snapshot-write mask', () => {
  for (const name of [
    'showUpdateBanner', '_renderResumeChip',
    'showSessionEscalationBanner', 'dismissSessionEscalationBanner',
    'showTrainingReviewModal',
  ]) assert.ok(registry.REGISTERED_PROJECTION_WRITERS.includes(name), name);
  assert.equal(registry.REGISTERED_PROJECTION_WRITERS.some((name) => /activation.*cover|cover.*activation/i.test(name)), false);
});

test('registry explicitly classifies non-occluding names that match writer vocabulary', () => {
  assert.deepEqual(
    Object.keys(registry.NON_OCCLUDING_PRESENTATION_FUNCTIONS).sort(),
    [
      '_clearConversationHistoryBanner',
      '_hideConversationNewerChip',
      '_renderChatStopChip',
      '_renderEmptyStateChipsIfNeeded',
      '_setConversationHistoryBanner',
      '_setLoadingOverlayLabel',
      '_showConversationNewerChip',
      'renderAwayBanner',
      'renderLineageBanner',
      'renderProviderBanner',
      'renderSessionInterventionChip',
      'renderUsageLimitChip',
      'renderedFrameCoversManifest',
      'showBoundaryChip',
    ],
  );
  for (const reason of Object.values(registry.NON_OCCLUDING_PRESENTATION_FUNCTIONS)) {
    assert.equal(typeof reason, 'string');
    assert.ok(reason.length > 8 && reason.length <= 160);
  }
});

// Every NON_OCCLUDING_PRESENTATION_FUNCTIONS name must still be a real function
// definition somewhere the occluding-dom-writer lint scans -- otherwise a rename or delete
// leaves a stale classification that silently exempts nothing forever, and the reason string
// alone (checked above) can't catch that.
test('every classified name resolves to a real function the lint actually scans', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const config = {
    roots: ['public/index.html', 'public/js'],
    exclude: ['public/js/presentation-arbiter.js'],
    projectionRegistry: 'public/js/presentation-projection-registry.js',
    writeVerbs: ['show', 'dismiss', 'render', 'set', 'clear', 'install', 'hide', 'mark', 'queue', 'force', 'release', 'ensure', 'arm', 'run', 'schedule'],
    coverNouns: ['Overlay', 'Cover', 'Banner', 'Modal', 'Backstop', 'Chip'],
  };
  // Must not throw for the real, currently-checked-in registry.
  assert.doesNotThrow(() => classifiedPresentationFunctions(projectRoot, config));
  assert.doesNotThrow(() => countsForConfig(projectRoot, config));
});

test('an unknown classified name fails the lint instead of silently exempting nothing', () => {
  const projectRoot = path.resolve(__dirname, '..');
  const config = {
    roots: ['public/index.html', 'public/js'],
    exclude: ['public/js/presentation-arbiter.js'],
  };
  // Calls verifyNonOccludingFunctionsExist directly (in-memory) -- no disk fixture needed,
  // since it takes the classification object as a plain argument rather than loading it via
  // require() the way classifiedPresentationFunctions does.
  assert.throws(
    () => verifyNonOccludingFunctionsExist(projectRoot, config, {
      thisFunctionDoesNotExistAnywhere: 'A deliberately bogus classification for this test.',
    }),
    /thisFunctionDoesNotExistAnywhere/,
  );
});
