'use strict';
// --- Session Integrity: Console Report ---
//
// Extracted verbatim from session-integrity.js so that file stays under
// its 1798-line size freeze. The one behaviour change: every `[MANUAL]` recovery
// action is printed (not just the first 5), because a manual item needs a human
// and must never be silently truncated.

/**
 * Print a human-readable integrity report to console.
 */
function printReport(issues, recovery) {
  if (issues.length === 0) {
    console.log('[session-integrity] All clear — no mismatches detected.');
    return;
  }

  const bySeverity = { critical: [], error: [], warning: [], info: [] };
  for (const issue of issues) {
    (bySeverity[issue.severity] || bySeverity.info).push(issue);
  }

  console.log(`[session-integrity] Found ${issues.length} issue(s):`);
  for (const [severity, items] of Object.entries(bySeverity)) {
    if (items.length === 0) continue;
    const icon = severity === 'critical' ? '!!!' : severity === 'error' ? '!!' : severity === 'warning' ? '!' : '.';
    console.log(`  ${icon} ${severity}: ${items.length}`);
    for (const item of items.slice(0, 5)) {
      const sid = item.sessionId ? item.sessionId.slice(0, 8) + '...' : 'N/A';
      console.log(`    [${item.type}] ${sid}: ${item.suggestion}`);
    }
    if (items.length > 5) console.log(`    ... and ${items.length - 5} more`);
  }

  if (recovery) {
    console.log(`  Recovery: ${recovery.fixed} fixed, ${recovery.skipped} skipped`);
    const manual = recovery.actions.filter(a => typeof a === 'string' && a.startsWith('[MANUAL]'));
    const others = recovery.actions.filter(a => !(typeof a === 'string' && a.startsWith('[MANUAL]')));
    for (const action of manual) {
      console.log(`    ${action}`);
    }
    for (const action of others.slice(0, 5)) {
      console.log(`    ${action}`);
    }
  }
}


module.exports = { printReport };
