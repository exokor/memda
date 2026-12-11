'use strict';

// Empty text is transitional and cannot qualify a row lifetime. Check both
// character and byte length because SQLite text functions stop at an embedded NUL.
const HISTORY_LIFETIME_COLUMN_SQL = "history_lifetime_id TEXT NOT NULL DEFAULT '' CHECK (history_lifetime_id = '' OR (length(history_lifetime_id) = 32 AND length(CAST(history_lifetime_id AS BLOB)) = 32 AND history_lifetime_id NOT GLOB '*[^0-9a-f]*'))";

module.exports = { HISTORY_LIFETIME_COLUMN_SQL };
