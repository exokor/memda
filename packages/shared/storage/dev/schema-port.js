'use strict';

/*
 * Developer CLI for the schema port. The runtime owner is the
 * PUBLIC ../schema-port.js (shipped in the release surface, so a released payload can
 * run shadow schema sync). This file is a thin forwarding wrapper, excluded from the
 * payload (packages/installer/lib/build-surface.js REJECTED_RELATIVE_DIRECTORIES), and keeps
 * the same public exports and the same command behaviour it had as the owner.
 *
 *   node packages/shared/storage/dev/schema-port.js <sqlitePath> <schema> [pgUrl]
 */

const schemaPort = require('../schema-port');

module.exports = schemaPort;

if (require.main === module) {
  const [sqlitePath, schema, pgUrl] = process.argv.slice(2);
  if (!sqlitePath || !schema) {
    console.error('usage: node schema-port.js <sqlitePath> <schema> [pgUrl]');
    process.exit(2);
  }
  schemaPort.portSchema(sqlitePath, schema, pgUrl)
    .then((r) => {
      console.log(`[schema-port] ${schema}: ported ${r.ported.length} tables, skipped ${r.skipped.length} (${r.pgTableCount} now in schema)`);
      process.exit(0);
    })
    .catch((e) => { console.error('[schema-port] FAILED:', e.message); process.exit(1); });
}
