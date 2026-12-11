'use strict';

const { readLogicalSource } = require('./source-slice');

// Extract table names from `CREATE TABLE` / `CREATE VIRTUAL TABLE` statements
// in a source file, skipping comment lines (a trimmed line starting with
// `//` or `*`) so prose mentioning "CREATE TABLE" in passing isn't misread as
// a schema declaration (see db.js's R4-10 comment block and
// remote-relay-store.js's schema-memoization comment for real examples this
// must skip). Shared by the domain-tagging and conversation-table-registry
// gate tests; test-only (sync fs read), so it lives here and not in lib/.
const CREATE_TABLE_RE = /CREATE\s+(VIRTUAL\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/i;

function tablesDeclaredIn(absPath) {
  const text = readLogicalSource(absPath);
  const names = new Set();
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('//') || line.startsWith('*')) continue;
    const m = CREATE_TABLE_RE.exec(line);
    if (m) names.add(m[3]);
  }
  return names;
}

module.exports = { tablesDeclaredIn, CREATE_TABLE_RE };
