'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js) — the provider-detection route family
// (/api/memda/provider/status, /provider/register-detected,
// /provider/ollama-setup). Contiguous in the original file. Deps threaded
// as parameters, same pattern as http/knowledge-api.js — no circular require
// back onto api-memda.js. `chooseDetectedProviderInstanceFromQueryService`
// and `SETUP_PROVIDER_NAMES` stay in api-memda.js and are threaded as deps,
// matching gws-api.js's `setupReturnUrl` precedent (kept even though
// single-use by these routes); the query-service helper's own
// `sanitizeSetupProviderType` call resolves via its closure in api-memda.js,
// no separate thread needed. All relative `require('./llm/...')` calls are
// rewritten to `../llm/...` — this file lives one directory deeper than
// api-memda.js.
const { jsonResponse, readBody } = require('./api-utils');
const { createSseSender } = require('../lib/sse-sender');

// The ollama-setup request body only carries a confirmation string — cap it
// well below the generic body limit so a large upload can never be buffered to answer it.
const OLLAMA_SETUP_BODY_MAX_BYTES = 64 * 1024;

function handleProviderApi(req, res, url, deps) {
  const {
    brain,
    chooseDetectedProviderInstanceFromQueryService,
    readBrain,
    SETUP_PROVIDER_NAMES,
    writeBrain,
  } = deps;
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // GET /api/memda/provider/status — provider availability & detection
  if (p === '/api/memda/provider/status' && m === 'GET') {
    (async () => {
      try {
        const { default: providerAvailability } = require('../llm/provider-availability');
        const { detectAll } = require('../llm/provider-detector');
        // Lazy-load persisted providers into in-memory tracker on first check
        if (providerAvailability.getConfiguredProviders().length === 0) {
          const dbProviders = (await readBrain('listModelProviders')).filter(p => p.enabled);
          for (const dbp of dbProviders) {
            const full = await readBrain('getModelProviderWithKey', [dbp.id]);
            providerAvailability.registerProvider({
              providerId: dbp.id, providerType: dbp.type,
              baseUrl: dbp.base_url || null,
              apiKey: full?.api_key_encrypted || null,
            });
          }
        }
        const status = providerAvailability.getStatus();
        const force = params.get('force') === '1' || params.get('force') === 'true';
        const detection = await detectAll({ force });
        const setupAction = (status.configured && status.anyAvailable) ? 'ready' : detection.setupAction;
        // False while every configured route is skipped by health policy, so the
        // client shows its "none are available" banner + Open Setup even when anyAvailable is true.
        const routesEligible = require('../llm/default-fallback').routeEligibilityState().state !== 'none_eligible';
        jsonResponse(res, { ...status, ...detection, setupAction, routesEligible });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 500);
      }
    })();
    return true;
  }

  // POST /api/memda/provider/register-detected — register all detected providers
  if (p === '/api/memda/provider/register-detected' && m === 'POST') {
    readBody(req).then(async body => {
      try {
        const types = body.types;
        const { detectAll } = require('../llm/provider-detector');
        const { default: providerAvailability } = require('../llm/provider-availability');
        const detection = await detectAll({ force: true });
        const detected = detection.detected || [];
        const registered = [];
        const ENV_KEY_MAP = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', google: 'GOOGLE_API_KEY', google_gemini: 'GEMINI_API_KEY', moonshot: 'MOONSHOT_API_KEY', zai: 'ZAI_API_KEY' };
        for (const d of detected) {
          if (types && !types.includes(d.type)) continue;
          const existingProvider = await chooseDetectedProviderInstanceFromQueryService(d.type);
          const providerId = existingProvider?.id || `${d.type}-auto`;
          const existingFull = existingProvider
            ? (existingProvider._full || existingProvider)
            : null;
          const envKey = ENV_KEY_MAP[d.type];
          let apiKey = envKey ? process.env[envKey] : null;
          // Don't store ya29 OAuth access tokens — they're short-lived and break on restart
          if (apiKey && apiKey.startsWith('ya29.') && d.type === 'google') apiKey = null;
          const baseUrl = d.type === 'ollama'
            ? (process.env.OLLAMA_BASE_URL || existingFull?.base_url || 'http://localhost:11434')
            : (existingFull?.base_url || null);
          const apiKeyToStore = apiKey || existingFull?.api_key_encrypted || null;
          const providerName = existingFull?.name || SETUP_PROVIDER_NAMES[d.type] || `${d.type} (auto-detected)`;
          await writeBrain('saveSetupProvider', [{
              id: providerId,
              name: providerName,
              type: d.type,
              baseUrl,
              apiKeyEncrypted: apiKeyToStore,
              customHeaders: existingFull?.custom_headers || null,
              enabled: true,
              preserveExistingKey: true,
              registerModel: false,
            }]);
          providerAvailability.registerProvider({ providerId, providerType: d.type, apiKey: apiKeyToStore, baseUrl });
          registered.push({ providerId, type: d.type, source: d.source, reused: !!existingProvider });
        }
        jsonResponse(res, { registered });
      } catch (err) {
        jsonResponse(res, { error: err.message }, 500);
      }
    });
    return true;
  }

  // POST /api/memda/provider/ollama-setup — SSE-streamed Ollama setup
  if (p === '/api/memda/provider/ollama-setup' && m === 'POST') {
    (async () => {
      // Read the (bounded) JSON body BEFORE the SSE stream opens, so the
      // caller's `confirmCommand` reaches installOllama — the `curl | sh` install step runs
      // only when the request echoes back the exact command (see llm/ollama-setup.js).
      const parsed = await readBody(req, { maxBytes: OLLAMA_SETUP_BODY_MAX_BYTES }).catch(() => ({}));
      const body = (parsed && typeof parsed === 'object') ? parsed : {};
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
      const sendSetupEvent = createSseSender(res, { chunking: false });
      const emit = (data) => { sendSetupEvent(data, { event: 'step' }); };
      try {
        const { detectOllamaStatus, recommendOllamaModel } = require('../llm/provider-detector');
        const { installOllama, startOllamaServer, pullModel, ensureOllamaEmbeddingModel, registerOllamaProvider } = require('../llm/ollama-setup');
        const { default: providerAvailability } = require('../llm/provider-availability');
        const status = await detectOllamaStatus();
        if (!status.installed) {
          const confirmCommand = typeof body.confirmCommand === 'string' ? body.confirmCommand : '';
          await installOllama(emit, { confirmCommand });
        }
        if (!status.running) { await startOllamaServer(emit); const ns = await detectOllamaStatus(); status.running = ns.running; status.models = ns.models; }
        const rec = await recommendOllamaModel();
        if (!rec) { emit({ step: 'error', status: 'failed', message: 'Not enough disk space.' }); await sendSetupEvent.end(); return; }
        if (!status.models.includes(rec.model)) await pullModel(rec.model, { emitProgress: emit });
        const embeddingsModule = require('../embeddings');
        await ensureOllamaEmbeddingModel({ installedModels: status.models, embedModel: embeddingsModule.EMBEDDING_LOCAL_MODELS[0], emit });
        const result = registerOllamaProvider(brain, [rec.model]);
        // Follow-through: a best-effort provider-api fact write for the
        // (possibly just-pulled) model's context_length — never a route override.
        try {
          const { recordOllamaPulledModelContextFact } = require('../llm/ollama');
          await recordOllamaPulledModelContextFact(process.env.OLLAMA_BASE_URL || 'http://localhost:11434', rec.model);
        } catch { /* expected: best-effort provider-api fact write during ollama-setup — setup already succeeded */ }
        providerAvailability.registerProvider({ providerId: result.providerId, providerType: 'ollama', baseUrl: process.env.OLLAMA_BASE_URL || 'http://localhost:11434' });
        providerAvailability.recordSuccess(result.providerId);
        try { await embeddingsModule.autoSelectProvider('ollama_setup'); } catch (err) { console.warn('[provider-api] embedding re-select after Ollama setup failed:', err.message); }
        emit({ step: 'configure', status: 'done', message: `Ready! Memda is now powered by ${rec.label || rec.model}.`, providerId: result.providerId });
      } catch (err) {
        // A refused install carries `code`/`command` — the UI shows the command and asks
        // before re-POSTing with it confirmed.
        emit({ step: 'error', status: 'failed', message: err.message, code: err.code || '', command: err.command || '' });
      }
      await sendSetupEvent.end();
    })();
    return true;
  }

  return false;
}

module.exports = { handleProviderApi };
