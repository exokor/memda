#!/usr/bin/env node
'use strict';

// Thin CLI wrapper so bin/restart-ctm.sh (a bash script) can append a
// ledger entry through the SAME lib/restart-ledger.js logic the server uses
// -- one ledger writer, not a bash reimplementation of JSONL rotation.
// Reads one JSON object from stdin: {method, requester, reason, force, build}
// plus optional correlated-receipt fields ({restartId, stage, readiness,
// rollback, error}) used by restart-ctm.sh's terminal failure path.
// Never throws / never fails the caller's restart -- prints "ok" or "warn: <msg>"
// to stderr and always exits 0 (ledgering is best-effort diagnostics plumbing).

const { appendRestartLedgerEntry } = require('../lib/restart-ledger');

let raw = '';
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('end', () => {
  try {
    const entry = raw.trim() ? JSON.parse(raw) : {};
    appendRestartLedgerEntry(entry);
  } catch (error) {
    try { console.error(`[restart-ledger-append] warn: ${error.message}`); } catch { /* expected: stderr unavailable */ }
  }
  process.exit(0);
});
