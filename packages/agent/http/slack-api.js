'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js) — every /api/memda/slack* route (status,
// repair-owner, auth OAuth flow). These were non-adjacent in the original file
// (the provider-neutral /api/memda/auth/flows/poll/:id route sits between
// slack/status and slack/repair-owner, and stays in api-memda.js — it is
// not Slack-specific), so this module concatenates two formerly
// separate ranges in route order. Deps threaded as parameters, same
// pattern as http/skills-api.js ({ errorSink }) — no circular require back
// onto api-memda.js. The legacy Slack-history ingest routes were deleted by
// a later refactor.
const { jsonResponse } = require('./api-utils');
const { completeSlackAuthFlow } = require('../auth/provider-flows');

// Start the Slack OAuth flow (browser + the temporary callback server on port 3118
// inside this process) and report what happened. Extracted verbatim out of the
// POST /api/memda/slack/auth route so the Connections surface route (see
// POST /api/memda/connections/slack/reconnect) starts the SAME flow instead of a
// copy of it — the two routes differ only in how they shape the response.
//
// `force` is the whole difference between the two callers: /slack/auth keeps its
// "already authorized → just verify" shortcut, while Reconnect must always open the
// browser (a row in `reconnect_required` is exactly the case where a token file
// exists but Slack has stopped accepting it, so the shortcut would do nothing).
async function startSlackAuthFlow({ authFlows = require('../auth/flow-manager'), force = false } = {}) {
  const slackMcp = require('../tools/slack-mcp');
  const flow = authFlows.createAuthFlow({ provider: 'slack' });
  const flowId = flow.flowId;
  if (!force && await slackMcp.isAuthenticated()) {
    const verified = await completeSlackAuthFlow(flowId);
    const status = authFlows.getAuthFlowResponse(flowId);
    return { flowId, started: false, verified: Boolean(verified && verified.status === 'complete'), status };
  }
  // Start OAuth — opens browser, temp server on port 3118 handles callback. The
  // route has already been answered by the time this settles; the flow manager and
  // the console carry the outcome.
  slackMcp.authenticate({ force: true }).then(() => {
    completeSlackAuthFlow(flowId).then(status => {
      if (status && status.status === 'complete') console.log('[memda] Slack OAuth completed');
      else console.error('[memda] Slack OAuth verification failed:', status && status.error);
    });
  }).catch(err => {
    authFlows.failAuthFlow(flowId, err);
    console.error('[memda] Slack OAuth failed:', err.message);
  });
  return { flowId, started: true };
}

function handleSlackApi(req, res, url, deps) {
  const { authFlows, errorSink } = deps;
  const p = url.pathname;
  const m = req.method;

  // GET /api/memda/slack/status — check Slack OAuth status
  if (p === '/api/memda/slack/status' && m === 'GET') {
    (async () => {
      try {
        const slackMcp = require('../tools/slack-mcp');
        const { getSlackOwnerRepairState } = require('../tools/slack-owner');
        const { clearResolvedSlackHealthAlerts } = require('../skills/skill-planner');
        const authenticated = await slackMcp.isAuthenticated();
        const token = slackMcp.loadToken();
        const owner = getSlackOwnerRepairState();
        let clearedAlerts = 0;
        if (authenticated) {
          try {
            const cleared = await clearResolvedSlackHealthAlerts({
              authenticated: true,
              ownerConfigured: owner.configured,
            });
            clearedAlerts = cleared.cleared || 0;
          } catch (error) { errorSink.report('api-memda', 'clear_slack_health_alerts', error); }
        }
        jsonResponse(res, {
          data: {
            authenticated,
            team: token?.team_name,
            user: token?.user_id,
            obtained_at: token?.obtained_at,
            owner_configured: owner.configured,
            owner_can_repair: owner.canRepair,
            cleared_stale_alerts: clearedAlerts,
          },
        });
      } catch (e) {
        jsonResponse(res, { data: { authenticated: false, error: e.message } });
      }
    })();
    return true;
  }

  // POST /api/memda/slack/repair-owner — derive Slack owner id from OAuth token
  if (p === '/api/memda/slack/repair-owner' && m === 'POST') {
    // clearServiceAlerts is now async (brainWrite-routed) —
    // an async IIFE, matching /slack/status above, so the write is awaited (and its
    // rejection caught) instead of fired-and-forgotten with an unhandled rejection.
    (async () => {
      try {
        const { repairSlackOwnerIdentity } = require('../tools/slack-owner');
        const { clearServiceAlerts } = require('../skills/skill-planner');
        const result = repairSlackOwnerIdentity({ persist: true });
        if (!result.ok) {
          jsonResponse(res, {
            ok: false,
            error: result.error || 'Could not repair Slack owner identity',
            needsSlackAuth: !!result.needsSlackAuth,
          }, result.needsSlackAuth ? 409 : 500);
          return;
        }
        await clearServiceAlerts('slack');
        jsonResponse(res, {
          ok: true,
          user_id_configured: true,
          source: result.source,
          persisted: !!result.persisted,
          already_configured: !!result.alreadyConfigured,
        });
      } catch (e) {
        jsonResponse(res, { ok: false, error: e.message }, 500);
      }
    })();
    return true;
  }

  // POST /api/memda/slack/auth — start OAuth flow (opens browser)
  if (p === '/api/memda/slack/auth' && m === 'POST') {
    (async () => {
      try {
        const result = await startSlackAuthFlow({ authFlows });
        if (result.started) {
          jsonResponse(res, { ok: true, pending: true, flowId: result.flowId });
        } else if (result.verified) {
          jsonResponse(res, { ok: true, already: true, flowId: result.flowId, status: result.status });
        } else {
          jsonResponse(res, { ok: false, flowId: result.flowId, error: result.status?.error || 'Slack authentication needs attention' }, 409);
        }
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    })();
    return true;
  }

  return false;
}

module.exports = { handleSlackApi, startSlackAuthFlow };
