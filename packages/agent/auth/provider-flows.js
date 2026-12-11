'use strict';

const authFlows = require('./flow-manager');

// Kick a one-off, account-scoped sync the instant a Google account connects, so the
// Integrations UI can show "Last sync: just now" as concrete proof instead of the
// stale "never" that only clears on the 6–12h schedule. Fire-and-forget: never blocks
// the flow response, and emits syncing → synced over the event-bus so the UI repaints.
function _defaultTriggerAccountSync({ flowId, email, profileId }) {
  if (!email) return;
  const path = require('path');
  let bus = null;
  try { bus = require('../events/event-bus'); } catch { /* expected: require of the event-bus — absent in the CLI/setup-only install; the account sync below still runs and only the live syncing→synced UI repaint is skipped */ }
  const emit = (status, extra) => {
    if (bus && typeof bus.emitAuthFlow === 'function') {
      try {
        bus.emitAuthFlow({
          flowId,
          provider: 'google',
          email,
          profileId: profileId || null,
          status,
          terminal: false,
          retryable: false,
          accountHealthy: status === 'synced' ? !!(extra && extra.ok) : true,
          userMessage: status === 'syncing'
            ? 'Google account connected. Memda is syncing recent data.'
            : 'Google account connected. Sync status has been updated.',
          ...(extra || {}),
        });
      } catch (error) { console.warn('[provider-flows] auth-flow ' + status + ' event emit failed: ' + (error?.message || error)); }
    }
  };
  emit('syncing');
  // Hermetic tests set this so the connect path keeps emitting events without
  // launching a real sync subprocess.
  if (process.env.MEMDA_DISABLE_CONNECT_SYNC === '1') {
    emit('synced', { ok: true });
    return;
  }
  try {
    const { spawn } = require('child_process');
    const runPath = path.join(__dirname, '..', 'skills', '_bundled', 'gws-workspace', 'run.js');
    const child = spawn(process.execPath, [runPath, '--account', email], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env },
      stdio: 'ignore',
    });
    child.on('error', () => emit('synced', { ok: false }));
    child.on('close', (code) => emit('synced', { ok: code === 0 }));
    if (typeof child.unref === 'function') child.unref();
  } catch {
    emit('synced', { ok: false });
  }
}

async function completeGoogleAuthFlow(flowId, gwsSetup, result, opts = {}) {
  const requestedEmail = opts.email || null;
  const requestedProfileId = opts.profileId || null;
  const email = requestedEmail || (result && result.email) || null;
  const profileId = (result && result.profileId) || requestedProfileId || null;
  if (!result || !result.success) {
    const mismatch = result && result.code === 'account_mismatch';
    const classified = result && result.code && result.code !== 'account_mismatch';
    return authFlows.failAuthFlow(flowId, result && result.error ? result.error : 'OAuth failed', {
      principal: email,
      profileId,
      metadata: mismatch
        ? {
            email,
            code: 'account_mismatch',
            expectedEmail: result.expectedEmail || email,
            actualEmail: result.email || null,
            retryable: true,
            accountHealthy: false,
            userMessage: result.error || 'Google sign-in used a different account. Try again and choose the expected account.',
          }
        : classified
          ? {
              email,
              code: result.code,
              recovery: result.recovery || 'show_byo_and_helper_options',
              rawError: result.rawError || null,
              retryable: result.code === 'user_denied' || result.code === 'browser_blocked',
              accountHealthy: false,
              userMessage: result.userMessage || result.error || 'Google sign-in failed.',
            }
          : {
            email,
            retryable: true,
            accountHealthy: false,
            userMessage: result && result.error ? result.error : 'Google OAuth failed. Review the available Google account sources in Setup.',
          },
    });
  }
  if (!email) {
    return authFlows.failAuthFlow(flowId, 'OAuth completed, but CTM could not identify the Google account.', {
      profileId,
      metadata: {
        retryable: true,
        accountHealthy: false,
        userMessage: 'Google returned authorization, but Memda could not identify the account email.',
      },
    });
  }
  try {
    const creds = await gwsSetup.getCredentials(email, profileId ? { profileId } : {});
    if (creds && creds.access_token) {
      let clearedAlerts = 0;
      try {
        const skillPlanner = opts.skillPlanner || require('../skills/skill-planner');
        const cleared = await skillPlanner.clearResolvedGoogleWorkspaceHealthAlerts({
          email,
          profileId,
          authenticated: true,
        });
        clearedAlerts = cleared && cleared.cleared ? cleared.cleared : 0;
      } catch (error) { console.warn('[provider-flows] clearing resolved Google Workspace health alerts failed: ' + (error?.message || error)); }
      const completed = authFlows.completeAuthFlow(flowId, {
        principal: email,
        profileId,
        metadata: {
          email,
          clearedAlerts,
          retryable: false,
          accountHealthy: true,
          userMessage: `Google account ${email} is connected and usable.`,
        },
      });
      try {
        const triggerSync = opts.triggerAccountSync || _defaultTriggerAccountSync;
        triggerSync({ flowId, email, profileId });
      } catch (error) { console.warn('[provider-flows] post-connect account sync trigger failed for ' + email + ': ' + (error?.message || error)); }
      // Refresh the generic gws router map so the new account is usable in agent
      // sessions immediately (best-effort).
      try {
        if (gwsSetup && typeof gwsSetup.installGwsRouter === 'function') gwsSetup.installGwsRouter();
        if (gwsSetup && typeof gwsSetup.writeAccountRoutingMap === 'function') gwsSetup.writeAccountRoutingMap();
      } catch (error) { console.warn('[provider-flows] gws router/routing-map refresh after connect failed: ' + (error?.message || error)); }
      return completed;
    }
    return authFlows.failAuthFlow(
      flowId,
      `OAuth completed, but ${email} is still not usable. Try reconnecting and choose the same Google account.`,
      {
        principal: email,
        profileId,
        metadata: {
          email,
          retryable: true,
          accountHealthy: false,
          userMessage: `Google returned authorization, but ${email} is still not usable. Try reconnecting and choose the same Google account.`,
        },
      }
    );
  } catch (err) {
    return authFlows.failAuthFlow(flowId, err, {
      principal: email,
      profileId,
      metadata: {
        email,
        retryable: true,
        accountHealthy: false,
        userMessage: err && err.message ? err.message : 'Google credentials could not be verified after sign-in.',
      },
    });
  }
}

