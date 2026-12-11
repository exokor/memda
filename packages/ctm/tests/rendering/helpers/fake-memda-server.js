'use strict';

const http = require('http');
const crypto = require('crypto');
const { pagedRegistryResponse, pagedPricingResponse, pagedFactsResponse, pagedCodingCatalogResponse } = require('./paged-registry');

const port = Number(process.env.MEMDA_PORT || process.env.PORT || 3457);

const state = {
  providers: [],
  defaultProvider: 'anthropic',
  defaultModel: 'claude-test-model',
};

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sse(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1024 * 1024) {
        reject(new Error('request_body_too_large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function providerName(type) {
  const names = {
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    google: 'Google',
    deepseek: 'DeepSeek',
    moonshot: 'Moonshot',
  };
  return names[type] || type;
}

function upsertProvider(input) {
  const type = String(input.type || input.provider || '').trim() || 'anthropic';
  const id = String(input.id || `${type}-default`);
  const existing = state.providers.find((provider) => provider.id === id || provider.type === type);
  const row = {
    id,
    name: input.name || providerName(type),
    type,
    auth_method: input.auth_method || 'api_key',
    enabled: input.enabled === false ? 0 : 1,
    has_key: !!(input.api_key || input.apiKey || input.apiKeyEncrypted || input.has_key),
    is_default_instance: !!input.set_default || state.providers.length === 0,
    created_at: existing?.created_at || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (existing) Object.assign(existing, row);
  else state.providers.push(row);
  if (row.is_default_instance || input.set_default) {
    state.defaultProvider = type;
    state.defaultModel = input.model || state.defaultModel;
  }
  return row;
}

function modelRows() {
  return state.providers.map((provider) => ({
    id: `${provider.id}:${provider.type}-render-fixture`,
    provider_id: provider.id,
    model_id: `${provider.type}-render-fixture`,
    display_name: `${provider.name} Render Fixture`,
    capabilities: ['chat', 'code'],
    cost_per_1m_input: 0,
    cost_per_1m_output: 0,
  }));
}

function overview() {
  return {
    providers: state.providers,
    models: modelRows(),
    gateways: [],
    health: { providers: {} },
    tier_defaults: {},
    defaults: { defaults: [] },
    shadow_config: { shadow: { enabled: false, models: [] }, counts: {} },
    routing_policy: routingPolicy(),
    catalog_status: 'ok',
    catalog_warnings: [],
  };
}

function routingPolicy() {
  const provider = state.providers.find((row) => row.type === state.defaultProvider) || state.providers[0] || null;
  const providerType = provider?.type || state.defaultProvider || 'anthropic';
  const providerId = provider?.id || `${providerType}-default`;
  const model = state.defaultModel || `${providerType}-render-fixture`;
  const chain = [{
    order: 1,
    role: 'primary',
    provider_id: providerId,
    provider_type: providerType,
    runtime_type: providerType,
    provider_name: providerName(providerType),
    model,
    model_id: model,
    enabled: true,
    source: 'provider-card',
    reason: 'Fake render-test route',
  }];
  return {
    seeded: true,
    persisted: true,
    policy_id: 'default',
    chain_source: 'effective',
    generated_at: new Date().toISOString(),
    settings: {
      mode: 'smart',
      fallback_enabled: true,
      cli_tail: true,
      finalization_fallback: true,
    },
    default: {
      configured_provider_type: providerType,
      source: 'provider-card',
      status: 'usable',
      provider_type: providerType,
      runtime_type: providerType,
      provider_name: providerName(providerType),
      model,
      reason: 'Fake render-test route',
      candidate: chain[0],
    },
    routes: chain,
    available: [],
    chain,
    candidates: chain,
    excluded: [],
    recommendations: [],
    actions: [],
    sources: { user_count: 0, generated_count: 1, effective_count: 1 },
    user_routes: [],
    generated_routes: chain,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);

  try {
    // Desktop boot probes these public read endpoints even on the Sessions page.
    // Model the real DTOs and the render page's two loopback origins instead of emitting noise.
    if (req.method === 'GET' && ['/api/memda/health', '/api/memda/alerts'].includes(url.pathname)) {
      const origin = req.headers.origin;
      if (origin === `http://127.0.0.1:${port - 1}` || origin === `http://localhost:${port - 1}`) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      json(res, 200, url.pathname === '/api/memda/health' ? { status: 'ok' } : { alerts: [] });
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/health')) {
      json(res, 200, { ok: true, service: 'fake-memda-render-test' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/memda/status') {
      json(res, 200, {
        ok: true,
        memda_provider: state.defaultProvider,
        memda_model: state.defaultModel,
        provider_status: { ok: true },
      });
      return;
    }
    // A fresh Memda install has no chat history. MEMDA's chat panel renders its composer
    // (#memda-chat-input) only after this request succeeds, so the fake must answer it.
    if (req.method === 'GET' && url.pathname === '/api/memda/chat/history') {
      json(res, 200, { data: [] });
      return;
    }
    // Google Workspace / private-services account list, consumed by CTM's Setup view
    // (`loadConnectedServices()` -> `/api/memda/gws/accounts?summary=1` then the full form;
    // public/js/setup-private-services-lifetime.js:582,599). Real route + response shape:
    // packages/agent/http/gws-api.js:36-197, jsonResponse at :178-192. The values below are that
    // route's "no gws install, no accounts configured" branch: `listAccounts()` empty
    // (accounts: []), no Slack token (`slack-mcp.loadToken()` throws -> {connected:false}),
    // `isGwsInstalled()` false (so `gwsVersion` stays null), `getDetectedConfig()` throwing
    // with no config file (detectedConfig: null), `getGwsProfiles()` empty (profiles: [],
    // hasClientSecret: false), and `getGwsRouterStatus()`'s empty-routing-map result
    // (packages/agent/skills/_bundled/gws-workspace/setup.js:1577-1622). Before this route existed the
    // harness answered 404, which every page that boots the Setup view logs as a console error
    // ("Failed to load resource: ... 404") -- harmless to the app (the client is defensive,
    // `d.accounts || []`, `d.macosNative || {}`) but fatal to specs that assert zero console errors.
    if (req.method === 'GET' && url.pathname === '/api/memda/gws/accounts') {
      const darwin = process.platform === 'darwin';
      json(res, 200, {
        accounts: [],
        slack: { connected: false, team: null },
        macosNative: {
          available: darwin,
          calendar: darwin,
          email: darwin,
          // real buildIMessageStatus(): packages/agent/http/gws-api.js:412-437 with no brain rows and
          // no memda-config.json -> count null, adapterEnabled true, default services list.
          messages: {
            dbPresent: false,
            fullDiskAccess: false,
            lastIngestAt: null,
            maxRowid: null,
            count: null,
            adapterEnabled: true,
            servicesConfigured: ['iMessage', 'SMS', 'RCS'],
            note: null,
          },
        },
        gwsInstalled: false,
        gwsVersion: null,
        hasClientSecret: false,
        detectedConfig: null,
        profiles: [],
        // real describeProfileDiscovery(): packages/agent/skills/_bundled/gws-workspace/setup.js:235-258
        profileDiscovery: { probedRoots: [], profiles: [] },
        routerStatus: {
          routerInstalled: false,
          routerCurrent: false,
          mapPath: null,
          mapAccountCount: 0,
          mapDefault: null,
          tokenCache: {},
          accounts: {},
        },
        summaryOnly: url.searchParams.get('summary') === '1',
      });
      return;
    }
    if (req.method === 'POST' && (url.pathname === '/api/memda/chat' || url.pathname === '/api/memda/coding/turn')) {
      await readJson(req);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      sse(res, {
        type: 'model_selected',
        provider: state.defaultProvider,
        model: state.defaultModel,
        reason: 'fake_render_test',
      });
      sse(res, {
        type: 'tool_call',
        id: 'fake-shell-1',
        tool: 'run_shell',
        args: { command: 'git status --short' },
        summary: 'Check worktree status',
      });
      sse(res, {
        type: 'tool_result',
        id: 'fake-shell-1',
        summary: 'Done',
        output: ' M app.js',
      });
      sse(res, { type: 'thinking' });
      setTimeout(() => {
        const reply = 'Fake Memda render-test response after managed work.';
        sse(res, {
          type: 'done',
          reply,
          data: {
            reply,
            model: state.defaultModel,
            provider: state.defaultProvider,
            latencyMs: 42,
            tokens: { input: 8, output: 6 },
            cost: 0,
          },
        });
        res.end();
      }, 350);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/memda/setup/provider') {
      const body = await readJson(req);
      const provider = upsertProvider(body);
      json(res, 200, {
        ok: true,
        provider,
        default_provider: state.defaultProvider,
        default_model: body.model || state.defaultModel,
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/memda/setup/config') {
      const body = await readJson(req);
      if (body.providerConfig) upsertProvider({ ...body.providerConfig, type: body.provider });
      if (body.provider) state.defaultProvider = body.provider;
      if (body.model) state.defaultModel = body.model;
      json(res, 200, { ok: true, default_provider: state.defaultProvider, default_model: state.defaultModel });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/providers') {
      json(res, 200, { providers: state.providers, catalog_status: 'ok', catalog_warnings: [] });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/registry') {
      const paged = pagedRegistryResponse(req.url, modelRows());
      json(res, paged.status, paged.body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/pricing') {
      const paged = pagedPricingResponse(req.url, modelRows(), { fallbacks: [] });
      json(res, paged.status, paged.body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/facts' && !url.searchParams.get('model_id')) {
      const paged = pagedFactsResponse(req.url, []);
      json(res, paged.status, paged.body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/gateways') {
      json(res, 200, { gateways: [] });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/health') {
      json(res, 200, { providers: {} });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/tier-defaults') {
      json(res, 200, {});
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/defaults') {
      json(res, 200, { defaults: [] });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/shadow-config') {
      json(res, 200, { shadow: { enabled: false, models: [] }, counts: {} });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/routing-policy') {
      json(res, 200, routingPolicy());
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/overview') {
      json(res, 200, overview());
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/models/test-connection') {
      const body = await readJson(req);
      json(res, 200, { ok: true, models: [{ id: `${body.type || 'provider'}-render-fixture` }] });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/coding-availability') {
      json(res, 200, { ok: true, available: true, models: modelRows() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/models/coding-catalog') {
      // Real Memda `/api/models/coding-catalog` items are IDENTITY-grouped: the top-level `model_id`
      // is the identity id, there is NO top-level `provider_id`, and the wire model id plus the route
      // it runs on live in `routes[]` (see packages/shared/test-fixtures/coding-catalog-routed-item.json — the
      // route key set below mirrors `routes[0]` of that fixture, which is read only). The old flat
      // shape here (a `...model` spread carrying the registry row's `provider_id`, no `routes`) was
      // what hid the routed-Lead switch bug from the render tests: nothing exercised the route array
      // the picker's routed rows are built from.
      const models = modelRows().map((row) => {
        const { provider_id, ...model } = row;
        const owner = state.providers.find((provider) => provider.id === provider_id);
        const ownerName = owner?.name || 'Anthropic';
        return {
          ...model,
          catalog_id: `${provider_id}|${row.model_id}`,
          provider_type: owner?.type || 'anthropic',
          provider_name: ownerName,
          route_mode: 'policy',
          route_policy: 'auto',
          route_provider_id: provider_id,
          route_connection_kind: 'direct',
          availability_state: 'configured',
          selectable: true,
          coding_capable: true,
          routes: [{
            model_id: row.model_id,
            display_name: row.display_name,
            provider_id,
            provider_name: ownerName,
            connection_kind: 'direct',
            source: 'registry',
            has_key: true,
            reasoning_levels: [],
          }],
        };
      });
      const paged = pagedCodingCatalogResponse(req.url, {
        source: 'catalog',
        generated_at: new Date().toISOString(),
        models,
        providers: state.providers,
        counts: { models: models.length, providers: state.providers.length, configured_routes: models.length, live: 0 },
      });
      json(res, paged.status, paged.body);
      return;
    }
    if (req.method === 'POST' && /^\/api\/memda\/conversations\/[^/]+\/purge\/legacy-inventory$/.test(url.pathname)) {
      // Real route: packages/agent/http/chat-api.js (purge/legacy-inventory) -> conversation/prompt-purge.js
      // legacyPromptPurgeInventory(). A fresh brain has no legacy deleted/erased items: the empty inventory.
      const body = await readJson(req);
      if (body.materializer !== 'ctm') {
        json(res, 400, { error: 'Legacy purge migration is coordinated by CTM', code: 'not_materializable' });
        return;
      }
      const summary = { families: 0, legacyItems: 0, turns: 0, attempts: 0, erasePlaceholders: 0, deletionEvents: 0, ambiguousItems: 0 };
      const digest = crypto.createHash('sha256').update(JSON.stringify({ families: [], summary })).digest('base64url');
      json(res, 200, { data: { families: [], ambiguous: [], summary, digest } });
      return;
    }
    json(res, 404, { error: 'not_found', path: url.pathname });
  } catch (err) {
    json(res, 500, { error: err && err.message ? err.message : 'fake_memda_error' });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[fake-memda] listening on ${port}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));

// Parent-death watch: this helper is spawned `detached: true` by the render harness
// (`_startFakeMemdaServer` in helpers/dev-server.js) so it survives its spawner's death
// as an orphan. The spawner's own `_emergencyCleanup` early-returns in Playwright WORKER
// processes, so nobody else is watching this process.
// Reparenting is "ppid changed since startup", not "ppid is 1": a macOS orphan goes to launchd
// (pid 1), but a Linux orphan goes to the nearest subreaper (`systemd --user`), so `=== 1` alone
// never fired there (same rule as
// packages/agent/lib/parent-death.js). A helper started under pid 1 keeps it, so it is never "changed".
// Poll ppid and self-terminate on reparenting. The pair's CTM half has no such watch, so
// the next worker's `freshServerForFile` probes both children and respawns only the fake
// (on this same recorded port, which the live CTM's frozen MEMDA_PORT depends on).
// Opt-out (CTM_FAKE_MEMDA_NO_PARENT_WATCH=1) exists only so tests can create a
// genuine, lingering orphan to exercise the separate dev-server.js sweep.
if (process.env.CTM_FAKE_MEMDA_NO_PARENT_WATCH !== '1') {
  const PARENT_WATCH_POLL_MS = 2000;
  const initialPpid = process.ppid;
  const parentWatch = setInterval(() => {
    let ppid;
    try {
      ppid = process.ppid;
    } catch {
      return;
    }
    if (ppid === 1 || ppid !== initialPpid) {
      try {
        server.close();
      } catch {
        /* expected: server may already be closing/closed; exit() below runs regardless */
      } finally {
        process.exit(0);
      }
    }
  }, PARENT_WATCH_POLL_MS);
  parentWatch.unref();
}
