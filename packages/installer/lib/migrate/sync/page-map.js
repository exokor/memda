'use strict';

// The page reader MOVED to
// packages/shared/page-map.js so the coordinator's box-replica pass and this installer migrate share
// one implementation. This path is a thin re-export, kept so every installer caller and
// packages/installer/tests/migrate-page-map.test.js keep working unchanged.
//
// The worker (`./page-map-worker.js`, referenced through `require.resolve` by the shared module) is
// re-exported the same way, so a packer that follows static requires still vendors it.
module.exports = require('@memda/shared/page-map');
