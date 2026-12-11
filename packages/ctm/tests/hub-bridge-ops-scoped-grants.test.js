'use strict';

// SEC (lib/hub-bridge-ops.js `createFsReadOp` / `createExecOp`):
// `fs.read`/`fs.list` accept ANY host path and `exec` runs as the CTM process user. These are
// intentional capabilities, not command injection — but they ARE full host access, and an approval card
// that only said "read files" / "run commands" made a full-host grant look narrower than it is.
//
// This suite pins the ONE plain-language label for those grants — "Full host access" — and that it is
// distinct from a narrower tier: a `browser` grant is per ORIGIN and an unknown/absent tier is not host
// access, so neither carries the label.
//
// WHY here and not the UI: the label is DERIVED in lib/owner-ask-titles.js (the access-ask text leaf,
// where the ask title spelling already lives) and re-exported by lib/hub-bridge-ops.js (the module that
// defines the three ops), so the ops and their consumers can never drift from it. The browser approval
// surfaces that must SHOW it — public/js/machine-pool-hub-bridge.js (`machinePendingRowHtml` and
// `hubBridgeGrantChoicesHtml`, which public/js/machine-pool-shared.js `hubBridgeBannerHtml` composes),
// public/js/core/grant-card-hub-asks.js (the EM hub-ask card) and public/js/core/owner-asks-outcome.js
// (`_oaoScopeLine`) — are classic scripts that cannot `require` the server module, so each resolves ONE
// mirror (public/js/machine-pool-hub-bridge.js HUB_BRIDGE_FULL_HOST_LABEL/HUB_BRIDGE_FULL_HOST_DETAIL)
// and the second test below PINS that mirror to the server's own constants so the two can never drift.
//
// Tier: unit. Pure functions and op factories; no port, no process, no clock, no DB.

const assert = require('node:assert/strict');
const test = require('node:test');

const ops = require('../lib/hub-bridge-ops');
const titles = require('../lib/owner-ask-titles');
const ownerAsks = require('../lib/owner-asks');
const hb = require('../public/js/machine-pool-hub-bridge');
const shared = require('../public/js/machine-pool-shared');
const gha = require('../public/js/core/grant-card-hub-asks');
const oao = require('../public/js/core/owner-asks-outcome');

const LABEL = 'Full host access';

test('SEC: a read/exec grant derives a "Full host access" label; a browser/unknown grant does not', () => {
  // The two host-access tiers — the ones `fs.read`/`fs.list`/`exec` are gated on — carry the label.
  for (const tier of ['read', 'exec']) {
    const notice = ops.fullHostAccessNotice(tier);
    assert.ok(notice.includes(LABEL), `${tier} notice names "${LABEL}": ${notice}`);
    // It says what the grant actually reaches: any file, as the CTM user.
    assert.match(notice, /as the CTM user on this computer/, `${tier} notice names the acting user`);
  }
  // The read half only reads files; the exec half runs commands too (exec IMPLIES read).
  assert.match(ops.fullHostAccessNotice('read'), /reads any file/);
  assert.doesNotMatch(ops.fullHostAccessNotice('read'), /runs any command/);
  assert.match(ops.fullHostAccessNotice('exec'), /runs any command/);

  // DISTINCT FROM NARROWER GRANTS: `browser` is per ORIGIN, never the host filesystem/shell; and an
  // unknown or absent tier is not host access either. None of them may carry the label.
  for (const tier of ['browser', 'none', 'weird', '', undefined, null]) {
    assert.equal(ops.fullHostAccessNotice(tier), '', `tier ${JSON.stringify(tier)} is not full host access`);
  }
});

test('SEC: the exported constant is the exact phrase the acceptance names', () => {
  assert.equal(ops.FULL_HOST_ACCESS_LABEL, LABEL);
  assert.ok(ops.fullHostAccessNotice('read').startsWith(LABEL));
  // Total and bounded: a non-string never throws and never grows a line — there is no newline in it.
  assert.equal(ops.fullHostAccessNotice(42), '');
  assert.doesNotMatch(ops.fullHostAccessNotice('exec'), /\n/);
});

test('SEC: the fs.read / fs.list / exec op definitions declare the label; a non-host op does not', () => {
  // The three ops the finding names (lib/hub-bridge-ops.js ~:706 `fs.read`, ~:756 `fs.list`, ~:799
  // `exec`) carry their scope notice ON the definition, so the approval surface can render the op's own
  // declaration rather than re-deriving it from the tier.
  const fsRead = ops.createFsReadOp();
  const fsList = ops.createFsListOp();
  const exec = ops.createExecOp();
  assert.equal(fsRead.tier, 'read');
  assert.equal(fsList.tier, 'read');
  assert.equal(exec.tier, 'exec');
  for (const def of [fsRead, fsList, exec]) {
    assert.ok(String(def.scopeNotice).includes(LABEL), `op (tier ${def.tier}) declares "${LABEL}"`);
  }
  // exec is the read half too — its own notice says so.
  assert.match(exec.scopeNotice, /runs any command/);

  // A `read`-tier op that is NOT host file access (tool listing) declares no such label — the label is
  // about what the op reaches, not merely about its tier.
  assert.equal(ops.createMcpListOp().scopeNotice, undefined);
});

