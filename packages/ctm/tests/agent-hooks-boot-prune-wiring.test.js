'use strict';
// Source-wiring pin: server.js must require lib/agent-hooks-boot-prune and hand it
// isPrimaryInstance() from lib/ctm-boot-lifecycle — the two-line change that runs the
// stale/duplicate Claude hook prune at primary boot (see lib/agent-hooks-prune*.js).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

test('server.js requires lib/agent-hooks-boot-prune', () => {
  assert.match(server, /require\(['"]\.\/lib\/agent-hooks-boot-prune['"]\)/);
});

test('server.js wires scheduleClaudeHookPruneAtBoot to isPrimaryInstance()', () => {
  assert.match(server, /scheduleClaudeHookPruneAtBoot\(/);
  // isPrimaryInstance must already be imported/used from ctm-boot-lifecycle, and the
  // scheduleClaudeHookPruneAtBoot call site must pass isPrimary: isPrimaryInstance(...).
  assert.match(server, /isPrimaryInstance\b/);
  const callSiteMatch = server.match(/scheduleClaudeHookPruneAtBoot\(\{[^)]*\}\)/s);
  assert.ok(callSiteMatch, 'call site not found');
  assert.match(callSiteMatch[0], /isPrimary:\s*isPrimaryInstance\(/);
});

// Supplemental (cheap to add, not a substitute for the two assertions above): pin the call
// site inside _resumeShadowAfterBoot() specifically, by brace-counting from the function's
// declaration to its matching close and checking the call text falls inside that span. This
// is a source-text slice, not a real parser — good enough to catch the call site being moved
// out of _resumeShadowAfterBoot entirely, which is the failure mode that matters here (that
// function is what every restore-complete / boot-repairs caller and the 120s safety timer
// funnel through).
test('the call site lives inside _resumeShadowAfterBoot() (reachable from restore-complete)', () => {
  const start = server.indexOf('function _resumeShadowAfterBoot');
  assert.ok(start >= 0, '_resumeShadowAfterBoot not found');
  const bodyStart = server.indexOf('{', start);
  assert.ok(bodyStart > start, 'function body open brace not found');
  let depth = 0;
  let end = -1;
  for (let i = bodyStart; i < server.length; i++) {
    if (server[i] === '{') depth++;
    else if (server[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end > bodyStart, 'could not find matching close brace for _resumeShadowAfterBoot');
  const body = server.slice(bodyStart, end + 1);
  assert.match(body, /scheduleClaudeHookPruneAtBoot\(/, 'call site must be inside _resumeShadowAfterBoot()');
});
