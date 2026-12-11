'use strict';

// CTMSetupPrivateServicesCache: the cache/flow store the setup page's private services lifetime module
// keeps for the connected-services and MCP-integration panes -- split out of
// public/js/setup-private-services-lifetime.js when that file reached its file-size ceiling (same
// UMD-sibling pattern as public/js/setup-private-services-github-card.js).
//
// createCacheStore(parts) is handed ONCE the owner/lease helpers, the per-owner node map
// (controlOwners) and the cache keys/limits its bodies read by name -- exactly the closure names
// create() binds -- so every moved body is verbatim. All per-owner state stays on the context/owner
// objects the callers pass in; this module only reads and writes through the parts it is given.

(function exposeSetupPrivateServicesCache(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSetupPrivateServicesCache = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  function createCacheStore(parts) {
    const {
      deps, controlOwners, disposeResource, reportMcpCacheError, resource, verify,
      CACHE_MAX_AGE_MS, CONNECTED_CACHE_KEY, FLOW_CACHE_KEY, MCP_INTEGRATIONS_CACHE_KEY, MCP_NODE_IDS,
    } = parts;

    async function storageFor(context) {
      if (!await verify(context)) return null;
      if (context.owner.storage) return await verify(context) ? context.owner.storage : null;
      let storage;
      try { storage = context.access.storageFor(context.lease); } catch { return null; }
      if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function'
        || !await verify(context)) return null;
      context.owner.storage = storage;
      return storage;
    }

    async function readConnectedCache(context) {
      const owner = context.owner;
      if (owner.cacheLoaded) return await verify(context) ? owner.cache : null;
      const storage = await storageFor(context);
      if (!storage) return null;
      let cached = null;
      try {
        const raw = storage.getItem(CONNECTED_CACHE_KEY);
        if (typeof raw === 'string' && raw) {
          const parsed = JSON.parse(raw);
          const savedAt = Number(parsed && parsed.savedAt);
          const age = Number(deps.now?.() ?? Date.now()) - savedAt;
          if (parsed && parsed.data && Number.isFinite(savedAt) && savedAt > 0
            && Number.isFinite(age) && age >= 0 && age <= CACHE_MAX_AGE_MS) {
            cached = { data: parsed.data, savedAt };
          }
        }
      } catch { cached = null; }
      if (!await verify(context)) return null;
      owner.cacheLoaded = true;
      owner.cache = cached;
      return cached;
    }

    async function writeConnectedCache(context, data, savedAt = Number(deps.now?.() ?? Date.now())) {
      if (!context.current()) return false;
      const storage = await storageFor(context);
      if (!storage || !context.current()) return false;
      const record = { savedAt, data };
      try { storage.setItem(CONNECTED_CACHE_KEY, JSON.stringify(record)); }
      catch (error) {
        if (!await verify(context)) return false;
        deps.onCacheError?.(error);
        return false;
      }
      if (!context.current()) return false;
      context.owner.cacheLoaded = true;
      context.owner.cache = { data, savedAt: 0 };
      return true;
    }

    async function readMcpCache(context) {
      const owner = context.owner;
      if (owner.mcpCacheLoaded) {
        if (!await verify(context)) return null;
        if (validMcpCache(owner.mcpCache)) return owner.mcpCache;
        if (owner.mcpCache) owner.mcpCache = null;
        return null;
      }
      const storage = await storageFor(context);
      if (!await verify(context)) return null;
      let cached = null;
      if (storage) {
        try {
          const raw = storage.getItem(MCP_INTEGRATIONS_CACHE_KEY);
          if (typeof raw === 'string' && raw) {
            const parsed = JSON.parse(raw);
            if (validMcpCache(parsed)) cached = { data: parsed.data, savedAt: Number(parsed.savedAt) };
          }
        } catch { reportMcpCacheError('mcp-cache-read', owner); }
      }
      if (!await verify(context)) return null;
      owner.mcpCacheLoaded = true;
      owner.mcpCache = cached;
      return cached;
    }

    function validMcpCache(cached) {
      const savedAt = Number(cached && cached.savedAt);
      const age = Number(deps.now?.() ?? Date.now()) - savedAt;
      return Boolean(cached && cached.data && Number.isFinite(savedAt) && savedAt > 0
        && Number.isFinite(age) && age >= 0 && age <= CACHE_MAX_AGE_MS);
    }

    async function writeMcpCache(context, data, savedAt = Number(deps.now?.() ?? Date.now())) {
      if (!await verify(context)) return false;
      const owner = context.owner;
      const storage = await storageFor(context);
      if (!await verify(context)) return false;
      if (storage) {
        const record = { savedAt, data };
        const serialized = JSON.stringify(record);
        try {
          if (!await verify(context)) return false;
          storage.setItem(MCP_INTEGRATIONS_CACHE_KEY, serialized);
        } catch { reportMcpCacheError('mcp-cache-write', owner); }
      }
      if (!await verify(context)) return false;
      owner.mcpCacheLoaded = true;
      owner.mcpCache = { data, savedAt };
      return true;
    }

    function captureMcpNodes() {
      if (!deps.document || typeof deps.document.getElementById !== 'function') return null;
      const nodes = {};
      for (const [name, id] of Object.entries(MCP_NODE_IDS)) nodes[name] = deps.document.getElementById(id) || null;
      return nodes;
    }

    function mcpNodesCurrent(context, nodes) {
      if (!context?.current() || !nodes || !deps.document) return false;
      return Object.entries(MCP_NODE_IDS).every(([name, id]) => {
        const node = nodes[name];
        return deps.document.getElementById(id) === node && (!node || controlOwners.get(node) === context);
      });
    }

    function claimMcpNodes(context, nodes) {
      if (!context?.current() || !nodes) return null;
      const previousOwners = new Map();
      const restore = () => {
        for (const [name, node] of Object.entries(nodes)) {
          if (!node) continue;
          if (controlOwners.get(node) !== context) continue;
          if (deps.document?.getElementById(MCP_NODE_IDS[name]) !== node) continue;
          const previous = previousOwners.get(node);
          if (previous && previous.current()) controlOwners.set(node, previous);
          else controlOwners.delete(node);
        }
      };
      for (const node of Object.values(nodes).filter(Boolean)) {
        previousOwners.set(node, controlOwners.get(node));
        controlOwners.set(node, context);
      }
      const item = resource(context, restore, 'mcp-controls');
      if (!item) { restore(); return null; }
      return {
        nodes,
        current: () => mcpNodesCurrent(context, nodes),
        release: () => disposeResource(context.owner, item),
      };
    }

    async function renderMcpIntegrations(context, claim, data, options = {}) {
      if (!await verify(context) || !claim.current()) return false;
      let rendered = false;
      try {
        rendered = await deps.renderMcpIntegrations?.(context, data, options, claim.nodes, claim.current) !== false;
      }
      catch (error) {
        if (!await verify(context)) return false;
        throw error;
      }
      return rendered && await verify(context) && claim.current();
    }

    async function writeMcpTestResult(context, claim, className, text) {
      const result = claim.nodes.testResult;
      if (!result || !await verify(context) || !claim.current()) return false;
      result.className = className;
      if (!await verify(context) || !claim.current()) return false;
      result.style.display = 'block';
      if (!await verify(context) || !claim.current()) return false;
      result.textContent = text;
      return await verify(context) && claim.current();
    }

    function readFlows(context) {
      const owner = context.owner;
      if (owner.flowsLoaded) return context.current() ? owner.flows : null;
      if (!context.current()) return null;
      let storage = owner.storage;
      try { if (!storage) storage = context.access.storageFor(context.lease); } catch { return null; }
      if (!storage || !context.current()) return null;
      owner.storage = storage;
      let flows = Object.create(null);
      try {
        const raw = storage.getItem(FLOW_CACHE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          Object.keys(parsed).forEach(flowId => {
            if (parsed[flowId] && parsed[flowId].flowId === flowId) flows[flowId] = parsed[flowId];
          });
        }
      } catch { flows = Object.create(null); }
      if (!context.current()) return null;
      owner.flows = flows;
      owner.flowsLoaded = true;
      return flows;
    }

    async function saveFlows(context) {
      if (!context.current()) return false;
      const storage = await storageFor(context);
      if (!storage || !context.current()) return false;
      try { storage.setItem(FLOW_CACHE_KEY, JSON.stringify(context.owner.flows)); }
      catch (error) {
        if (!await verify(context)) return false;
        deps.onCacheError?.(error);
        return false;
      }
      return context.current();
    }

    async function rememberFlow(context, flow) {
      if (!flow || !flow.flowId || !await verify(context)) return null;
      const flows = readFlows(context);
      if (!flows || !await verify(context)) return null;
      const existing = flows[flow.flowId] || {};
      const next = Object.assign({}, existing, flow, { updatedAt: flow.updatedAt || new Date().toISOString() });
      flows[flow.flowId] = next;
      if (!await saveFlows(context)) return null;
      return next;
    }

    function latestFlow(context, account) {
      if (!context || !context.current()) return null;
      const flows = readFlows(context);
      if (!flows || !context.current()) return null;
      let found = null;
      Object.keys(flows).forEach(flowId => {
        const flow = flows[flowId];
        if (!flow || !account) return;
        const flowEmail = flow.email || flow.principal || null;
        if (!flowEmail || !account.email || String(flowEmail).toLowerCase() !== String(account.email).toLowerCase()) return;
        if (flow.profileId && account.profileId && String(flow.profileId) !== String(account.profileId)) return;
        if (!found || String(flow.updatedAt || flow.createdAt || '') > String(found.updatedAt || found.createdAt || '')) found = flow;
      });
      return context.current() ? found : null;
    }

    async function pruneHealthyFlows(context, data) {
      if (!context.current()) return false;
      const flows = readFlows(context);
      if (!flows || !context.current()) return false;
      const accounts = data && Array.isArray(data.accounts) ? data.accounts : [];
      Object.keys(flows).forEach(flowId => {
        const flow = flows[flowId];
        const account = accounts.find(candidate => {
          const email = flow && (flow.email || flow.principal);
          return email && candidate && candidate.email
            && String(email).toLowerCase() === String(candidate.email).toLowerCase()
            && (!flow.profileId || !candidate.profileId || String(flow.profileId) === String(candidate.profileId));
        });
        if (account && account.tokenValid && !account.reauthRequired && !account.authIssue) delete flows[flowId];
      });
      return saveFlows(context);
    }

    return Object.freeze({
      storageFor, readConnectedCache, writeConnectedCache, readMcpCache, validMcpCache, writeMcpCache,
      captureMcpNodes, mcpNodesCurrent, claimMcpNodes, renderMcpIntegrations, writeMcpTestResult,
      readFlows, saveFlows, rememberFlow, latestFlow, pruneHealthyFlows,
    });
  }

  return Object.freeze({ createCacheStore });
});
