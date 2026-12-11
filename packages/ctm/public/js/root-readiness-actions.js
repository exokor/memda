'use strict';

(function exposeRootReadinessActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRootReadinessActions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  function create(deps = {}) {
    const generations = { readiness: 0, migrationStatus: 0, purge: 0 };
    const owners = new WeakMap();
    const slotOwners = new Map();

    function ownerFor(lease, access) {
      let owner = owners.get(lease);
      if (owner) return owner;
      owner = { retired: false, contexts: new Set(), values: new Map() };
      try {
        if (access.registerDisposer(lease, () => retire(owner)) !== true) return null;
      } catch { return null; }
      owners.set(lease, owner);
      return owner;
    }

    function retire(owner) {
      if (!owner || owner.retired) return;
      owner.retired = true;
      for (const context of owner.contexts) {
        context.retired = true;
        for (const controller of context.controllers) {
          try { controller.abort(); } catch (error) { deps.onAbortError?.(error); }
        }
        context.controllers.clear();
      }
      let cleared = false;
      for (const [name, value] of owner.values) {
        try {
          if (slotOwners.get(name) !== owner) continue;
          if (typeof deps.get === 'function' && deps.get(name) !== value) {
            slotOwners.delete(name);
            continue;
          }
          if (deps.clear?.(name, value) === true) {
            slotOwners.delete(name);
            cleared = true;
          }
        }
        catch (error) { deps.onDisposeError?.(error); }
      }
      owner.values.clear();
      owner.contexts.clear();
      if (cleared) {
        try { deps.safeRender?.('instance-profile-menu', deps.renderMenu); }
        catch (error) { deps.onDisposeError?.(error); }
      }
    }

    function capture(kind, parent = null) {
      let access;
      let lease;
      let token;
      if (parent) {
        if (!parent.currentSync()) return null;
        ({ access, lease, token } = parent);
      } else {
        try { access = deps.getAccess?.(); } catch { return null; }
        if (!access || typeof access.capture !== 'function' || typeof access.isCurrent !== 'function'
          || typeof access.verifyCurrent !== 'function' || typeof access.registerDisposer !== 'function') return null;
        try { lease = access.capture(); } catch { return null; }
        try { token = deps.getToken?.(); } catch { return null; }
      }
      if (!lease || typeof token !== 'string') return null;
      let owner;
      try { owner = ownerFor(lease, access); } catch { return null; }
      if (!owner || owner.retired) return null;
      const controller = typeof deps.AbortController === 'function' ? new deps.AbortController() : null;
      const context = {
        access, lease, token, owner, controller, controllers: new Set(), retired: false,
        generation: ++generations[kind], kind,
        parentCurrent: parent ? parent.currentSync : null,
      };
      if (controller) context.controllers.add(controller);
      owner.contexts.add(context);
      context.currentSync = () => {
        if (context.retired || owner.retired || generations[kind] !== context.generation
          || (context.parentCurrent && !context.parentCurrent())) return false;
        try {
          return deps.getAccess?.() === access && access.capture() === lease
            && access.isCurrent(lease) && deps.getToken?.() === token;
        } catch { return false; }
      };
      context.verify = async () => {
        if (!context.currentSync()) return false;
        let verified = false;
        try { verified = await access.verifyCurrent(lease) === true; } catch { return false; }
        return verified && context.currentSync();
      };
      return context;
    }

    function signalFor(context) {
      return context.controller ? { signal: context.controller.signal } : {};
    }

    function finish(context) {
      context.owner.contexts.delete(context);
      context.controllers.clear();
    }

    async function checked(context, url, options) {
      if (!await context.verify()) return null;
      const label = options.label || url;
      const fetchOptions = { ...options, ...signalFor(context) };
      delete fetchOptions.label;
      let response;
      try { response = await deps.fetch(url, fetchOptions); }
      catch (error) {
        if (!await context.verify()) return null;
        deps.report('fetch:' + label, error);
        return { ok: false, status: 0, data: null, error: String(error?.message || error) };
      }
      if (!await context.verify()) return null;
      const status = Number(response?.status) || 0;
      const ok = response?.ok === true;
      const error = ok ? null : 'HTTP ' + status;
      if (!ok) deps.report('fetch:' + label, new Error(error));
      let data = null;
      if (status !== 204 && typeof response?.json === 'function') {
        try { data = await response.json(); }
        catch (jsonError) {
          if (!await context.verify()) return null;
          if (ok) {
            deps.report('fetch:' + label + ':json', jsonError);
            return { ok: false, status, data: null, error: String(jsonError?.message || jsonError) };
          }
        }
        if (!await context.verify()) return null;
      }
      return { ok, status, data, error };
    }

    function publish(context, name, value) {
      if (!context.currentSync()) return false;
      deps.publish(name, value);
      context.owner.values.set(name, value);
      slotOwners.set(name, context.owner);
      return context.currentSync();
    }

    function render(context) {
      if (!context.currentSync()) return false;
      deps.renderMenu();
      return context.currentSync();
    }

    function safeRender(context) {
      if (!context.currentSync()) return false;
      deps.safeRender('instance-profile-menu', deps.renderMenu);
      return context.currentSync();
    }

    function currentTokenUrl(path, context) {
      return path + '?token=' + encodeURIComponent(context.token || '');
    }

    async function loadMigrationStatus(parent = null) {
      const context = capture('migrationStatus', parent);
      if (!context) return false;
      try {
        const result = await checked(context,
          currentTokenUrl('/api/memda/prompt-purge/legacy-migration', context),
          { label: 'legacy-prompt-purge-migration', cache: 'no-store' });
        if (!result || !result.ok || !await context.verify()) return false;
        if (!publish(context, 'legacyMigration', result.data)) return false;
        return render(context);
      } finally { finish(context); }
    }

    async function loadHostedReadinessStatus() {
      const context = capture('readiness');
      if (!context) return false;
      try {
        const readiness = await checked(context,
          currentTokenUrl('/api/instance/hosted-readiness', context),
          { label: 'instance-hosted-readiness', cache: 'no-store' });
        if (!readiness || !context.currentSync()) return false;
        if (readiness.ok) {
          if (!publish(context, 'hostedReadiness', readiness.data) || !safeRender(context)) return false;
        }
        try { await loadMigrationStatus(context); }
        catch (error) {
          if (!await context.verify()) return false;
          deps.reportTail('instance-legacy-prompt-purge')(error);
        }
        if (!await context.verify()) return false;
        const workspace = await checked(context,
          currentTokenUrl('/api/instance/workspace-bindings', context),
          { label: 'instance-workspace-bindings', cache: 'no-store' });
        if (!workspace || !context.currentSync()) return false;
        if (workspace.ok && !publish(context, 'workspaceBindings', workspace.data)) return false;
        const localEdge = await checked(context,
          currentTokenUrl('/api/instance/local-edge/status', context),
          { label: 'instance-local-edge-status', cache: 'no-store' });
        if (!localEdge || !context.currentSync()) return false;
        if (localEdge.ok && !publish(context, 'localEdgeStatus', localEdge.data)) return false;
        const security = await checked(context,
          currentTokenUrl('/api/instance/security-status', context),
          { label: 'instance-security-status', cache: 'no-store' });
        if (!security || !context.currentSync()) return false;
        if (security.ok && !publish(context, 'securityStatus', security.data)) return false;
        return safeRender(context);
      } finally { finish(context); }
    }

    async function migrateLegacyPromptHistory() {
      const context = capture('purge');
      if (!context) return false;
      try {
        if (!await context.verify()) return false;
        const preflightResponse = await deps.fetch(currentTokenUrl(
          '/api/memda/prompt-purge/legacy-migration-intents', context), {
          method: 'POST',
          headers: { Accept: 'application/json' },
          ...signalFor(context),
        });
        if (!await context.verify()) return false;
        const preflight = await preflightResponse.json().catch(() => ({}));
        if (!await context.verify()) return false;
        if (!preflightResponse.ok) {
          const reasons = Array.isArray(preflight.remediation) ? preflight.remediation.join(', ') : '';
          throw new Error((preflight.code || 'Legacy migration is unavailable') + (reasons ? ': ' + reasons : ''));
        }
        if (preflight.absent) {
          deps.toast('No old deleted prompts need migration.', { type: 'info' });
          if (!context.currentSync()) return false;
          await loadMigrationStatus(context);
          return context.verify();
        }
        const impact = preflight.impact || {};
        if (!await context.verify()) return false;
        const accepted = deps.confirm(
          'Permanently migrate old deleted prompts?\n\n'
          + 'This irreversibly purges ' + Number(impact.families || 0) + ' prompt family(s), '
          + Number(impact.turns || 0) + ' turn(s), ' + Number(impact.attempts || 0) + ' response attempt(s), and '
          + Number(impact.deletionEvents || 0) + ' historical deletion event(s) everywhere CTM and Memda manage.\n\n'
          + 'This cannot be undone.'
        );
        if (!context.currentSync() || !await context.verify()) return false;
        if (!accepted) return false;
        if (!await context.verify()) return false;
        const executeResponse = await deps.fetch(currentTokenUrl(
          '/api/memda/prompt-purge/legacy-migration', context), {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'X-CTM-Legacy-Purge-Intent': preflight.intent,
          },
          ...signalFor(context),
        });
        if (!await context.verify()) return false;
        const result = await executeResponse.json().catch(() => ({}));
        if (!await context.verify()) return false;
        if (!executeResponse.ok || result.complete !== true) {
          throw new Error(result.code || 'Legacy prompt migration is still in progress');
        }
        deps.toast('Old deleted prompts were permanently migrated.', { type: 'success' });
        if (!context.currentSync()) return false;
        await loadMigrationStatus(context);
        return context.verify();
      } catch (error) {
        if (!await context.verify()) return false;
        deps.toast(error.message || 'Legacy prompt migration failed', {
          type: 'error', duration: 7000, key: 'legacy-prompt-purge-error',
        });
        return false;
      } finally { finish(context); }
    }

    return Object.freeze({
      loadLegacyPromptPurgeMigrationStatus: () => loadMigrationStatus(),
      migrateLegacyPromptHistory,
      loadHostedReadinessStatus,
    });
  }

  return Object.freeze({ create });
});
