'use strict';

// Enforcement-focused lint plan for main-thread blockers. The fast CI gate lives
// in bin/main-thread-lint.js and uses these rule ids in ledgered suppressions:
// - ctm/no-main-sync: sync fs/child_process/zlib APIs in Zone MAIN
// - ctm/no-heavy-import: direct imports of heavy parser/store internals in Zone MAIN
//
// Zone MAIN: server.js, api-*.js, lib/**/*.js unless a module is explicitly
// worker-only. Zone WORKER: workers/**/*.js and worker-only lib modules.
// This file intentionally avoids style rules; it is about blocking new main
// thread sync/heavy-import sites, not migrating formatting.
module.exports = [];
