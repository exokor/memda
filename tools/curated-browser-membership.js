'use strict';

const CURATED_FULL_FILE_MEMBERS = Object.freeze([
  'packages/ctm/tests/rendering/scenarios/cell-validation.spec.js',
  'packages/ctm/tests/rendering/scenarios/column-reflow.spec.js',
  'packages/ctm/tests/rendering/scenarios/scroll-sanctity.spec.js',
  'packages/ctm/tests/rendering/scenarios/models-gateways.spec.js',
  'packages/ctm/tests/rendering/scenarios/resume-narration.spec.js',
  'packages/ctm/tests/rendering/scenarios/terminal-scroll-native-first.spec.js',
  'packages/ctm/tests/rendering/scenarios/terminal-scrollback-never-wiped.spec.js',
  'packages/ctm/tests/rendering/scenarios/terminal-history-top-edge-seam.spec.js',
  'packages/ctm/tests/rendering/scenarios/conversation-view-no-phantom-space.spec.js',
  'packages/ctm/tests/rendering/scenarios/conversation-scroll-to-beginning.spec.js',
  'packages/ctm/tests/rendering/scenarios/sidebar-worker-nesting.spec.js',
  // The routed-worker off-pick chip tests split out of sidebar-worker-nesting.spec.js to keep it
  // under the 1500-line cap; they stay in this lane with their former file, or the split would
  // quietly drop curated coverage.
  'packages/ctm/tests/rendering/scenarios/routed-worker-off-pick-chip.spec.js',
  'packages/ctm/tests/rendering/scenarios/active-computer-filter.spec.js',
  'packages/ctm/tests/rendering/scenarios/coding-agents-delegated-workers.spec.js',
  'packages/ctm/tests/rendering/scenarios/review-hub-tree.spec.js',
  'packages/ctm/tests/rendering/scenarios/review-doc-annotate.spec.js',
  'packages/ctm/tests/rendering/scenarios/mobile-status-parity.spec.js',
  // The scroll-nav Top/Latest jump cluster.
  'packages/ctm/tests/rendering/scenarios/mobile-scroll-nav.spec.js',
  // Phone landscape: the reading anchor survives portrait<->landscape, the keyboard and a burst
  // of interleaved resizes.
  'packages/ctm/tests/rendering/scenarios/mobile-landscape.spec.js',
  // The landscape side panel split out of
  // mobile-landscape.spec.js to keep both under the 1500-line cap (shared fixture:
  // tests/rendering/helpers/phone-landscape-fixture.js) — same lane, so the split does not quietly
  // drop curated coverage.
  'packages/ctm/tests/rendering/scenarios/mobile-landscape-panel.spec.js',
  // The scroll-nav Prev/Next steps + sticky Show less, split out of
  // mobile-scroll-nav.spec.js to keep both under the 1500-line cap — keep them in the same lane so the
  // split does not quietly drop curated coverage.
  'packages/ctm/tests/rendering/scenarios/mobile-scroll-nav-steps.spec.js',
  'packages/ctm/tests/rendering/scenarios/mobile-home-layout.spec.js',
  // A relayed refusal's sentence lands on the card; the page is not blocked.
  'packages/ctm/tests/rendering/scenarios/mobile-owner-ask-relay.spec.js',
  'packages/ctm/tests/rendering/scenarios/mobile-memda-layout.spec.js',
  'packages/ctm/tests/rendering/scenarios/mobile-ergonomics.spec.js',
  // The program head's "Open main session" door.
  'packages/ctm/tests/rendering/scenarios/mobile-program-em-door.spec.js',
  // The phone's update-notice sheet proof.
  'packages/ctm/tests/rendering/scenarios/mobile-update-notice.spec.js',
  'packages/ctm/tests/rendering/scenarios/lead-picker-brain-outage.spec.js',
  // The phone's review routing proof.
  'packages/ctm/tests/rendering/scenarios/mobile-cross-box-review.spec.js',
  // An unreachable box reads "Can't reach", and Try again reports its outcome.
  'packages/ctm/tests/rendering/scenarios/mobile-unreachable.spec.js',
  // The Access page renders plugin access rows from descriptors; route-stubbed, no provider.
  'packages/ctm/tests/rendering/scenarios/setup-plugin-access.spec.js',
  // Re-picking the current session from Recent brings its sidebar row and tab into view.
  'packages/ctm/tests/rendering/scenarios/recent-open-reveal.spec.js',
  // Session cleanup search + controls: route-stubbed.
  'packages/ctm/tests/rendering/scenarios/session-cleanup-search.spec.js',
  'packages/ctm/tests/rendering/scenarios/worktree-delete-progress.spec.js',
  // A hostile project name renders as text; route-stubbed.
  'packages/ctm/tests/rendering/scenarios/project-name-escape.spec.js',
  // The Conv view's "Owner view | Everything" pill + folded turn-activity strip;
  // route-stubbed (contract-v4 whole-turn mock). Promoted here from playwright.config.js's
  // inline `curated` append, which left this single source of truth and the pinned
  // test-gate-classes list out of sync.
  'packages/ctm/tests/rendering/scenarios/turn-activity-strip.spec.js',
  // Memda activity panel (unbounded step list, retry history under the header, collapsed tool groups);
  // the same panel turn-activity-strip.spec.js covers, on the harness's own route-free dev server.
  'packages/ctm/tests/rendering/scenarios/memda-session-activity-panel.spec.js',
  // The browser proof of the drag/highlight/copy path -- a reader/scroll spec, like the
  // terminal-history-top-edge-seam.spec.js sibling this lane already carries. It was matched by no
  // gated project (`full` only), which pushed bin/render-ungated-lint.js past its baseline.
  'packages/ctm/tests/rendering/scenarios/unified-history-seam-select.spec.js',
  // Latest turn open, answer
  // previews, one card per turn, named log/articles, keyboard toggles; direct-DB seeded like the
  // conversation-view-no-phantom-space.spec.js sibling above.
  'packages/ctm/tests/rendering/scenarios/conversation-ux-turns.spec.js',
  // Follow-bottom through placeholder settling (+ the placeholder-storm meta-test), Jump to latest,
  // the delayed Updating… pill; v4-mock primed like the conversation-windowing.spec.js family.
  'packages/ctm/tests/rendering/scenarios/conversation-ux-scroll.spec.js',
  // The phone composer's inline image placeholders: a pasted photo lands as '[Image #N]' at the
  // caret, one Backspace removes the whole token, and Send expands every token where it sits.
  // Route-stubbed (upload + remote-message stubs), like the mobile-update-notice.spec.js sibling.
  'packages/ctm/tests/rendering/scenarios/phone-composer-image-inline.spec.js',
]);

