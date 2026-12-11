'use strict';

(function exposeRootProfileActions(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMRootProfileActions = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  function stable(value) {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (!value || typeof value !== 'object') return JSON.stringify(value);
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }

  function create(deps) {
    let generation = 0;
    return Object.freeze({
      async open(profileId) {
        const operation = ++generation;
        const access = deps.getAccess();
        const lease = access && access.capture();
        if (!lease || !access || typeof access.verifyCurrent !== 'function' || typeof access.isCurrent !== 'function') return false;
        const profile = deps.loadProfiles().find(candidate => candidate.id === profileId);
        const endpoint = deps.primaryEndpoint(profile);
        if (!profile || !endpoint) return false;
        const snapshot = stable(profile);
        const isOperation = () => operation === generation;
        const resident = () => {
          if (!isOperation()) return false;
          const current = deps.loadProfiles().find(candidate => candidate.id === profileId);
          return Boolean(current && stable(current) === snapshot);
        };
        const current = () => {
          try { return isOperation() && access.capture() === lease && access.isCurrent(lease) && resident(); }
          catch { return false; }
        };
        const verify = async () => {
          if (!current()) return false;
          let verified = false;
          try { verified = await access.verifyCurrent(lease) === true; } catch { return false; }
          return verified && current();
        };
        try { access.registerDisposer?.(lease, () => { if (isOperation()) generation += 1; }); } catch { return false; }
        if (!current()) return false;
        deps.hideMenu();
        if (endpoint === deps.location.origin) return false;
        if (!await verify()) return false;
        deps.toast('Checking endpoint before switching...', { type: 'info', title: 'CTM Endpoint' });
        let winningProbe = null;
        const failures = [];
        for (const candidate of deps.normalizeEndpoints(profile, endpoint)) {
          if (!await verify()) return false;
          const probe = await deps.probeEndpoint(candidate.url);
          if (!await verify()) return false;
          if (probe.ok) { winningProbe = probe; break; }
          failures.push(`${candidate.url}: ${probe.error}`);
        }
        if (winningProbe && winningProbe.manifest) {
          const actualId = String(winningProbe.manifest.instanceId || '').trim();
          const expectedId = String(profile.expectedInstanceId || '').trim();
          if (actualId && expectedId && actualId !== expectedId) {
            if (!await verify()) return false;
            const allow = deps.confirm(`This endpoint now serves ${actualId}, but this profile expected ${expectedId}. Continue and update the saved profile?`);
            if (!current() || !await verify()) return false;
            if (!allow) return false;
          }
          if (!await verify()) return false;
          const updated = deps.profileWithProbeResult({ ...profile, expectedInstanceId: actualId || profile.expectedInstanceId || '' }, winningProbe);
          if (!current()) return false;
          deps.upsertProfile(updated);
          if (!isOperation() || access.capture() !== lease || !access.isCurrent(lease)) return false;
          deps.location.assign(winningProbe.endpoint + deps.location.pathname + deps.location.search + deps.location.hash);
          return true;
        }
        if (!await verify()) return false;
        const allowFallback = deps.confirm(`CTM could not verify this endpoint before switching.\n\n${failures.join('\n').slice(0, 700)}\n\nOpen it anyway?`);
        if (!current() || !await verify()) return false;
        if (!allowFallback) return false;
        deps.location.assign(endpoint + deps.location.pathname + deps.location.search + deps.location.hash);
        return true;
      },
    });
  }

  return Object.freeze({ create });
});
