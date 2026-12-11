'use strict';

// The per-range page-pass worker
// MOVED to packages/shared/page-map-worker.js with its parent reader. This path is a thin re-export so
// any caller that resolves the worker by this installer path keeps working; the shared reader reaches
// the real file through `require.resolve('./page-map-worker.js')`.
module.exports = require('@memda/shared/page-map-worker');
