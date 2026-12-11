'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const metrics = require('../lib/memda-history-repair-metrics');

test('history repair metrics accept only bounded known counters', () => {
  metrics.resetForTests();
  metrics.record({
    memda_history_audit_flip_total: 2,
    memda_history_jump_present_click_total: 1,
    unknown_counter: 100,
  });
  assert.deepEqual(metrics.snapshot(), {
    memda_history_audit_flip_total: 2,
    memda_history_adopted_island_total: 0,
    memda_history_prepend_novisible_total: 0,
    memda_history_scrollback_dropped_total: 0,
    memda_history_jump_present_click_total: 1,
    memda_conv_order_inversion_total: 0,
    memda_turn_failed_total: {
      internal: 0,
      provider: 0,
    },
    memda_projection_repair_total: {
      dispatched: 0,
      repaired: 0,
      noop: 0,
      deferred: 0,
      failed: 0,
      budget_exhausted: 0,
    },
    invalid_manifests: [],
    oldest_invalid_age_seconds: 0,
    invalid_manifest_alert: false,
    // Distinguishes "needs re-import"
    // (suspect) from "needs a repair sweep pass" (invalid_*/stale) in the health payload.
    suspectManifests: 0,
  });
});
