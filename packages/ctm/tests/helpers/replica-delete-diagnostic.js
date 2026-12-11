'use strict';
// @test-inputs: ../../lib/error-sink.js ../../lib/timestamped-output.js

const CLOCK_PREFIX = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] /;
const SINK_LINE = /^\[error-sink:db\] db:replica-discard:([a-z][a-z0-9_]{0,63}): [^\r\n]* \((?:([A-Z][A-Z0-9_]{0,63}), )?x\d+\)(?: (?:[A-Za-z][A-Za-z0-9_]*Error|Error): [^\r\n]*)?$/;

function extractReplicaDeleteDiagnostics(rawPrivateFixtureLog) {
  if (typeof rawPrivateFixtureLog !== 'string') return [];
  const diagnostics = [];
  const seen = new Set();
  for (const line of rawPrivateFixtureLog.split(/\r?\n/)) {
    const match = SINK_LINE.exec(line.replace(CLOCK_PREFIX, ''));
    if (!match) continue;
    const table = match[1];
    // Human-readable message/stack text can imitate the sink suffix. Preserve
    // the table witness but never attribute a code from ambiguous framing.
    const suffixes = line.match(/\((?:[A-Z][A-Z0-9_]{0,63}, )?x\d+\)/g);
    const code = suffixes?.length === 1 ? (match[2] || 'unknown') : 'unknown';
    const key = `${table}\u0000${code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push({ table, code });
  }
  return diagnostics;
}
module.exports = { extractReplicaDeleteDiagnostics };
