'use strict';

// Public
// runtime leaf. The default shadow-Postgres URL used to live only in
// packages/shared/storage/dev/pg-default-url.js -- a tree the release surface excludes -- while the
// runtime schema port required it, so a released payload died on MODULE_NOT_FOUND.
// This is the single canonical copy; the former byte-identical twin at
// packages/agent/shared/storage/pg-default-url.js has been removed.
// The dev path re-exports this one for the developer CLI.
const DEFAULT_URL = 'postgresql://dev@localhost:55432/workbench';

module.exports = { DEFAULT_URL };
