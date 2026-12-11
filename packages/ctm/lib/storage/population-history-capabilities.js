'use strict';

// The ONE definition of the gap-tolerance
// capability literal, in a LEAF module that requires nothing.
//
// WHY A SEPARATE MODULE: `lib/storage/population-history-compaction.js` (the compaction rule)
// names this capability in `compactionGate`, and it is required by `db/init/02.js` (the owner
// mutation table). Importing the literal from `lib/population-history.js` closed the cycle
//   db/init/02.js -> storage/population-history-compaction.js -> population-history.js
//     -> instance-identity-access.js -> db.js -> db/init/02.js
// that dependency-lint refuses (lint/dependency-rules.json, cycleScope lib/** + db/**). Pulling the
// literal into this leaf — which requires nothing — lets both files share ONE definition without
// closing that cycle, exactly as `lib/core-db-retention.js` stays importable from db/init/02.js by
// having no requires of its own.
//
// The value is 'history_gaps_v1': a reader that advertises it can read a journal with holes,
// which is what makes compaction safe. Never a second literal — import it from here.
const GAPS_CAPABILITY = 'history_gaps_v1';

module.exports = { GAPS_CAPABILITY };