async function verifySlackAuth(deps = {}) {
  const slackMcp = deps.slackMcp || require('../tools/slack-mcp');
  const slackOwner = deps.slackOwner || require('../tools/slack-owner');
  const skillPlanner = deps.skillPlanner || require('../skills/skill-planner');

  const authenticated = await slackMcp.isAuthenticated();
  const token = slackMcp.loadToken();
  if (!authenticated || !token || !token.access_token) {
    return {
      ok: false,
      error: 'Slack OAuth completed, but the saved token is not usable. Reconnect Slack and approve access again.',
    };
  }

  const repaired = slackOwner.repairSlackOwnerIdentity({ persist: true });
  if (!repaired.ok) {
    return {
      ok: false,
      error: repaired.error || 'Slack connected, but Memda could not identify the Slack owner account.',
      needsSlackAuth: !!repaired.needsSlackAuth,
    };
  }

  let clearedAlerts = 0;
  try {
    const cleared = await skillPlanner.clearResolvedSlackHealthAlerts({
      authenticated: true,
      ownerConfigured: true,
    });
    clearedAlerts = cleared && cleared.cleared ? cleared.cleared : 0;
  } catch (error) { console.warn('[provider-flows] clearing resolved Slack health alerts failed: ' + (error?.message || error)); }

  const userId = token.user_id || repaired.userId || null;
  return {
    ok: true,
    principal: userId,
    metadata: {
      user: userId,
      team: token.team_name || null,
      teamId: token.team_id || null,
      ownerConfigured: true,
      ownerSource: repaired.source || null,
      clearedAlerts,
    },
  };
}

async function completeSlackAuthFlow(flowId, deps = {}) {
  try {
    const verified = await verifySlackAuth(deps);
    if (!verified.ok) {
      return authFlows.failAuthFlow(flowId, verified.error || 'Slack authentication failed', {
        principal: verified.principal || null,
        metadata: verified.metadata || {},
      });
    }
    return authFlows.completeAuthFlow(flowId, {
      principal: verified.principal || null,
      metadata: verified.metadata || {},
    });
  } catch (err) {
    return authFlows.failAuthFlow(flowId, err);
  }
}

module.exports = {
  completeGoogleAuthFlow,
  verifySlackAuth,
  completeSlackAuthFlow,
};
