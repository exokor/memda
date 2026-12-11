'use strict';

// Moved to packages/shared/host-identity.js: Memda's brain.js and lib/brain-host-identity.js
// required this module across the repo boundary, so Memda's data layer could not load without
// CTM on disk. packages/shared/ is the established home for cross-project modules (see
// packages/shared/model-pricing.js, packages/shared/storage/*). This file is now a pure re-export so every
// existing CTM require('./lib/host-identity') keeps working unchanged.
module.exports = require('@memda/shared/host-identity');