const CURATED_PLAYWRIGHT_TEST_MATCH = Object.freeze(CURATED_FULL_FILE_MEMBERS.map((file) => (
  file.replace('packages/ctm/tests/rendering/', '')
)));

// Finite fixture owners, not a blanket exemption for browser helpers.
const DEV_SERVER_OWNER = Object.freeze({
  input: 'packages/ctm/tests/rendering/helpers/dev-server.js',
  tests: Object.freeze([
    'packages/ctm/tests-integration/render-dev-server-identity.test.js',
    'packages/ctm/tests-integration/orphan-reaper.test.js',
    'packages/ctm/tests/rendering/scenarios/reconnect.spec.js',
  ]),
});
const TERMINAL_HELPER_OWNER = Object.freeze({
  input: 'packages/ctm/tests/rendering/helpers/terminal-helpers.js',
  tests: Object.freeze([
    'packages/ctm/tests/terminal-marker-buffer-probe.test.js',
    'packages/ctm/tests/rendering/scenarios/codex-durable-final.spec.js',
    'packages/ctm/tests/rendering/scenarios/session-status-typing.spec.js',
  ]),
});
// This list must match tests/test-contracts.json's `ctm-served-shell.inputs` element for element
// (five entries): validateRepairCoverage below compares the two by JSON equality, so a mismatch in
// EITHER direction throws `invalid repairCoverage owner ctm-served-shell` and the test planner builds
// no plan at all. Do not re-add `public/js/index/**/*.js`: `public/**/*.js` already covers index.html's
// last inline script (public/js/index/init-01.js), and a redundant extra entry broke this
// equality once already.
const SERVED_SHELL_INPUTS = Object.freeze(['packages/ctm/public/index.html', 'packages/ctm/public/**/*.css', 'packages/ctm/public/**/*.js', 'packages/ctm/workers/**/*.js', 'packages/ctm/lib/history-*.js']);
// The project directory as THIS tree spells it, read off the (path-mapped) first input: the export maps
// tests/test-contracts.json's `command` the same way, so the equality below holds in both trees.
const SERVED_SHELL_PROJECT = SERVED_SHELL_INPUTS[0].slice(0, SERVED_SHELL_INPUTS[0].indexOf('/public/'));
const SERVED_SHELL_OWNER = Object.freeze({
  id: 'ctm-served-shell', component: 'ctm-browser', lane: 'browser',
  inputs: SERVED_SHELL_INPUTS,
  tests: Object.freeze(['packages/ctm/tests/rendering/**/*.spec.js']),
  command: `cd ${SERVED_SHELL_PROJECT} && npm run test:render`,
});

