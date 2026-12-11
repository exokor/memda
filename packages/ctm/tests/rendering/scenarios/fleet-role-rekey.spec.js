'use strict';
// @test-inputs: ../../../public/js/machine-successor-view.js ../../../public/js/fleet-settings-view.js
//
// The Machines page's "machine id A is now B" surface. A role (or the coordinator) naming an id that
// is not a machine in
// this pool shows a warning row with a "This is now…" repair button; every row also carries a ×
// whose fingerprint survives a reload.
//
// The list is SEEDED through page.route on /api/machines — the same injected-state pattern
// restart-banner.spec.js / session-lifecycle.spec.js use — so no live pool membership is required. The
// repair POST is intercepted too: the spec asserts the EXACT body the row sends and then flips the
// seed so the re-read shows the warning gone. Pure policy assertions run against the real
// public/js/machine-successor-view.js the page loaded.

const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const REKEY_PATH = '/api/machine-identity/successor';
const SELF = 'box-self';
const LIVE = 'box-live';
const DEAD = 'box-dead';

/** One /api/machines body: the live machine plus the selfHub block the warning policy reads. */
function machinesBody({ responsibilities = {}, coordinatorIds = [], machines = [{ instanceId: LIVE, displayName: 'Live box', health: 'reachable' }] } = {}) {
  return {
    ok: true,
    machines,
    hubNetworkSuspect: false,
    selfHub: {
      instanceId: SELF,
      displayName: 'This machine',
      population: { configured: true, poolId: 'pool-1', assignment: { revision: 1, coordinatorIds } },
      responsibilities,
    },
  };
}

async function seedMachines(page, bodyFor) {
  await page.route((url) => url.pathname === '/api/machines', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(bodyFor()) }));
}

/** Open the Machines panel and the Fleet settings section that carries the warnings. */
async function openFleetSettings(page) {
  await page.evaluate(() => showMachinesPanel());
  const section = page.locator('#machines-panel [data-fleet-settings]');
  await expect(section).toHaveCount(1);
  await section.evaluate((node) => { node.open = true; });
  return section;
}

test.describe('machine-id successor warnings', () => {
  test('a role naming a dead id warns, and "This is now…" re-keys it through the ONE route', async ({ page }) => {
    let responsibilities = { 'memory-home': { name: 'memory-home', assigneeInstanceId: DEAD, revision: 1, updatedAt: 0 } };
    await seedMachines(page, () => machinesBody({ responsibilities, coordinatorIds: [LIVE] }));

    const calls = [];
    await page.route((url) => url.pathname === REKEY_PATH, (route) => {
      calls.push(route.request().postDataJSON());
      // The owner re-key repairs the pointer: the next list names the live machine.
      responsibilities = { 'memory-home': { name: 'memory-home', assigneeInstanceId: LIVE, revision: 2, updatedAt: 0 } };
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, machineRow: 'rekeyed', changed: { responsibilities: ['memory-home'], coordinator: false, hubRole: false } }) });
    });

    await openCTM(page);
    await openFleetSettings(page);

    const warning = page.locator('[data-successor-warning]');
    await expect(warning).toHaveCount(1);
    await expect(warning).toContainText(`Memory home is assigned to ${DEAD}, which is not a machine in this pool.`);

    await warning.locator('[data-successor-select]').selectOption(LIVE);
    await warning.getByRole('button', { name: /This is now/ }).click();

    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toEqual({ priorId: DEAD, successorId: LIVE });
    // The warning is a fact about the server state, so it clears on the page's own re-read.
    await expect(page.locator('[data-successor-warning]')).toHaveCount(0);
  });

  test('a dismissed warning stays hidden across a reload and holds its fingerprint', async ({ page }) => {
    await seedMachines(page, () => machinesBody({
      responsibilities: { 'fleet-updates': { name: 'fleet-updates', assigneeInstanceId: DEAD, revision: 1, updatedAt: 0 } },
      coordinatorIds: [LIVE],
    }));

    await openCTM(page);
    await openFleetSettings(page);

    const warning = page.locator('[data-successor-warning]');
    await expect(warning).toHaveCount(1);
    const fingerprint = await warning.getAttribute('data-fingerprint');
    expect(fingerprint).toBe(`responsibility:fleet-updates:${DEAD}`);

    await warning.locator('.machine-successor-dismiss').click();
    await expect(page.locator('[data-successor-warning]')).toHaveCount(0);

    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('ctm.machineSuccessor.dismissed') || '{}'));
    expect(stored[fingerprint]).toBe(true);

    await page.reload();
    await openFleetSettings(page);
    await expect(page.locator('[data-successor-warning]')).toHaveCount(0);
  });

  test('warningPolicy marks every warning dismissible with a stable fingerprint', async ({ page }) => {
    await openCTM(page);
    const result = await page.evaluate(() => {
      const state = {
        selfId: 'box-self',
        rows: [{ instanceId: 'box-live', memberKeyFingerprint: 'same-member-fp' }, { instanceId: 'box-dup', memberKeyFingerprint: 'same-member-fp' }],
        responsibilities: {
          'memory-home': { assigneeInstanceId: 'box-gone' },
          'fleet-updates': { assigneeInstanceId: 'box-live' },
        },
        coordinatorIds: ['box-gone'],
      };
      const first = window.MachineSuccessorView.warningPolicy(state);
      const second = window.MachineSuccessorView.warningPolicy(state);
      return { first, second };
    });
    expect(result.first.length).toBe(3); // memory-home, coordinator, duplicate
    expect(result.first.every((w) => w.dismissible === true)).toBe(true);
    expect(result.first.map((w) => w.kind)).toEqual(['stale-responsibility', 'stale-coordinator', 'duplicate-machine']);
    // Same state -> byte-identical fingerprints; the dismissal key is stable across renders.
    expect(result.first.map((w) => w.fingerprint)).toEqual(result.second.map((w) => w.fingerprint));
    expect(new Set(result.first.map((w) => w.fingerprint)).size).toBe(3);
  });
});
