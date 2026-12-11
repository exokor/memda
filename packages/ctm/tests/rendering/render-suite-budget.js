'use strict';

const RESUME_NARRATION_TEST_TIMEOUTS_MS = Object.freeze({ N1: 120000, N2: 150000, N3: 120000 });
// The suite watchdog includes each existing test budget plus one minute for
// global setup/teardown. It is not a product latency acceptance threshold.
const RESUME_NARRATION_SUITE_TIMEOUT_MS = Object.values(RESUME_NARRATION_TEST_TIMEOUTS_MS)
  .reduce((sum, timeoutMs) => sum + timeoutMs, 60000);
const HISTORY_RENDER_GROUPS = Object.freeze({
  historySeam: Object.freeze({ cases: 7, defaultTimeoutMs: 60000, overridesMs: Object.freeze([120000, 120000]) }),
  nativeFirstWheel: Object.freeze({ cases: 5, defaultTimeoutMs: 60000, overridesMs: Object.freeze([120000, 120000, 120000]) }),
  neverWiped: Object.freeze({ cases: 2, defaultTimeoutMs: 60000, overridesMs: Object.freeze([]) }),
});
// The curated history command runs these 14 declared cases serially. This is a
// watchdog budget (case timeouts plus lifecycle headroom), not a product-latency
// relaxation or a change to any individual test's timeout.
const HISTORY_RENDER_SUITE_TIMEOUT_MS = Object.values(HISTORY_RENDER_GROUPS).reduce((sum, group) => {
  const overridden = group.overridesMs.length;
  return sum + ((group.cases - overridden) * group.defaultTimeoutMs)
    + group.overridesMs.reduce((groupSum, timeoutMs) => groupSum + timeoutMs, 0);
}, 60000);
// conversation-view-no-phantom-space.spec.js has one test() case
// and no per-test timeout override, so it runs at the config's default 60000ms
// body timeout. The suite ceiling is that body budget plus one minute of
// global setup/teardown headroom, same shape as the other curated ceilings
// above -- not a product-latency relaxation.
const CONVERSATION_PHANTOM_SPACE_TEST_TIMEOUT_MS = 60000;
const CONVERSATION_PHANTOM_SPACE_SUITE_TIMEOUT_MS = CONVERSATION_PHANTOM_SPACE_TEST_TIMEOUT_MS + 60000;
// conversation-scroll-to-beginning.spec.js
// has two test() cases and no per-test timeout override, so each runs at the config's default
// 60000ms body timeout. Same shape as the phantom-space ceiling above -- watchdog headroom, not a
// product-latency relaxation.
const CONVERSATION_SCROLL_TO_BEGINNING_TEST_COUNT = 2;
const CONVERSATION_SCROLL_TO_BEGINNING_TEST_TIMEOUT_MS = 60000 * CONVERSATION_SCROLL_TO_BEGINNING_TEST_COUNT;
// The phone render specs, and the case counts that drive the suite-timeout ceiling below. Only
// mobile-home-layout carries a per-test timeout override (180000ms); every other phone spec runs at
// the config's default. This is watchdog headroom, not a product-latency relaxation.
const PHONE_RENDER_SPEC_CASES = Object.freeze({
  'scenarios/mobile-home-layout.spec.js': 33,
  'scenarios/mobile-ergonomics.spec.js': 8,
  'scenarios/mobile-status-parity.spec.js': 3,
  'scenarios/mobile-scroll-nav.spec.js': 14,
  'scenarios/mobile-scroll-nav-steps.spec.js': 7,
  'scenarios/mobile-landscape.spec.js': 20,
  'scenarios/mobile-landscape-panel.spec.js': 11,
});
const PHONE_RENDER_SPEC_TIMEOUT_OVERRIDES_MS = Object.freeze({
  'scenarios/mobile-home-layout.spec.js': Object.freeze([180000]),
  'scenarios/mobile-ergonomics.spec.js': Object.freeze([]),
  'scenarios/mobile-status-parity.spec.js': Object.freeze([]),
  'scenarios/mobile-scroll-nav.spec.js': Object.freeze([]),
  'scenarios/mobile-scroll-nav-steps.spec.js': Object.freeze([]),
  'scenarios/mobile-landscape.spec.js': Object.freeze([]),
  'scenarios/mobile-landscape-panel.spec.js': Object.freeze([]),
});
const PHONE_RENDER_SUITE_TIMEOUT_MS = Object.entries(PHONE_RENDER_SPEC_CASES).reduce((sum, [spec, cases]) => {
  const overridesMs = PHONE_RENDER_SPEC_TIMEOUT_OVERRIDES_MS[spec];
  return sum + ((cases - overridesMs.length) * 60000)
    + overridesMs.reduce((specSum, timeoutMs) => specSum + timeoutMs, 0);
}, 0);
const CURATED_CORE_SUITE_TIMEOUT_MS = 21 * 60000;
// The consolidated curated command is serial (workers: 1): its ceiling covers
// selected test-body caps, one minute of lifecycle slack, and no performance
// target. The three projects below share a single Playwright global setup.
const CURATED_RENDER_SUITE_TIMEOUT_MS = CURATED_CORE_SUITE_TIMEOUT_MS
  + RESUME_NARRATION_SUITE_TIMEOUT_MS
  + HISTORY_RENDER_SUITE_TIMEOUT_MS
  + CONVERSATION_PHANTOM_SPACE_TEST_TIMEOUT_MS // Spec joined the curated project
  + CONVERSATION_SCROLL_TO_BEGINNING_TEST_TIMEOUT_MS // scroll-to-beginning spec joined the curated project
  + PHONE_RENDER_SUITE_TIMEOUT_MS // The phone specs joined the curated project (eight spec files since the landscape spec was split in two)
  + (3 * 60000) // selected latency cat + paused-indexer and Escape UI contracts
  + 60000; // one setup/teardown allowance
const DEFAULT_GLOBAL_TIMEOUT_MS = 20 * 60000;

function resolveRenderGlobalTimeout({ env = process.env } = {}) {
  // Preserve the pre-existing config's soak branch verbatim. It intentionally has
  // different coercion semantics from the normal branch below.
  if (env.SOAK_DURATION_MINUTES) {
    return Number(env.CTM_RENDER_GLOBAL_TIMEOUT_MS)
      || (parseInt(env.SOAK_DURATION_MINUTES) + 10) * 60000;
  }
  const explicit = Number(env.CTM_RENDER_GLOBAL_TIMEOUT_MS);
  return Number.isFinite(explicit) && explicit > 0 ? explicit : DEFAULT_GLOBAL_TIMEOUT_MS;
}

module.exports = {
  RESUME_NARRATION_TEST_TIMEOUTS_MS,
  RESUME_NARRATION_SUITE_TIMEOUT_MS,
  HISTORY_RENDER_GROUPS,
  HISTORY_RENDER_SUITE_TIMEOUT_MS,
  CONVERSATION_PHANTOM_SPACE_TEST_TIMEOUT_MS,
  CONVERSATION_PHANTOM_SPACE_SUITE_TIMEOUT_MS,
  CONVERSATION_SCROLL_TO_BEGINNING_TEST_TIMEOUT_MS,
  PHONE_RENDER_SPEC_CASES,
  PHONE_RENDER_SUITE_TIMEOUT_MS,
  CURATED_CORE_SUITE_TIMEOUT_MS,
  CURATED_RENDER_SUITE_TIMEOUT_MS,
  resolveRenderGlobalTimeout,
};
