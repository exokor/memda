'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js): the /api/memda/workspace*, /api/memda/boot*,
// and /api/memda/status routes. All referenced modules (errorSink,
// apiSnapshotStore, Scheduler, eventLoopMonitor,
// runtimeHealth, brainOwnerWorkerClient, brainReadPoolClient,
// getServiceReadiness, turnContext, compactionService,
// turnEngine, fsp) are re-required here directly — they were already
// top-level `require`d singletons in api-memda.js, not closure state, so no
// deps object is needed (same pattern as handlePluginsApi).
const { jsonResponse } = require('./api-utils');
const apiSnapshotStore = require('../lib/api-snapshot-store');
const brainOwnerWorkerClient = require('../lib/brain-owner-worker-client');
const brainReadPoolClient = require('../lib/brain-read-pool-client');
const eventLoopMonitor = require('../lib/event-loop-monitor');
const errorSink = require('../lib/error-sink');
const { getServiceReadiness } = require('../lib/service-readiness');
const runtimeHealth = require('../lib/runtime-health');
const { Scheduler } = require('../lib/scheduler');
const turnContext = require('../conversation/turn-context');
const compactionService = require('../coding/compaction-service');
const turnEngine = require('../runtime/turn-engine');
const fsp = require('node:fs/promises');

function handleRuntimeApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  // GET /api/memda/boot-profile — per-phase startup timing (instrumentation)
  if (p === '/api/memda/boot-profile' && m === 'GET') {
    let profile = null;
    try { profile = require('../lib/boot-profile').getProfile(); } catch { /* expected: require('./lib/boot-profile').getProfile — absent when the profiler was not started for this process; the response carries profile:null */ }
    return jsonResponse(res, { profile }), true;
  }

  // GET /api/memda/status
  if (p === '/api/memda/status' && m === 'GET') {
    const probeErrors = {};
    const probe = (name, fallback, read) => {
      let probeError = null;
      const value = errorSink.probe(name, fallback, () => {
        try {
          return read();
        } catch (error) {
          probeError = error;
          throw error;
        }
      });
      if (probeError) {
        const error = probeError;
        probeErrors[name] = {
          code: String(error?.code || 'MEMDA_STATUS_PROBE_FAILED').slice(0, 80),
          message: String(error?.message || error).slice(0, 160),
        };
      }
      return value;
    };
    const snapshotState = probe('api_snapshot', null, () => apiSnapshotStore.getApiSnapshot());
    const snapshot = snapshotState?.value;
    if (!snapshot?.brain) {
      return jsonResponse(res, {
        error: 'Brain status snapshot unavailable',
        code: 'MEMDA_QUERY_SERVICE_UNAVAILABLE',
        retry_after_ms: 500,
        probe_errors: probeErrors,
      }, 503);
    }
    const result = snapshot.brain;
    const checkpoints = result.checkpoints || {};
    const adapterStatuses = snapshot.adapters || [];
    const mempalaceMetrics = result.mempalace || {};
    const activityUnread = result.activity_unread || 0;

    // Scheduler state
    const schedulerJobs = probe('scheduler', [], () => {
      const sched = Scheduler.getInstance();
      if (!sched) return [];
      const state = sched.getState();
      return Object.entries(state).map(([name, s]) => ({
        name, status: s.status, lastRunAt: s.lastRunAt, runCount: s.runCount, errorCount: s.errorCount,
      }));
    });

    // Trusted directories
    const trustedDirs = snapshot.trusted_directories || [];

    const memdaProvider = result.configured_provider || 'anthropic';
    const memdaModel = result.configured_model || '';
    let hasApiKey = !!result.provider?.has_encrypted_key;
    if (!hasApiKey && memdaProvider === 'openai' && process.env.OPENAI_API_KEY) hasApiKey = true;
    if (!hasApiKey && memdaProvider === 'google' && (process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY)) hasApiKey = true;
    if (!hasApiKey && memdaProvider === 'anthropic') {
      const authMethod = result.provider?.auth_methods?.anthropic || process.env.MEMDA_AUTH_METHOD || '';
      if (authMethod === 'oauth_proxy' || authMethod === 'claude_cli'
        || require('@memda/shared/plugin-host').getKeylessPluginAuthMethods('anthropic').includes(authMethod)) hasApiKey = true;
      if (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_BASE_URL) hasApiKey = true;
    }
    if (!hasApiKey && memdaProvider === 'openai') {
      const authMethod = result.provider?.auth_methods?.openai || process.env.MEMDA_AUTH_METHOD || '';
      if (authMethod === 'codex_cli') hasApiKey = true;
    }
    if (!hasApiKey && memdaProvider === 'deepseek' && process.env.DEEPSEEK_API_KEY) hasApiKey = true;
    if (!hasApiKey && memdaProvider === 'moonshot' && process.env.MOONSHOT_API_KEY) hasApiKey = true;
    if (!hasApiKey && (memdaProvider === 'ollama' || memdaProvider === 'mlx')) hasApiKey = true;

    const runtimeProviderModel = result.runtime_provider_model || {
      provider: memdaProvider,
      model: memdaModel,
    };
    if (!result.runtime_provider_model) {
      probeErrors.runtime_provider_model = {
        code: 'MEMDA_STATUS_PROJECTION_UNAVAILABLE',
        message: 'Runtime provider/model projection is unavailable in the cached snapshot',
      };
    }
    const runtimeProvider = runtimeProviderModel.provider;
    const runtimeModel = runtimeProviderModel.model;

    const serviceStatus = result.service_status || { alerts: [], summary: null };
    if (!result.service_status) {
      probeErrors.service_health = {
        code: 'MEMDA_STATUS_PROJECTION_UNAVAILABLE',
        message: 'Service-health projection is unavailable in the cached snapshot',
      };
    }
    const serviceAlerts = serviceStatus.alerts;
    const serviceAlertSummary = serviceStatus.summary;
    const eventLoop = probe('event_loop', { enabled: false }, () => eventLoopMonitor.stats());
    const runtime = probe('runtime', null, () => runtimeHealth.snapshot({ recentLimit: 10, topLimit: 20 }));
    const brainWriterFallback = { ready: false, unavailable: true };
    const brainWriter = probe('brain_writer', brainWriterFallback, () => (
      brainOwnerWorkerClient.getSharedBrainOwnerClient()?.getStatus?.() || brainWriterFallback
    ));
    const brainQueryFallback = { ready: false, unavailable: true };
    const brainQuery = probe('brain_query', brainQueryFallback, () => (
      brainReadPoolClient.getSharedBrainReadPoolClient()?.getStatus?.() || brainQueryFallback
    ));
    const readiness = probe('readiness', null, () => (
      getServiceReadiness({
        eventLoop,
        runtime,
        brainWriter,
        // The brain read pool's per-lane start state (full form — same
        // fields as compact) and the published snapshot's degraded flag.
        brainQuery,
        apiSnapshot: snapshotState,
        serviceHealth: serviceAlertSummary,
      })
    ));
    const contextValidation = probe('context_validation', null, () => ({
        ...turnContext.getContextValidationStats(),
        ...compactionService.getCompactionStats(),
        ...turnEngine.getTurnEngineStats(),
    }));
    // Identities
    // only, no secrets — lets CTM's background-llm last-ditch hop check
    // whether an Ollama route is actually listed before it fires.
    const fallbackRoutes = Array.isArray(result.fallback_routes) ? result.fallback_routes : [];
    if (!Array.isArray(result.fallback_routes)) {
      probeErrors.fallback_routes = {
        code: 'MEMDA_STATUS_PROJECTION_UNAVAILABLE',
        message: 'Fallback-route projection is unavailable in the cached snapshot',
      };
    }

    return jsonResponse(res, {
      data: {
        ...result,
        version: '0.1.0',
        uptime: process.uptime(),
        loop_health: checkpoints,
        adapters: adapterStatuses,
        mempalace: mempalaceMetrics,
        activity_unread: activityUnread,
        scheduler: schedulerJobs,
        trusted_directories: trustedDirs,
        memda_provider: memdaProvider,
        memda_model: memdaModel,
        memda_runtime_provider: runtimeProvider,
        memda_runtime_model: runtimeModel,
        has_api_key: hasApiKey,
        service_alerts: serviceAlerts,
        service_alert_summary: serviceAlertSummary,
        event_loop: eventLoop,
        runtime,
        brain_writer: brainWriter,
        brain_query: brainQuery,
        snapshot: {
          age_ms: snapshotState.age_ms,
          degraded: snapshotState.degraded,
          published_at: snapshot.published_at,
          last_refresh: snapshotState.last_refresh,
          refreshes: snapshotState.refreshes,
        },
        readiness,
        diagnostics: {
          context_validation: contextValidation,
        },
        fallback_routes: fallbackRoutes,
        probe_errors: probeErrors,
      }
    }), true;
  }

  // GET /api/memda/workspace/status.
  // Returns which workspace prompt files exist + which templates are
  // available to install. Used by the setup page to render the
  // "Initialize workspace" card.
  if (p === '/api/memda/workspace/status' && m === 'GET') {
    (async () => {
    try {
      const wpMod = require('../loops/workspace-prompts');
      const path = require('path');
      const present = {};
      for (const name of wpMod.WORKSPACE_PROMPT_NAMES) {
        const filePath = path.join(wpMod.WORKSPACE_DIR, `${name}.md`);
        let stat = null;
        try { stat = await fsp.stat(filePath); } catch { /* expected: fs.stat of a workspace prompt file — ENOENT until the user creates that prompt; the name is omitted from the response's present map */ }
        if (stat) {
          present[name] = {
            exists: true,
            size: stat ? stat.size : null,
            mtime: stat ? stat.mtime.toISOString() : null,
          };
        } else {
          present[name] = { exists: false };
        }
      }
      jsonResponse(res, {
        workspaceDir: wpMod.WORKSPACE_DIR,
        templatesDir: wpMod.TEMPLATES_DIR,
        files: present,
      });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    })();
    return true;
  }

  // POST /api/memda/workspace/init — Copies bundled templates
  // to ~/.memda/{NAME}.md ONLY if dest is absent. Never overwrites user
  // edits. Returns { initialized: [...], skipped: [...], errors: [...] }.
  if (p === '/api/memda/workspace/init' && m === 'POST') {
    try {
      const wpMod = require('../loops/workspace-prompts');
      const result = wpMod.initWorkspaceFromTemplates();
      jsonResponse(res, result);
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // POST /api/memda/boot/run.
  // Manually trigger the boot check (reads ~/.memda/BOOT.md, runs ONE
  // LLM turn). Useful for testing BOOT.md edits without restarting the
  // daemon. Same execution path as agent.js startup.
  if (p === '/api/memda/boot/run' && m === 'POST') {
    (async () => {
      try {
        const { runBootCheck } = require('../loops/boot');
        const result = await runBootCheck();
        jsonResponse(res, result);
      } catch (e) {
        jsonResponse(res, { error: e.message }, 500);
      }
    })();
    return true;
  }

  return false;
}

module.exports = { handleRuntimeApi };