test('SEC: the browser mirror in machine-pool-hub-bridge.js is byte-for-byte the server constants', () => {
  // A classic `<script>` cannot `require` lib/hub-bridge-ops.js, so public/js/machine-pool-hub-bridge.js
  // carries the ONE mirror of the two strings; every approval surface resolves it. Pin it to the server's
  // export so a reword on either side fails HERE rather than drifting silently.
  assert.equal(hb.HUB_BRIDGE_FULL_HOST_LABEL, ops.FULL_HOST_ACCESS_LABEL);
  assert.deepEqual(hb.HUB_BRIDGE_FULL_HOST_DETAIL, ops.FULL_HOST_ACCESS_DETAIL);
  // lib/hub-bridge-ops.js only RE-EXPORTS the ask-text leaf's constants (so the ops and the ask text
  // cannot drift) — pin that identity, not just the values.
  assert.equal(ops.FULL_HOST_ACCESS_LABEL, titles.FULL_HOST_ACCESS_LABEL, 'ops re-exports the ask-text leaf, not a copy');
  assert.equal(ops.FULL_HOST_ACCESS_DETAIL, titles.FULL_HOST_ACCESS_DETAIL);
  assert.equal(ops.fullHostAccessNotice, titles.fullHostAccessNotice);
  // `accessAskScopeNotice` is the ask-text leaf's own name for the same derivation.
  assert.equal(titles.accessAskScopeNotice('exec'), titles.fullHostAccessNotice('exec'));
  assert.equal(titles.accessAskScopeNotice('browser'), '');
  // …and the mirror's own derivation agrees tier for tier (the resolver, not just the strings).
  for (const tier of ['read', 'exec', 'browser', 'none', '', undefined]) {
    assert.equal(hb.hubBridgeFullHostNotice(tier), ops.fullHostAccessNotice(tier),
      `mirror and server agree for tier ${JSON.stringify(tier)}`);
  }
  // The server-side ask text (lib/owner-asks.js rows + lib/owner-ask-titles.js leaf) derives the SAME
  // line from the same function — a third spelling would be caught here.
  const row = ownerAsks.accessAsks({
    machine: 'inst-A', machineName: 'box-alpha',
    listPending: () => [{ id: 'p1', machineId: 'inst-B', callerSessionId: 'cs-1', tier: 'exec', op: 'exec', summary: 'git status', at: 99 }],
  })[0];
  assert.equal(row.scopeNotice, ops.fullHostAccessNotice('exec'));
  assert.equal(titles.accessAskScopeNotice('exec'), ops.fullHostAccessNotice('exec'));
  assert.equal(titles.accessAskScopeNotice('read'), ops.fullHostAccessNotice('read'));
  assert.equal(titles.accessAskScopeNotice('browser'), '');
});

test('SEC: every approval surface renders "Full host access" for a read/exec grant and never for browser', () => {
  // The rendered HTML/text, not just the helper: each surface the finding names is called with a
  // read/exec row and a browser row and checked for the label. `machinePendingRowHtml` and
  // `hubBridgeBannerHtml` share `hubBridgeGrantChoicesHtml` (the banner composes it), so one call each
  // proves both the pending row and the tab banner. All escapers are the modules' own defaults.
  const labelled = [
    ['pending row (read)', hb.machinePendingRowHtml({ id: 'ask-r', machineId: 'box-1', callerSessionId: 's', tier: 'read', op: 'fs.read' }, {})],
    ['pending row (exec)', hb.machinePendingRowHtml({ id: 'ask-e', machineId: 'box-1', callerSessionId: 's', tier: 'exec', op: 'exec' }, {})],
    ['banner (exec)', shared.hubBridgeBannerHtml({ id: 'ask-e2', machineName: 'Box-1', callerSessionId: 's', tier: 'exec' }, {})],
    ['EM hub-ask card (exec)', gha.renderHubAskCards([{ askId: 'ask-x', servingMachine: 'box-1', servingName: 'Box-1', tier: 'exec' }], {})],
    ['owner-ask scope line (exec)', oao._oaoScopeLine({
      kind: 'access', machine: 'inst-A', machineName: 'box-alpha',
      ref: { pendingId: 'p1', tier: 'exec', callerMachine: 'inst-B', callerSessionId: 'cs-1' },
    })],
  ];
  for (const [name, html] of labelled) {
    assert.ok(String(html).includes(LABEL), `${name} must say "${LABEL}": ${html}`);
  }
  // A read row says "reads any file" and not "runs any command"; the exec row says both.
  assert.match(hb.machinePendingRowHtml({ id: 'r', machineId: 'box-1', callerSessionId: 's', tier: 'read', op: 'fs.read' }, {}), /reads any file/);
  assert.doesNotMatch(hb.machinePendingRowHtml({ id: 'r', machineId: 'box-1', callerSessionId: 's', tier: 'read', op: 'fs.read' }, {}), /runs any command/);

  // DISTINCT FROM A NARROWER GRANT: a browser row carries the label nowhere — not the pending row, not
  // the banner, not the EM card, not the scope line (a browser grant is per ORIGIN, not the host).
  assert.ok(!hb.machinePendingRowHtml({ id: 'ask-b', machineId: 'box-1', callerSessionId: 's', tier: 'browser', op: 'mcp.list' }, {}).includes(LABEL));
  assert.ok(!shared.hubBridgeBannerHtml({ id: 'ask-b2', machineName: 'Box-1', callerSessionId: 's', tier: 'browser' }, {}).includes(LABEL));
  assert.ok(!gha.renderHubAskCards([{ askId: 'ask-b', servingMachine: 'box-1', servingName: 'Box-1', tier: 'browser' }], {}).includes(LABEL));
  assert.ok(!oao._oaoScopeLine({
    kind: 'access', machine: 'inst-A', machineName: 'box-alpha',
    ref: { pendingId: 'p-b', tier: 'browser', callerMachine: 'inst-B', callerSessionId: 'cs-1' },
  }).includes(LABEL));
  // A browser pending row still renders its own per-origin note and no host-access line at all.
  assert.ok(!hb.machinePendingRowHtml({ id: 'ask-b', machineId: 'box-1', callerSessionId: 's', tier: 'browser', op: 'mcp.list' }, {}).includes('data-full-host-access'));
});
