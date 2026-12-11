'use strict';

// Dozens of
// sites across memda hardcoded a `|| 3456` (or `|| '3456'`) fallback for "where is CTM".
// This is the single source of truth for that fallback. It intentionally does NOT read an
// injectable `env` parameter — callers that need dependency-injected env for testability
// (e.g. coding/goal/ctm-goal-store-client.js, memory/ctm-context-client.js,
// coding/ctm-external-connector-client.js, coding/browser/ctm-browser-client.js) keep their
// own local `env.CTM_PORT || env.DEV_CTM_PORT || '3456'` resolution unchanged; see the
// precedence-preservation table in the accompanying notes for why those four sites were
// left untouched. Everything else that read straight from process.env with no DI wrapper can
// route its trailing fallback through here.
//
// Reads go through lib/env-flags.js (strFlag) rather than raw process.env — the flag-read
// lint (lint:flag-read) requires every CTM_*/MEMDA_* read to be either baselined per-file or
// routed through the shared accessor; this file is the intended new home for that read.

const { strFlag } = require('./env-flags');

function ctmPort() {
  return Number(strFlag('CTM_PORT', '') || strFlag('DEV_CTM_PORT', '') || '3456');
}

function ctmBaseUrl() {
  return strFlag('CTM_BASE_URL', '') || `http://127.0.0.1:${ctmPort()}`;
}

module.exports = { ctmPort, ctmBaseUrl };
