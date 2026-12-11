'use strict';

// The standard model context windows, in tokens, smallest first. A leaf with no requires: the token
// usage summary (lib/session-token-usage.js) snaps observed context to these tiers, and the program
// lane outcome ledger (lib/program/lane-outcome.js) reads the first tier as its long-context bound.
// The ledger takes the number from here, not from session-token-usage.js, so a test that loads a
// program module does not also load the transcript scanners and model tables behind the summary
// (lint/test-reach-baseline.json hubFilesOver25Pct).
const CTX_WINDOW_TIERS = Object.freeze([200000, 1000000, 2000000, 5000000, 10000000]);

module.exports = { CTX_WINDOW_TIERS, STANDARD_CTX_WINDOW: CTX_WINDOW_TIERS[0] };
