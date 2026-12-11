'use strict';

// Verbatim-moved out of
// handleMemdaApi (api-memda.js) — the /api/memda/plugins* route family
// (/plugins/plan, /plugins/diagnostics). Contiguous in the original file.
// No dependencies threaded — both routes only touch `require`d modules,
// query params, and jsonResponse.
const { jsonResponse } = require('./api-utils');

function handlePluginsApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  const params = url.searchParams;

  // GET /api/memda/plugins/plan.
  // Given a trigger, returns the activation plan (which plugins fire +
  // why). Used by the "why did X run" UI to inspect cron/chat/manual/
  // provider/channel/capability triggers.
  //
  // Query params: kind (required), skillId, command, provider, channel,
  // capability, memoryType (each per the trigger shape).
  if (p === '/api/memda/plugins/plan' && m === 'GET') {
    try {
      const kind = params.get('kind');
      if (!kind) return jsonResponse(res, { error: 'kind param is required' }, 400), true;
      const trigger = { kind };
      for (const k of ['skillId', 'command', 'provider', 'channel', 'capability', 'memoryType']) {
        const v = params.get(k);
        if (v) trigger[k] = v;
      }

      const { planActivations } = require('../plugins/activation-planner');
      const candidates = [];
      try {
        const { loadAllSkills } = require('../skills/skill-loader');
        candidates.push(...loadAllSkills().map((s) => ({
          id: s.name,
          name: s.name,
          manifest: s.pluginManifest || { id: s.name, kind: 'skill', pluginApi: '0.1.0' },
          trigger: s.trigger,
          source: s.source,
        })));
      } catch { /* expected: skill-loader loadAllSkills — fails when the skills dir is unreadable; skills are absent from the activation plan and the response lists only the registries that loaded */ }
      try {
        const reg = require('../channels/registry');
        reg.ensureBootstrapped();
        candidates.push(...reg.list());
      } catch { /* expected: channels/registry ensureBootstrapped — fails when a channel adapter's optional deps are missing; channels are absent from the activation plan */ }
      try {
        const reg = require('../llm/registry');
        reg.ensureBootstrapped();
        candidates.push(...reg.list());
      } catch { /* expected: llm/registry ensureBootstrapped — fails when a provider SDK is not installed; llm providers are absent from the activation plan */ }
      try {
        const reg = require('../adapters/registry');
        reg.ensureBootstrapped();
        candidates.push(...reg.list());
      } catch { /* expected: adapters/registry ensureBootstrapped — fails when an adapter's optional deps are missing; adapters are absent from the activation plan */ }

      const plan = planActivations(trigger, candidates);
      jsonResponse(res, plan);
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/plugins/diagnostics.
  // Returns recent plugin-load diagnostics so operators can answer
  // "why didn't my channel load?" or "what's broken about the new skill?"
  // without ssh+grep of stderr.
  if (p === '/api/memda/plugins/diagnostics' && m === 'GET') {
    try {
      const limit = Math.max(1, Math.min(parseInt(params.get('limit') || '200', 10) || 200, 1000));
      const componentFilter = params.get('component');
      const levelFilter = params.get('level');
      const { listDiagnostics, getStats } = require('../plugins/diagnostics');
      const filter = {};
      if (componentFilter) filter.component = componentFilter;
      if (levelFilter) filter.level = levelFilter;
      filter.limit = limit;
      jsonResponse(res, { data: listDiagnostics(filter), stats: getStats() });
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  // GET /api/memda/plugins/inventory.
  // The plugin Inventory THIS Memda process loaded: `{ host, bootedAt, plugins: [...] }` in which a
  // record is identity only — `id` + `name`/`version`/`commit`/`dirty`/`status`/`source` — and never
  // a filesystem path. CTM's `GET /api/plugins/inventory` serves the same shape for its own
  // process, so a peer box reading either sees one language. `pluginInventory` is the primitive
  // the plugin host exports; it reads in-memory state, so this leaf opens nothing.
  if (p === '/api/memda/plugins/inventory' && m === 'GET') {
    try {
      const { pluginInventory } = require('@memda/shared/plugin-host');
      jsonResponse(res, pluginInventory({ host: 'memda' }));
    } catch (e) {
      jsonResponse(res, { error: e.message }, 500);
    }
    return true;
  }

  return false;
}

module.exports = { handlePluginsApi };
