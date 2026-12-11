'use strict';

// Public prompt-harvest API. Its raw SQLite implementation lives in the
// storage zone and is invoked for mutations only by the DB-owner worker.
module.exports = require('./lib/storage/prompt-harvest');
