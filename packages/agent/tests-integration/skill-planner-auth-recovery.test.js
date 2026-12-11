'use strict';
/**
 * Tests for the slack-family auth-recovery routing in skill-planner.js.
 *
 * Covers the class of bug caught by an earlier skill-planner review:
 * slack-mentions failing its auth check used to fall through the narrow
 * "invalid_auth" / "Slack API" message-substring gate in
 * attemptAuthRecovery(), which then emitted a stale alert with
 * service='slack-mentions' that re-auth on /setup.html#slack never cleared.
 *
 * The fix widens the gate to skill-name-based routing and uses
 * service='slack' for every slack-* family skill.
 */

const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Use a temp brain so tests never touch the primary DB.
let tmpDir;
let brain;
let skillPlanner;
before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-planner-auth-'));
  brain = require('../brain');
  brain.initDb(path.join(tmpDir, 'brain.db'));
  skillPlanner = require('../skills/skill-planner');
});
after(() => {
  try { brain.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

beforeEach(() => {
  // Clear any alerts left over from a prior test.
  brain.setKv('service_alerts', JSON.stringify([]));
});

describe('migrateSlackFamilyAlerts (one-time migration)', () => {
  it('promotes a service="slack-mentions" alert to service="slack"', () => {
    brain.setKv('service_alerts', JSON.stringify([
      {
        id: 'slack-mentions:auth_expired:1700000000000',
        service: 'slack-mentions',
        type: 'auth_expired',
        message: 'Authentication failed for slack-mentions. Check credentials on the Setup page.',
        action_url: '/setup.html',
        created_at: '2026-04-23T10:00:00Z',
      },
    ]));
    // Re-require to re-run the module-level migration call on a fresh module.
    delete require.cache[require.resolve('../skills/skill-planner')];
    require('../skills/skill-planner');

    const after = skillPlanner.getServiceAlerts();
    assert.strictEqual(after.length, 1, 'one alert after migration');
    assert.strictEqual(after[0].service, 'slack', 'service renamed to slack');
    assert.strictEqual(after[0].type, 'auth_expired');
  });

  it('dedupes when both slack-mentions and slack alerts exist', () => {
    brain.setKv('service_alerts', JSON.stringify([
      { id: 'a', service: 'slack-mentions', type: 'auth_expired', message: 'x' },
      { id: 'b', service: 'slack', type: 'auth_expired', message: 'y' },
      { id: 'c', service: 'slack-dms', type: 'auth_expired', message: 'z' },
    ]));
    delete require.cache[require.resolve('../skills/skill-planner')];
    require('../skills/skill-planner');

    const after = skillPlanner.getServiceAlerts();
    assert.strictEqual(after.length, 1, 'three slack* alerts deduped to one');
    assert.strictEqual(after[0].service, 'slack');
  });

  it('leaves non-slack alerts untouched', () => {
    const nonSlack = {
      id: 'notion:auth_expired:1',
      service: 'notion',
      type: 'auth_expired',
      message: 'Notion auth expired',
      action_url: '/setup.html',
      created_at: '2026-04-23T10:00:00Z',
    };
    brain.setKv('service_alerts', JSON.stringify([nonSlack]));
    delete require.cache[require.resolve('../skills/skill-planner')];
    require('../skills/skill-planner');

    const after = skillPlanner.getServiceAlerts();
    assert.strictEqual(after.length, 1);
    assert.strictEqual(after[0].service, 'notion');
    assert.strictEqual(after[0].message, 'Notion auth expired');
  });

  it('is idempotent (no-op on second run)', () => {
    brain.setKv('service_alerts', JSON.stringify([]));
    delete require.cache[require.resolve('../skills/skill-planner')];
    require('../skills/skill-planner');
    const first = skillPlanner.getServiceAlerts();

    delete require.cache[require.resolve('../skills/skill-planner')];
    require('../skills/skill-planner');
    const second = skillPlanner.getServiceAlerts();

    assert.deepStrictEqual(first, second);
  });
});

describe('clearResolvedSlackHealthAlerts', () => {
  it('clears stale Slack auth and legacy slack-sync disabled alerts when Slack is healthy', async () => {
    brain.setKv('service_alerts', JSON.stringify([
      { id: 'auth', service: 'slack', type: 'auth_expired', message: 'Slack token expired' },
      { id: 'legacy', service: 'slack', type: 'skill_disabled', message: 'Skill "slack-sync" disabled after repeated failures.' },
      // Any Slack skill alert that is NOT the retired `slack-sync` name must
      // survive the clear (the other bundled Slack skills were deleted, so this
      // fixture is a neutral name — the assertion is about the name filter).
      { id: 'current', service: 'slack', type: 'skill_disabled', message: 'Skill "slack-fixture" disabled after repeated failures.' },
      { id: 'other', service: 'gws', type: 'auth_expired', message: 'Google auth expired' },
    ]));

    const cleared = await skillPlanner.clearResolvedSlackHealthAlerts({ authenticated: true });
    const after = skillPlanner.getServiceAlerts();

    assert.strictEqual(cleared.cleared, 2);
    assert.deepStrictEqual(after.map(a => a.id).sort(), ['current', 'other']);
  });

  it('does not clear Slack alerts when Slack is not authenticated', async () => {
    brain.setKv('service_alerts', JSON.stringify([
      { id: 'auth', service: 'slack', type: 'auth_expired', message: 'Slack token expired' },
    ]));

    const cleared = await skillPlanner.clearResolvedSlackHealthAlerts({ authenticated: false });
    const after = skillPlanner.getServiceAlerts();

    assert.strictEqual(cleared.cleared, 0);
    assert.strictEqual(after.length, 1);
    assert.strictEqual(after[0].id, 'auth');
  });
});

describe('clearResolvedGoogleWorkspaceHealthAlerts', () => {
  it('clears only matching Google Workspace reauth alerts when an account is healthy', async () => {
    brain.setKv('service_alerts', JSON.stringify([
      {
        id: 'matching',
        service: 'google_workspace:system:user@example.com',
        type: 'auth_expired',
        action: 'gws_reauth',
        account_email: 'user@example.com',
        profile_id: 'system',
        message: 'Google account needs reauth',
      },
      {
        id: 'other-profile',
        service: 'google_workspace:work:user@example.com',
        type: 'auth_expired',
        action: 'gws_reauth',
        account_email: 'user@example.com',
        profile_id: 'work',
        message: 'Work Google account needs reauth',
      },
      {
        id: 'disabled-skill',
        service: 'gws-workspace',
        type: 'skill_disabled',
        action: 'setup',
        account_email: 'user@example.com',
        profile_id: 'system',
        message: 'Skill disabled for a non-auth reason',
      },
      {
        id: 'slack',
        service: 'slack',
        type: 'auth_expired',
        message: 'Slack auth expired',
      },
    ]));

    const cleared = await skillPlanner.clearResolvedGoogleWorkspaceHealthAlerts({
      email: 'user@example.com',
      profileId: 'system',
      authenticated: true,
    });
    const after = skillPlanner.getServiceAlerts();

    assert.strictEqual(cleared.cleared, 1);
    assert.deepStrictEqual(after.map(a => a.id).sort(), ['disabled-skill', 'other-profile', 'slack']);
  });

  it('does not clear Google Workspace alerts before credentials are verified usable', async () => {
    brain.setKv('service_alerts', JSON.stringify([
      {
        id: 'matching',
        service: 'google_workspace:system:user@example.com',
        type: 'auth_expired',
        action: 'gws_reauth',
        account_email: 'user@example.com',
        profile_id: 'system',
        message: 'Google account needs reauth',
      },
    ]));

    const cleared = await skillPlanner.clearResolvedGoogleWorkspaceHealthAlerts({
      email: 'user@example.com',
      profileId: 'system',
      authenticated: false,
    });
    const after = skillPlanner.getServiceAlerts();

    assert.strictEqual(cleared.cleared, 0);
    assert.strictEqual(after.length, 1);
    assert.strictEqual(after[0].id, 'matching');
  });

  it('keeps profile-specific Google Workspace alerts when clearing a default-profile account', async () => {
    brain.setKv('service_alerts', JSON.stringify([
      {
        id: 'default-profile',
        service: 'google_workspace:default:user@example.com',
        type: 'auth_expired',
        action: 'gws_reauth',
        account_email: 'user@example.com',
        message: 'Default profile needs reauth',
      },
      {
        id: 'work-profile',
        service: 'google_workspace:work:user@example.com',
        type: 'auth_expired',
        action: 'gws_reauth',
        account_email: 'user@example.com',
        profile_id: 'work',
        message: 'Work profile needs reauth',
      },
    ]));

    const cleared = await skillPlanner.clearResolvedGoogleWorkspaceHealthAlerts({
      email: 'user@example.com',
      authenticated: true,
    });
    const after = skillPlanner.getServiceAlerts();

    assert.strictEqual(cleared.cleared, 1);
    assert.deepStrictEqual(after.map(a => a.id), ['work-profile']);
  });
});
