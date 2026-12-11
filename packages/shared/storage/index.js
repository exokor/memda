'use strict';

/*
 * Shared storage abstraction — single entry point.
 * Canonical copy: /shared/storage/. The former byte-identical vendored twin at
 * packages/agent/shared/storage/ has been removed; memda now
 * requires this directory directly (require('../shared/storage')).
 */
module.exports = {
  ...require('../sqlite-owner-token'),
  ...require('../sqlite-diagnostics'),
  ...require('./contract'),
  ...require('./sqlite-backend'),
  ...require('./pg-backend'),   // PgBackend lazy-requires 'pg' (load-safe without it)
  ...require('./shadow-executor'),
  ...require('./shadow-outbox'),
  ...require('./schema-sync'),
  ...require('./shadow-backend'),
  ...require('./operation-ledger'),
  ...require('./fanout-backend'),
  ...require('./direct-shadow'),
  ...require('./suppress'),
  ...require('./compare'),
  ...require('./normalize'),
  ...require('./source-guard'),
  ...require('./parity'),
  ...require('./gate'),
  ...require('./tenant-router'),
  ...require('./mode'),
};