function validateRepairCoverage(contract) {
  if (!Object.hasOwn(contract, 'repairCoverage')) return false;
  if (contract.repairCoverage !== 'full-release-obligation'
    || !Object.entries(SERVED_SHELL_OWNER).every(([key, value]) => JSON.stringify(contract[key]) === JSON.stringify(value))) {
    throw new Error(`invalid repairCoverage owner ${contract.id || '<unknown>'}`);
  }
  return true;
}

function applyBrowserRepairPolicy(dispositions, inputs, { inventory, releaseReady, uncertainty = [], repairContracts = [], matches, knownComponents = [] } = {}) {
  const helperChanged = inputs.includes(DEV_SERVER_OWNER.input);
  const terminalHelperChanged = inputs.includes(TERMINAL_HELPER_OWNER.input);
  const wildcard = repairContracts.some(validateRepairCoverage)
    && dispositions.some(row => row.reasons.some(reason => reason?.manifest === SERVED_SHELL_OWNER.id));
  if (!helperChanged && !terminalHelperChanged && !wildcard) return dispositions;
  if (!releaseReady) throw new Error('browser repair policy requires complete release producer/checker');
  if (helperChanged && !DEV_SERVER_OWNER.tests.every(file => inventory.includes(file))) throw new Error('dev-server repair owner missing from discovered inventory');
  if (terminalHelperChanged && !TERMINAL_HELPER_OWNER.tests.every(file => inventory.includes(file))) throw new Error('terminal-helper repair owner missing from discovered inventory');
  if ((wildcard || terminalHelperChanged) && !CURATED_FULL_FILE_MEMBERS.every(file => inventory.includes(file))) throw new Error('curated browser repair owner missing from discovered inventory');
  const uncertain = uncertainty.some(item => !item || item.fallback !== 'component' || !item.component || item.component === 'browser'
    || (terminalHelperChanged && (typeof item.component !== 'string' || !Array.isArray(knownComponents) || !knownComponents.includes(item.component))));
  if (uncertain && !terminalHelperChanged) return dispositions;
  const owned = new Set([...(helperChanged ? DEV_SERVER_OWNER.tests : []), ...(terminalHelperChanged ? TERMINAL_HELPER_OWNER.tests : []), ...((wildcard || terminalHelperChanged) ? CURATED_FULL_FILE_MEMBERS : [])]);
  const rows = dispositions.map(original => {
    const row = owned.has(original.file) ? { ...original, disposition: 'run', reasons: [...original.reasons, { manifest: terminalHelperChanged ? 'terminal-helper-repair' : helperChanged ? 'render-dev-server-repair' : 'curated-browser-repair' }] } : original;
    if (uncertain || row.project !== 'browser' || row.disposition !== 'run' || owned.has(row.file)) return row;
    if (!row.reasons.length || !row.reasons.every(reason => {
      if (!reason) return false;
      if (terminalHelperChanged && reason.via === TERMINAL_HELPER_OWNER.input) {
        const prototype = Object.getPrototypeOf(reason);
        return (prototype === Object.prototype || prototype === null)
          && Object.hasOwn(reason, 'via') && Object.hasOwn(reason, 'depth')
          && Reflect.ownKeys(reason).every(key => ['via', 'depth'].includes(key))
          && ['via', 'depth'].every(key => Object.getOwnPropertyDescriptor(reason, key).enumerable)
          && Number.isSafeInteger(reason.depth) && reason.depth > 0;
      }
      if (helperChanged && reason.via === DEV_SERVER_OWNER.input && !Object.hasOwn(reason, 'manifest')) {
        return Object.keys(reason).every(key => ['via', 'depth'].includes(key))
          && (!Object.hasOwn(reason, 'depth') || (Number.isSafeInteger(reason.depth) && reason.depth > 0));
      }
      if (Object.keys(reason).some(key => !['via', 'manifest'].includes(key))) return false;
      return wildcard && reason.manifest === SERVED_SHELL_OWNER.id && inputs.includes(reason.via)
        && typeof matches === 'function' && matches(reason.via, SERVED_SHELL_OWNER.inputs);
    })) return row;
    return { ...row, disposition: 'deferred-full-release', obligation: 'complete-non-soak-browser-release', reasons: row.reasons };
  });
  return rows;
}

function selectUncuratedBrowserFiles(dispositions = [], { component = false, broad = false } = {}) {
  const curated = new Set(CURATED_FULL_FILE_MEMBERS);
  return Object.freeze(dispositions
    .filter((row) => row?.project === 'browser' && (component || broad || row.disposition === 'run'))
    .map((row) => row.file)
    .filter((file) => !curated.has(file)));
}

module.exports = { CURATED_FULL_FILE_MEMBERS, CURATED_PLAYWRIGHT_TEST_MATCH, selectUncuratedBrowserFiles, DEV_SERVER_OWNER, TERMINAL_HELPER_OWNER, SERVED_SHELL_OWNER, validateRepairCoverage, applyBrowserRepairPolicy };
