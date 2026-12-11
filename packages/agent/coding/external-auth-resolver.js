'use strict';

// Compatibility export for Memda callers. The implementation is repository-shared
// because CTM also hosts these interactions and must not depend on Memda internals.
module.exports = require('@memda/shared/external-auth-resolver');
