'use strict';

// The MEMBER-side memory READ-THROUGH client plus the closed operation vocabulary the two ends share.
// The implementation moved to packages/agent/lib/population-readthrough.js (the lib -> memory edge was
// forbidden by the dependency ladder in packages/agent/lint/dependency-rules.json).
//
// Kept so existing requires of this memory/ path (packages/agent/mcp-server.js,
// packages/agent/memory/population-storage-reads.js, packages/agent/tests-integration/population-readthrough.test.js),
// require.cache replacement and test seams keep resolving to the SAME module object — this file
// forwards the canonical export object (the same process-wide singleton client and the same
// AsyncLocalStorage-based home-read context), it does not copy or re-implement it.
module.exports = require('../lib/population-readthrough');
