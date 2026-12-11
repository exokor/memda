'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const health = require('../lib/codex-launch-health');

// prepareCodexLaunch must NOT run the synchronous skill-tree scan/repair when the caller
// signals the boot/restore storm (skipSkillRepair) — that walk is a synchronous whole-tree scan.
test('prepareCodexLaunch skips the skill scan/repair during the restore storm', () => {
  // A codex command so the codex branch is taken. skipSkillRepair → skillReport stays null,
  // and no whole-tree walk is issued.
  const res = health.prepareCodexLaunch({
    cmd: 'codex',
    args: [],
    skipSkillRepair: true,
  });
  assert.strictEqual(res.skillReport, null, 'no skill scan/repair during the storm');
  assert.ok(Array.isArray(res.args), 'still returns launch args (rest of prepare runs)');
});

test('non-codex command never touches skill repair', () => {
  const res = health.prepareCodexLaunch({ cmd: 'bash', args: ['-l'] });
  assert.strictEqual(res.skillReport, null);
});

test('skillRepairScanSignature is stable within the TTL (collapses repeat walks)', () => {
  // Two rapid calls at the same logical time return the identical cached signature object,
  // so N concurrent codex launches during restore don't each re-walk the tree.
  const sig = health._internals.skillRepairScanSignature;
  const a = sig({ now: 1_000_000 });
  const b = sig({ now: 1_000_500 }); // <15s later
  assert.strictEqual(a, b, 'cached within TTL');
});
