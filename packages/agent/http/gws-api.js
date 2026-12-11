'use strict';

// Verbatim-moved out of handleMemdaApi
// (api-memda.js) — Google Workspace account management routes. Deps injected
// per-call from api-memda.js's module state (same pattern as
// handleListeningApi's { brain, ensureBrainInit }) — no circular require back
// onto api-memda.js.
const path = require('path');
const fsp = require('fs').promises;
const { jsonResponse, readBody } = require('./api-utils');
const { createSseSender } = require('../lib/sse-sender');

// The account-list route; exported so tests address it without spelling the path.
const GWS_ACCOUNTS_PATH = '/api/memda/gws/accounts';

function handleGwsApi(req, res, url, deps) {
  const {
    apiRead,
    authFlows,
    brain,
    completeGoogleAuthFlow,
    errorSink,
    execFileAsync,
    GOOGLE_OAUTH_FLOW_TTL_MS,
    // Test-only seam: lets tests supply a fake `capabilities.imessage` shape
    // instead of exercising the real getLiveCapabilities()/chat-db-reader path
    // (Never open chat.db in a test). Undefined in production.
    imessageCapabilitiesOverride,
    saveGwsProfileRequest,
    setupReturnUrl,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // ── Google Workspace Account Management ─────────────────────────────

  // GET /api/memda/gws/accounts — list accounts + per-account API status + platform info
  if (p === GWS_ACCOUNTS_PATH && m === 'GET') {
    (async () => {
      try {
        const summaryOnly = params.get('summary') === '1';
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
        let skillPlanner = null;
        try { skillPlanner = require('../skills/skill-planner'); } catch { /* expected: require('../skills/skill-planner') — fails when the planner's optional deps are missing; skillPlanner stays null and the health-alert clear per account is skipped */ }
        const accounts = gwsSetup.listAccounts();
        // Keep the generic gws account router + routing map current so coding-agent
        // sessions can use connected accounts without re-auth. Best-effort.
        try {
          if (typeof gwsSetup.installGwsRouter === 'function') gwsSetup.installGwsRouter();
          if (typeof gwsSetup.writeAccountRoutingMap === 'function') gwsSetup.writeAccountRoutingMap();
        } catch (error) { errorSink.report('api-memda', 'gws_router_install', error); }
        const gwsProfiles = typeof gwsSetup.getGwsProfiles === 'function' ? gwsSetup.getGwsProfiles() : [];
        const routerStatus = typeof gwsSetup.getGwsRouterStatus === 'function'
          ? gwsSetup.getGwsRouterStatus()
          : null;
        const hasClientSecret = gwsProfiles.length
          ? gwsProfiles.some(p => p.hasClientSecret)
          : !!gwsSetup.getClientCredentials();
        let gwsInstalled = false;
        let gwsVersion = null;
        try {
          gwsInstalled = gwsSetup.isGwsInstalled();
          if (gwsInstalled) {
            gwsVersion = (await execFileAsync(
              gwsSetup.getGwsBinary(),
              ['--version'],
              { encoding: 'utf8', timeout: 5000, env: gwsSetup.getGwsEnv() }
            )).stdout.split('\n')[0].trim();
          }
        } catch { /* expected: gws --version probe — execFile fails or times out (5s) when the gws binary is missing or wedged; the response carries gwsVersion:null with gwsInstalled as detected */ }
        // Detected binary/config info — surfaces which gws (system vs plugin helpers)
        // and which OAuth client is active. Used by Setup UI to flag generic vs
        // corporate-approved clients.
        let detectedConfig = null;
        try { detectedConfig = gwsSetup.getDetectedConfig(); } catch { /* expected: gwsSetup.getDetectedConfig — throws when no gws config file is present; the response carries detectedConfig:null */ }

        // Get per-account API status
        const accountDetails = [];
        let sourceLastSync = {};
        try {
          sourceLastSync = await apiRead('sourceLastSync', { channels: accounts.map(account => account.email) });
        } catch { /* expected: apiRead('sourceLastSync') — fails when the sources store has no sync rows for these accounts; sourceLastSync stays {} and every detail.lastSync is null */ }
        const summarizeAuthIssue = (err) => {
          const msg = err && err.message ? err.message : String(err || '');
          if (/invalid_grant|expired or revoked|revoked/i.test(msg)) {
            return 'Google says the saved refresh token expired or was revoked. Reconnect this account; this is separate from OAuth app verification.';
          }
          if (/missing refresh_token/i.test(msg)) {
            return 'The saved credential is missing a refresh token. Reconnect this account to grant offline access.';
          }
          return msg ? 'Google account credential needs attention. Reconnect this account if sync does not resume.' : null;
        };
        for (const acct of accounts) {
          const detail = {
            email: acct.email,
            type: 'google',
            accountKind: acct.accountKind || 'google',
            accountLabel: acct.accountLabel || 'Google',
            accountDescription: acct.accountDescription || 'Google account',
            domain: acct.domain || null,
            profileId: acct.profileId || null,
            profileLabel: acct.profileLabel || null,
            profileSource: acct.profileSource || null,
            oauthClient: acct.oauthClient || null,
            // 'pool' when this account file was written by a pool import (a NON-secret
            // marker from the account JSON; setup.js `_accountRecord` reads it). CTM's own-account
            // counter (lib/pool-credential-adapters.js) excludes it, so a machine using a shared
            // credential never claims to hold one. Never a token.
            provenance: acct.provenance || null,
            isDefault: acct.active,
            tokenValid: false,
            reauthRequired: !!acct.reauthRequired,
            authIssue: summarizeAuthIssue(acct.lastRefreshError),
            syncMode: 'paused',
            lastSync: null,
            apiHealthPending: false,
            apiHealthCheckedAt: null,
            apis: {},
            connectedServices: [],
            routerStatus: routerStatus && routerStatus.accounts
              ? (routerStatus.accounts[acct.email] || { mapPresent: false, cacheWarm: false, agentOk: false, reason: 'account is absent from the routing map' })
              : { mapPresent: false, cacheWarm: false, agentOk: false, reason: 'router status is unavailable' },
            health: {
              profileOk: false,
              apiOk: null,
              agentOk: !!(routerStatus && routerStatus.accounts && routerStatus.accounts[acct.email] && routerStatus.accounts[acct.email].agentOk),
            },
          };
          try {
            const creds = await gwsSetup.getCredentials(
              acct.email,
              acct.profileId ? { profileId: acct.profileId } : {}
            );
            if (creds && creds.access_token) {
              detail.tokenValid = true;
              detail.health.profileOk = true;
              detail.reauthRequired = false;
              detail.authIssue = null;
              detail.syncMode = 'auto';
              if (skillPlanner && typeof skillPlanner.clearResolvedGoogleWorkspaceHealthAlerts === 'function') {
                try {
                  await skillPlanner.clearResolvedGoogleWorkspaceHealthAlerts({
                    email: acct.email,
                    profileId: acct.profileId || null,
                    authenticated: true,
                  });
                } catch (error) { errorSink.report('api-memda', 'clear_gws_health_alerts', error); }
              }
              if (summaryOnly) {
                detail.apiHealthPending = true;
              } else {
                const apiResults = await gwsSetup.testApis(creds.access_token);
                detail.health.apiOk = apiResults.every(result => result.enabled);
                detail.apiHealthCheckedAt = new Date().toISOString();
                for (const r of apiResults) {
                  detail.apis[r.name.toLowerCase()] = r.enabled;
                }
                detail.connectedServices = Object.keys(detail.apis).filter(k => detail.apis[k]);
              }
            }
          } catch (error) { detail.authIssue = detail.authIssue || summarizeAuthIssue(error); }
          detail.lastSync = sourceLastSync[acct.email] || null;
          accountDetails.push(detail);
        }

        // Slack status
        let slack = { connected: false, team: null };
        try {
          const slackMcp = require('../tools/slack-mcp');
          const token = slackMcp.loadToken();
          if (token && token.access_token) {
            slack = { connected: true, team: token.team_name || null };
          }
        } catch { /* expected: slack-mcp loadToken — throws when the Slack token file is absent or unreadable; the response's slack field stays {connected:false} */ }

        // macOS native detection
        const macosNative = {
          available: process.platform === 'darwin',
          calendar: process.platform === 'darwin',
          email: process.platform === 'darwin',
          messages: await buildIMessageStatus(brain, imessageCapabilitiesOverride),
        };

        jsonResponse(res, {
          accounts: accountDetails,
          slack,
          macosNative,
          gwsInstalled,
          gwsVersion,
          hasClientSecret,
          detectedConfig,
          profiles: gwsProfiles,
          profileDiscovery: typeof gwsSetup.describeProfileDiscovery === 'function'
            ? gwsSetup.describeProfileDiscovery()
            : null,
          routerStatus,
          summaryOnly,
        });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    })();
    return true;
  }

  // POST /api/memda/gws/profiles/add — persist a custom gws source/profile
  if (p === '/api/memda/gws/profiles/add' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
        if (typeof gwsSetup.saveGwsProfile !== 'function') {
          jsonResponse(res, { error: 'Custom gws profiles are not supported by this Memda version' }, 500);
          return;
        }
        jsonResponse(res, saveGwsProfileRequest(gwsSetup, body));
      } catch (e) {
        jsonResponse(res, { error: e.message }, Number(e.statusCode) || 400);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, Number(e.statusCode) || 400));
    return true;
  }

  // POST /api/memda/gws/accounts/add — start OAuth flow
  if (p === '/api/memda/gws/accounts/add' && m === 'POST') {
    (async () => {
      try {
        let body = {};
        try { body = await readBody(req); } catch { body = {}; }
        const profileId = body && body.profileId ? String(body.profileId) : null;
        const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
        const profiles = typeof gwsSetup.getGwsProfiles === 'function' ? gwsSetup.getGwsProfiles() : [];
        let detectedConfig = null;
        try { detectedConfig = gwsSetup.getDetectedConfig(); } catch { /* expected: gwsSetup.getDetectedConfig — throws when no gws config file is present; detectedConfig:null selects the default profile below */ }
        const activeProfileId = detectedConfig && detectedConfig.profileId;
        const selectedProfile = profileId
          ? profiles.find(p => p.id === profileId)
          : (profiles.find(p => p.id === activeProfileId) || profiles[0] || null);
        if (profileId && !selectedProfile) {
          jsonResponse(res, { error: `Unknown gws profile: ${profileId}` }, 400);
          return;
        }
        if (selectedProfile && !selectedProfile.hasClientSecret) {
          jsonResponse(res, { error: `No OAuth client credentials found for ${selectedProfile.label}. Config: ${selectedProfile.configDir}` }, 400);
          return;
        }
        if (!selectedProfile && !gwsSetup.getClientCredentials()) {
          jsonResponse(res, { error: 'No OAuth client credentials found. Configure a gws profile first.' }, 400);
          return;
        }
        const flow = authFlows.createAuthFlow({
          provider: 'google',
          profileId,
          ttlMs: GOOGLE_OAUTH_FLOW_TTL_MS,
          metadata: {
            retryable: false,
            accountHealthy: null,
            userMessage: 'Waiting for Google sign-in to finish.',
          },
        });
        const flowId = flow.flowId;
        const returnUrl = setupReturnUrl(req, flowId);
        jsonResponse(res, { ok: true, flowId, detectedConfig });

        // Run OAuth in background
        gwsSetup.setupGws({ profileId, flowId, returnUrl }).then(result => {
          completeGoogleAuthFlow(flowId, gwsSetup, result, { profileId });
        }).catch(err => {
          authFlows.failAuthFlow(flowId, err, {
            profileId,
            metadata: {
              retryable: true,
              accountHealthy: false,
              userMessage: err && err.message ? err.message : 'Google OAuth failed. Try connecting this account again.',
            },
          });
        });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    })();
    return true;
  }

  // GET /api/memda/gws/accounts/poll/:id — poll OAuth completion status
  if (p.startsWith('/api/memda/gws/accounts/poll/') && m === 'GET') {
    const flowId = p.split('/').pop();
    const flow = authFlows.getAuthFlowResponse(flowId);
    if (!flow) {
      jsonResponse(res, { error: 'Unknown flow ID' }, 404);
    } else {
      jsonResponse(res, flow);
    }
    return true;
  }

  // GET /api/memda/gws/accounts/stream — SSE push of OAuth flow + sync progress.
  // Lets the Integrations UI update the instant a sign-in completes (and again when
  // the one-off sync finishes) instead of relying solely on the 2s poll. The poll
  // remains as a fallback for clients that don't open this stream.
  if (p === '/api/memda/gws/accounts/stream' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    const sendAccountEvent = createSseSender(res, { chunking: false });
    sendAccountEvent({ ok: true, ts: Date.now() }, { event: 'hello' });
    const bus = require('../events/event-bus');
    const onFlow = (payload) => { sendAccountEvent(payload, { event: 'auth_flow' }); };
    bus.on('auth_flow', onFlow);
    const heartbeat = setInterval(() => { sendAccountEvent({}, { event: 'ping' }); }, 25000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return; cleaned = true;
      clearInterval(heartbeat);
      try { bus.removeListener('auth_flow', onFlow); } catch { /* expected: event-bus removeListener on cleanup — throws only after the bus itself was torn down at shutdown; the heartbeat is already cleared and the listener dies with the bus */ }
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    return true;
  }

  // POST /api/memda/gws/accounts/remove — remove account credentials
  if (p === '/api/memda/gws/accounts/remove' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const email = body.email;
        const profileId = body.profileId ? String(body.profileId) : null;
        if (!email || typeof email !== 'string' || email.includes('/') || email.includes('\\') || !email.includes('@')) {
          jsonResponse(res, { error: 'Invalid email' }, 400); return;
        }
        const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
        const removed = typeof gwsSetup.removeAccount === 'function'
          ? gwsSetup.removeAccount(email, profileId)
          : false;
        if (!removed) { jsonResponse(res, { error: 'Account not found' }, 404); return; }
        jsonResponse(res, { ok: true, removed: email, profileId });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // POST /api/memda/gws/accounts/default — set default account
  if (p === '/api/memda/gws/accounts/default' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const email = body.email;
        const profileId = body.profileId ? String(body.profileId) : null;
        if (!email || typeof email !== 'string' || email.includes('/') || email.includes('\\') || !email.includes('@')) {
          jsonResponse(res, { error: 'Invalid email' }, 400); return;
        }
        const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
        gwsSetup.switchAccount(email, profileId);
        jsonResponse(res, { ok: true, default: email, profileId });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  // POST /api/memda/gws/accounts/reauth — re-run OAuth for existing account
  if (p === '/api/memda/gws/accounts/reauth' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const email = body.email;
        const profileId = body.profileId ? String(body.profileId) : null;
        if (!email || typeof email !== 'string' || email.includes('/') || email.includes('\\') || !email.includes('@')) {
          jsonResponse(res, { error: 'Invalid email' }, 400); return;
        }
        const gwsSetup = require('../skills/_bundled/gws-workspace/setup');
        const flow = authFlows.createAuthFlow({
          provider: 'google',
          principal: email,
          profileId,
          ttlMs: GOOGLE_OAUTH_FLOW_TTL_MS,
          metadata: {
            email,
            retryable: false,
            accountHealthy: null,
            userMessage: `Waiting for Google sign-in to finish for ${email}.`,
          },
        });
        const flowId = flow.flowId;
        const returnUrl = setupReturnUrl(req, flowId);
        let detectedConfig = null;
        try { detectedConfig = gwsSetup.getDetectedConfig(); } catch { /* expected: gwsSetup.getDetectedConfig — throws when no gws config file is present; the response carries detectedConfig:null alongside the flowId */ }
        jsonResponse(res, { ok: true, flowId, detectedConfig });

        gwsSetup.setupGws({ account: email, profileId, flowId, returnUrl }).then(result => {
          completeGoogleAuthFlow(flowId, gwsSetup, result, { email, profileId });
        }).catch(err => {
          authFlows.failAuthFlow(flowId, err, {
            principal: email,
            profileId,
            metadata: {
              email,
              retryable: true,
              accountHealthy: false,
              userMessage: err && err.message ? err.message : 'Google OAuth failed. Try reconnecting this account again.',
            },
          });
        });
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    }).catch(e => jsonResponse(res, { error: e.message }, 400));
    return true;
  }

  return false;
}

// `macosNative.messages` for the Setup UI's
// Messages row. Capability facts (dbPresent/fullDiskAccess/lastIngestAt/maxRowid)
// come from getLiveCapabilities()'s inspectIMessage — this NEVER opens chat.db
// itself. `count`/`adapterEnabled`/`servicesConfigured` are read here since
// they're not part of the live-capabilities contract.
async function buildIMessageStatus(brain, imessageCapabilitiesOverride) {
  const imessage = imessageCapabilitiesOverride
    || require('../runtime/live-capabilities').getLiveCapabilities({ lane: 'chat', brain }).capabilities.imessage
    || {};
  let count = null;
  try {
    count = brain.getDb().prepare(
      "SELECT COUNT(*) AS c FROM memories WHERE source='imessage' AND archived_at IS NULL"
    ).get().c;
  } catch { /* expected: brain.getDb count query — throws when the brain DB isn't initialized or the memories table is unavailable; count stays null */ }
  let config = {};
  try {
    const cfgPath = path.join(__dirname, '..', 'memda-config.json');
    config = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
  } catch { /* expected: memda-config.json read — ENOENT before any config has been saved, or malformed JSON; config stays {} so the defaults below apply */ }
  return {
    dbPresent: imessage.dbPresent,
    fullDiskAccess: imessage.fullDiskAccess,
    // The exec the FDA grant
    // must name, so the CTM banner can show the exact file (null on an older live-capabilities).
    fdaTarget: imessage.fdaTarget || null,
    lastIngestAt: imessage.lastIngestAt,
    maxRowid: imessage.maxRowid,
    count,
    adapterEnabled: config.adapters?.imessage?.enabled !== false,
    servicesConfigured: config.adapters?.imessage?.services || ['iMessage', 'SMS', 'RCS'],
    note: imessage.note,
  };
}

module.exports = {
  handleGwsApi,
  buildIMessageStatus,
  GWS_ACCOUNTS_PATH,
};
