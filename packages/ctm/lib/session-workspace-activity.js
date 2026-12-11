'use strict';

// SQLite and PostgreSQL share one ordered activity reducer, including bounds
// and stale-event rules. The vendored Memda copy is byte-identical.
module.exports = require('@memda/shared/storage/session-workspace-activity');
