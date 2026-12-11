'use strict';

// The VOLATILE private-lease lifetime behind the Settings → Connected Services → GitHub card.
//
// Read-only sibling: public/js/setup-private-services-lifetime.js — the same
// getAccess/getToken/registerDisposer + per-generation AbortController pattern. This module does
// NOT touch the Google/macOS/Slack lifetime and never expands it.
//
// Rules this module enforces in source:
//   * current()  = facade identity unchanged AND capture() === lease AND isCurrent(lease)
//                  AND token unchanged AND local generation still live.
//   * verify()   = current() now, then `await access.verifyCurrent(lease)`, then current() again.
//                  Every fetch, body read, action and DOM publication is guarded by it.
//   * ONE owner per lease. registerDisposer must return true, else there is no owner and the
//     caller does ZERO IO (no fetch, no timer, no DOM).
//   * ONE AbortController per generation; retirement/replacement aborts every in-flight request.
//   * The machine SELECTION lives only in volatile memory on the owner (lease + machine). There is
//     no storage, cache, roster or default remembered across owners.
//   * A machine switch bumps generations and stops the local poll WITHOUT a secret POST, and a
//     stale response can never publish into the succeeding view.
//   * A container belongs to ONE view context: an older context never clears a newer one's DOM.
//
// No top-level window/network/storage/DOM access: nothing runs at module load.

(function exposeSetupGitHubLifetime(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSetupGitHubLifetime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const PREFIX = '/api/memda/github';
  const DEVICE_LOGIN_URL = 'https://github.com/login/device';
  const POLL_INTERVAL_MS = 2000;
  const POLL_HANG_GUARD_MS = 10 * 60 * 1000;
  const PRESENTATION_MAX_BYTES = 16 * 1024;
  const MAX_MACHINE_OPTIONS = 50;
  const CLI_INSTALL_URL = 'https://cli.github.com/';

  // The fixed, bounded guidance per backend error code. The raw
  // response body, stack or message is NEVER shown: only these strings and allowlisted codes.
  const ERROR_GUIDANCE = Object.freeze({
    invalid_argument: 'The request was rejected. Refresh the list and try again.',
    account_required: 'Choose a GitHub account first.',
    account_disabled: 'This GitHub account is disabled. Reconnect it, or choose another.',
    account_machine_mismatch: 'That account belongs to a different computer. Reload the list and choose it again.',
    environment_override: 'An environment override is blocking GitHub access on this computer. Reload the list.',
    github_config_conflict: 'GitHub configuration changed on this computer. Reloaded the latest list — try again.',
    revision_conflict: 'GitHub settings changed on this computer. Reloaded the latest list — try again.',
    account_mismatch: 'GitHub returned a different account than expected. Choose the account again.',
    login_expired: 'The GitHub sign-in expired. Start a new connection.',
    login_interrupted: 'The GitHub sign-in was interrupted. Start a new connection.',
    presentation_unavailable: 'Sign-in instructions are no longer available; cancel and reconnect on this computer.',
    reconnect_required: 'This GitHub account needs to be reconnected.',
    repo_forbidden: 'This GitHub account cannot access that repository.',
    scope_required: 'This GitHub account is missing a permission it needs.',
    account_unknown: 'That GitHub account is no longer known on this computer. Reload the list.',
    cli_missing: 'The GitHub CLI is not available on this computer. Install the official GitHub CLI, then try again.',
    cli_unqualified: 'The GitHub CLI on this computer could not be qualified (its version or build could not be confirmed). '
      + 'Use your configured CLI, or install the official GitHub CLI.',
    credential_unavailable: 'GitHub credentials are unavailable on this computer.',
    network_unavailable: 'This computer could not reach GitHub. Check the network and try again.',
    context_unavailable: 'This computer could not confirm its identity. Try again.',
    wrong_machine: 'The answer came from a different computer than the one selected. No account was changed.',
    access_denied: 'You no longer have access to this computer\u2019s GitHub settings.',
    timed_out: 'GitHub sign-in is taking too long. Cancel and start a new connection on this computer.',
    unexpected: 'Something went wrong. Refresh the list and try again.',
  });

  const ACCESS_CODES = Object.freeze(['access_denied', 'repo_forbidden', 'scope_required']);
  const RELOAD_CODES = Object.freeze(['revision_conflict', 'github_config_conflict', 'environment_override',
    'account_unknown', 'account_mismatch', 'account_machine_mismatch']);
  const TERMINAL_STATUSES = Object.freeze(['complete', 'error', 'expired', 'canceled', 'cancelled', 'failed']);

  // A project key is a git REMOTE / owner-repo string, never a local path. This is a bounded
  // CLIENT pre-check only (the server normalizes the value); it never tries to re-implement the
  // server's parser and never accepts an arbitrary filesystem root.
  const PROJECT_KEY_RE = new RegExp('^(?:'
    + 'https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\\.git)?'
    + '|git@github\\.com:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\\.git)?'
    + '|ssh://git@github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\\.git)?'
    + '|[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+'
    + ')$');

  function truncateUtf8(value, maxBytes) {
    const text = typeof value === 'string' ? value : '';
    if (typeof Buffer === 'function' && Buffer.byteLength) {
      if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
      let end = maxBytes;
      const bytes = Buffer.from(text, 'utf8');
      while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
      return bytes.subarray(0, end).toString('utf8');
    }
    let total = 0;
    let index = 0;
    while (index < text.length) {
      const code = text.codePointAt(index);
      const size = code > 0xffff ? 4 : code > 0x7ff ? 3 : code > 0x7f ? 2 : 1;
      if (total + size > maxBytes) break;
      total += size;
      index += code > 0xffff ? 2 : 1;
    }
    return text.slice(0, index);
  }

  function normalizeProjectKey(input) {
    const value = typeof input === 'string' ? input.trim() : '';
    if (!value || value.length > 200 || /[\\\u0000\s]/.test(value)) return null;
    if (value.startsWith('/') || value.startsWith('~') || value.startsWith('.')) return null;
    return PROJECT_KEY_RE.test(value) ? value : null;
  }

  function guidanceFor(code) {
    return ERROR_GUIDANCE[code] || ERROR_GUIDANCE.unexpected;
  }

  // The public surface of a created lifetime, in its documented order. The installers below fill
  // ONE shared namespace per lifetime; the exported object is rebuilt from this key list so the
  // shape (and key order) is stable however the implementation is split up.
  const API_KEYS = Object.freeze([
    'isCurrent', 'leaseCurrent', 'begin', 'finish', 'verify',
    'bindControl', 'bindControls', 'claimContainer', 'releaseContainer', 'trackView', 'controlCurrent',
    'load', 'refresh', 'selectMachine',
    'adopt', 'connect', 'reconnect', 'check', 'disconnect', 'setBinding', 'makeMachineDefault',
    'setProjectDefault',
    'cancelFlow', 'cancelOwnedFlow', 'currentFlow', 'startFlowPolling', 'reloadSameMachine',
    'normalizeProjectKey', 'truncateUtf8',
    'PREFIX', 'DEVICE_LOGIN_URL', 'CLI_INSTALL_URL', 'PRESENTATION_MAX_BYTES', 'ERROR_GUIDANCE',
  ]);

  // Everything a lifetime exposes that does NOT come from an installer: the module's own constants
  // and pure helpers.
  const MODULE_EXPORTS = Object.freeze({
    normalizeProjectKey, truncateUtf8, PREFIX, DEVICE_LOGIN_URL, CLI_INSTALL_URL,
    PRESENTATION_MAX_BYTES, ERROR_GUIDANCE,
  });

  function publicApi(api) {
    const out = {};
    for (const key of API_KEYS) {
      out[key] = Object.prototype.hasOwnProperty.call(api, key) ? api[key] : MODULE_EXPORTS[key];
    }
    return Object.freeze(out);
  }

  // ── context / owner / lease core ──────────────────────────────────────────
  // The owner record, its per-generation contexts, the lease test and retirement. A context minted
  // by ANOTHER lifetime (the Google services lifetime loads at the same time) is never adopted as an
  // owner here: the caller gets ZERO IO instead of two lifetimes sharing one owner record.
  function installContextApi(rt) {
    const { deps, containerOwners } = rt;
    const api = rt.api;
    const owners = new WeakMap();
    // A unique per-instance marker: a parent context created by ANOTHER lifetime (for example the
    // Google services lifetime, which setup.js loads at the same time) is never adopted as an
    // owner here — the caller gets ZERO IO instead of two lifetimes sharing one owner record.
    const ownerMarker = {};
    let nextContextId = 0;
    let observerFailures = 0;

    // A caught teardown/observer failure is RECORDED, never silently swallowed (the repo's
    // silent-catch ratchet and the "no silent failure" rule both hold here).
    function reportObserverError(owner, phase) {
      observerFailures = Math.min(9999, observerFailures + 1);
      if (owner) owner.lastObserverPhase = phase;
      try { deps.onObserverError?.(phase); }
      catch { observerFailures = Math.min(9999, observerFailures + 1); }
    }

    function now() {
      try { return Number(deps.now?.() ?? Date.now()) || 0; } catch { return 0; }
    }

    function currentFacade(access, lease, token) {
      try {
        return deps.getAccess?.() === access && access.capture() === lease
          && access.isCurrent(lease) === true && deps.getToken?.() === token;
      } catch { return false; }
    }

    function leaseCurrent(context) {
      return Boolean(context && !context.owner.retired
        && currentFacade(context.access, context.lease, context.token));
    }

    function isCurrent(context) {
      return Boolean(context && typeof context.current === 'function' && context.current());
    }

    function ownerFor(access, lease) {
      let owner = owners.get(lease);
      if (owner) return owner;
      owner = {
        marker: ownerMarker,
        access,
        lease,
        retired: false,
        registered: false,
        contexts: new Set(),
        resources: new Set(),
        generations: Object.create(null),
        view: null,
        machinesLoaded: false,
        machines: null,
        selectedInstanceId: null,
        payload: null,
        renderContext: null,
        pendingAction: false,
        poll: null,
        lastRevision: null,
      };
      if (typeof access.registerDisposer !== 'function') return null;
      try {
        if (access.registerDisposer(lease, () => retire(owner)) !== true) return null;
      } catch { return null; }
      owner.registered = true;
      owners.set(lease, owner);
      return owner;
    }

    function removeResource(owner, resource) {
      if (!owner || !resource) return false;
      owner.resources.delete(resource);
      resource.context?.resources.delete(resource);
      if (owner.poll && owner.poll.resource === resource) owner.poll = null;
      return true;
    }

    function disposeResource(owner, resource) {
      if (!removeResource(owner, resource)) return false;
      try { resource.dispose?.(); } catch { reportObserverError(owner, 'resource-dispose'); }
      return true;
    }

    function stopPoll(owner, options = {}) {
      if (!owner || !owner.poll) return false;
      const entry = owner.poll;
      owner.poll = null;
      if (owner.payload) owner.payload.polling = false;
      if (entry.timer != null) {
        try { deps.clearTimeout?.(entry.timer); } catch { reportObserverError(owner, 'poll-timer-clear'); }
        entry.timer = null;
      }
      if (entry.resource) disposeResource(owner, entry.resource);
      if (!options.keepContext && entry.context) finish(entry.context);
      return true;
    }

    // Abort every in-flight request bound to a machine other than `machineId` (pass null to abort
    // them all). Their AbortControllers are aborted so a stale response cannot arrive at all; the
    // central machine rule in `current()` independently rejects one that arrives anyway.
    function abortMachineRequests(owner, machineId) {
      if (!owner) return false;
      let aborted = false;
      for (const context of [...owner.contexts]) {
        if (context.machineId == null) continue;      // unqualified discovery context: nothing to abort
        if (machineId && context.machineId === machineId) continue;
        for (const controller of context.controllers) {
          try { controller.abort(); aborted = true; } catch { reportObserverError(owner, 'machine-abort'); }
        }
      }
      return aborted;
    }

    function clearPrompt(owner) {
      if (!owner || !owner.payload) return false;
      owner.payload.prompt = null;
      owner.payload.promptUnavailable = false;
      return true;
    }

    function retire(owner) {
      if (!owner || owner.retired) return;
      owner.retired = true;
      stopPoll(owner);
      for (const context of owner.contexts) {
        context.retired = true;
        for (const controller of context.controllers) {
          try { controller.abort(); } catch { reportObserverError(owner, 'retire-abort'); }
        }
        context.controllers.clear();
      }
      for (const resource of [...owner.resources]) disposeResource(owner, resource);
      clearPrompt(owner);
      const view = owner.view;
      if (view && view.container && containerOwners.get(view.container) === view.context) {
        try { deps.clearView?.(view); } catch { reportObserverError(owner, 'view-clear'); }
        containerOwners.delete(view.container);
      }
      owner.contexts.clear();
      owner.view = null;
      owner.payload = null;
      owner.renderContext = null;
      owner.machines = null;
      owner.machinesLoaded = false;
      owner.selectedInstanceId = null;
    }

    function facadeParts(parent, options = {}) {
      if (parent) {
        if (!parent.owner || parent.owner.marker !== ownerMarker) return null;
        if (options.fromView ? !leaseCurrent(parent) : !isCurrent(parent)) return null;
        return { access: parent.access, lease: parent.lease, token: parent.token, owner: parent.owner };
      }
      let access;
      let lease;
      let token;
      try { access = deps.getAccess?.(); } catch { return null; }
      if (!access || typeof access.capture !== 'function' || typeof access.isCurrent !== 'function'
        || typeof access.verifyCurrent !== 'function' || typeof access.registerDisposer !== 'function') return null;
      try { lease = access.capture(); } catch { return null; }
      try { token = deps.getToken?.(); } catch { return null; }
      if (!lease || typeof token !== 'string') return null;
      const owner = ownerFor(access, lease);
      return owner ? { access, lease, token, owner } : null;
    }

    function begin(kind, parent = null, options = {}) {
      const parts = facadeParts(parent, options);
      if (!parts || parts.owner.retired) return null;
      const owner = parts.owner;
      const generation = options.generation === false
        ? null
        : (owner.generations[kind] = (owner.generations[kind] || 0) + 1);
      const controller = typeof deps.AbortController === 'function' ? new deps.AbortController() : null;
      const context = {
        id: ++nextContextId,
        kind,
        owner,
        access: parts.access,
        lease: parts.lease,
        token: parts.token,
        generation,
        machineId: options.machineId !== undefined
          ? options.machineId
          : (parent && parent.machineId !== undefined ? parent.machineId : owner.selectedInstanceId),
        parentCurrent: options.bindParent && !options.fromView ? parent : null,
        parentView: options.bindParent && options.fromView ? parent : null,
        viewContext: options.viewContext || (options.fromView ? parent : null),
        controller,
        controllers: new Set(),
        resources: new Set(),
        retired: false,
        finished: false,
        persistent: false,
      };
      if (controller) context.controllers.add(controller);
      owner.contexts.add(context);
      context.leaseCurrent = () => leaseCurrent(context);
      context.current = () => {
        if (context.retired || context.finished || owner.retired || !owner.contexts.has(context)) return false;
        if (generation !== null && owner.generations[kind] !== generation) return false;
        // ONE central machine rule: a context BOUND to a machine is dead the moment the owner stops
        // selecting it. This covers every kind, not just the named load/action/render ones, so no
        // in-flight request, timer or callback for the old machine can ever publish into the new view.
        if (context.machineId != null && owner.selectedInstanceId !== context.machineId) return false;
        if (context.parentCurrent && !context.parentCurrent.current()) return false;
        if (context.parentView) {
          const view = owner.view;
          if (!view || view.context !== context.parentView) return false;
        }
        return leaseCurrent(context);
      };
      context.verify = async () => {
        if (!context.current()) return false;
        let verified = false;
        try { verified = await context.access.verifyCurrent(context.lease) === true; } catch { return false; }
        return verified && context.current();
      };
      // Bind the FIRST discovered machine into an unqualified metadata-discovery context, re-checking
      // the lease and the load generation after the await. Nothing is invented: the caller passes the
      // id the owner actually selected.
      context.qualify = async (machineId) => {
        if (!context.current()) return false;
        if (typeof machineId !== 'string' || machineId === '') return false;
        let verified = false;
        try { verified = await context.access.verifyCurrent(context.lease) === true; } catch { return false; }
        if (!verified || !context.current()) return false;
        context.machineId = machineId;
        context.qualified = true;
        return context.current();
      };
      return context;
    }

    function finish(context) {
      if (!context || context.finished || context.persistent) return false;
      context.finished = true;
      context.owner.contexts.delete(context);
      for (const resource of [...context.resources]) disposeResource(context.owner, resource);
      for (const controller of context.controllers) {
        try { controller.abort(); } catch { reportObserverError(context.owner, 'finish-abort'); }
      }
      context.controllers.clear();
      return true;
    }

    async function verify(context) {
      return Boolean(context && await context.verify());
    }

    function signalOptions(context) {
      return context.controller ? { signal: context.controller.signal } : {};
    }

    function installResource(context, type, dispose) {
      if (!context?.current() || typeof dispose !== 'function') return null;
      const item = { context, type, dispose };
      context.owner.resources.add(item);
      context.resources.add(item);
      return item;
    }

    Object.assign(api, {
      isCurrent, leaseCurrent, begin, finish, verify, reportObserverError, now, currentFacade,
      ownerFor, removeResource, disposeResource, stopPoll, abortMachineRequests, clearPrompt,
      retire, facadeParts, signalOptions, installResource,
    });
  }

  // ── requests ──────────────────────────────────────────────────────────────
  // The guarded transport: every fetch, body read and response classification goes through the
  // context's own lease/current test, and every backend error is reduced to an allowlisted code.
  function installRequestApi(rt) {
    const { deps } = rt;
    const api = rt.api;
    const { verify, signalOptions } = api;

    // fetchJSON resolves `{ response, data }`, or null when the context stopped being current.
    // A transport/parse failure REJECTS so each caller can pick a fixed guidance code; it is
    // never a leaked raw error message.
    async function fetchJSON(context, url, options = {}) {
      if (!await verify(context)) return null;
      let response;
      try {
        response = await deps.fetch(url, { credentials: 'same-origin', ...options, ...signalOptions(context) });
      } catch (error) {
        if (!await verify(context)) return null;
        throw error;
      }
      if (!await verify(context)) return null;
      let data = null;
      try { data = await response.json(); } catch (error) {
        if (!await verify(context)) return null;
        throw error;
      }
      if (!await verify(context)) return null;
      return { response, data };
    }

    async function safeFetch(context, url, options) {
      try { return await fetchJSON(context, url, options); } catch { return context.current() ? { response: { ok: false, status: 0 }, data: null } : null; }
    }

    function postInit(context, body) {
      return {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' },
        body: JSON.stringify(body),
        ...signalOptions(context),
      };
    }

    function publicCode(data) {
      const error = data && data.error;
      if (error && typeof error === 'object' && typeof error.code === 'string'
        && Object.prototype.hasOwnProperty.call(ERROR_GUIDANCE, error.code)) return error.code;
      return null;
    }

    function revisionOf(data) {
      return data && Number.isInteger(data.revision) ? data.revision : null;
    }

    Object.assign(api, { fetchJSON, safeFetch, postInit, publicCode, revisionOf });
  }

  // ── view + control binding ────────────────────────────────────────────────
  // The DOM half: which control belongs to which render context, which context owns the container,
  // and how a payload is published (or un-verified) without ever repainting over a newer owner.
  function installViewApi(rt) {
    const { deps, containerOwners } = rt;
    const api = rt.api;
    const { begin, finish, verify, leaseCurrent, stopPoll } = api;
    const { abortMachineRequests, clearPrompt, reportObserverError } = api;
    const controlOwners = new WeakMap();

    function bindControls(context, root) {
      if (!context || !root || typeof root.querySelectorAll !== 'function' || !leaseCurrent(context)) return false;
      for (const node of root.querySelectorAll('[data-github-control]')) controlOwners.set(node, context);
      return true;
    }

    function bindControl(context, node) {
      if (!context || !node || !leaseCurrent(context)) return false;
      controlOwners.set(node, context);
      return true;
    }

    function claimContainer(context, container) {
      if (!context || !container || !leaseCurrent(context)) return false;
      containerOwners.set(container, context);
      return true;
    }

    function releaseContainer(container) {
      return containerOwners.delete(container);
    }

    // A control is live only while it is bound to the CURRENT render context, that render context
    // is still the owner's visible view, the container is still claimed by it, and the lease is
    // current. A detached old button fails even if its element was kept alive by a caller.
    function controlCurrent(context, node) {
      if (!node || !context || !context.owner) return false;
      if (controlOwners.get(node) !== context) return false;
      if (!leaseCurrent(context)) return false;
      const view = context.owner.view;
      if (!view || view.context !== context) return false;
      if (view.container && containerOwners.get(view.container) !== context) return false;
      return view.container?.contains?.(node) === true;
    }

    function trackView(context, view) {
      if (!context || !view || !view.container || !leaseCurrent(context)) return false;
      const claim = containerOwners.get(view.container);
      if (claim && claim !== context && claim.current()) return false; // a live newer view owns it
      containerOwners.set(view.container, context);
      context.owner.view = { ...view, context };
      return true;
    }

    // Publications render into ONE persistent RENDER context per view: it is the identity a button
    // is bound to. A machine switch retires it (bumping the 'render' generation), so every button
    // from the retired view — and every action begun from it — stops being current at once.
    function renderContextFor(owner, machineId) {
      const existing = owner.renderContext;
      if (existing && existing.current() && (machineId == null || existing.machineId === machineId)) return existing;
      if (existing) {
        existing.persistent = false;
        finish(existing);
      }
      const context = begin('render', null, { machineId: machineId == null ? owner.selectedInstanceId : machineId });
      if (!context) return null;
      context.persistent = true;
      owner.renderContext = context;
      return context;
    }

    async function publishForOwner(owner, payload) {
      if (!owner || owner.retired) return false;
      // The busy flag is DERIVED from the in-flight mutation, never a raw latch, so a mutation that
      // ends (or an owner/machine that moves on) can never leave the card permanently disabled.
      payload.pending = owner.pendingAction === true;
      owner.payload = payload;
      const renderContext = renderContextFor(owner, payload.machineId);
      if (!renderContext || !await verify(renderContext)) return false;
      let view = null;
      try { view = deps.renderAccounts(renderContext, payload) || null; }
      catch { return false; }
      if (!view || !await verify(renderContext)) return false;
      return trackView(renderContext, view);
    }

    async function publish(context, payload) {
      if (!await verify(context)) return false;
      return publishForOwner(context.owner, payload);
    }

    async function republish(context) {
      if (!context.owner.payload) return false;
      return publish(context, context.owner.payload);
    }

    function viewTarget(owner, fallback) {
      const view = owner.view;
      if (view && view.context && leaseCurrent(view.context)) return view.context;
      return fallback;
    }

    function fail(payload, code) {
      payload.status = 'error';
      payload.code = code;
      payload.message = guidanceFor(code);
      return payload;
    }

    // A FAILED list/check/reload must never leave the PREVIOUS machine's green evidence on screen:
    // the roster, candidates, CLI qualification, revision and bindings are all unverified at that
    // point. The selected machine, its options and the actionable error are preserved.
    function unverify(payload) {
      if (!payload) return payload;
      payload.accounts = [];
      payload.candidates = [];
      payload.nativeGh = null;
      payload.revision = null;
      payload.bindings = { machine: null, projects: {} };
      payload.checkedAt = null;
      payload.refreshing = false;
      return payload;
    }

    function isAccessStatus(response) {
      const status = Number(response && response.status) || 0;
      return status === 401 || status === 403;
    }

    // 401/403 is classified by HTTP STATUS, before any error-code inspection: the auth middleware
    // may return a bare string body, so a code-only check would keep polling or retrying with a
    // private prompt on screen. Stop everything owned, drop the private view, report, never retry
    // and never auto-login.
    async function handleAccessLost(owner, payload) {
      stopPoll(owner);
      abortMachineRequests(owner, null);
      clearPrompt(owner);
      if (payload) {
        unverify(payload);
        fail(payload, 'access_denied');
      }
      try { deps.onAccessLost?.(); } catch { reportObserverError(owner, 'access-lost-reporter'); }
      if (payload) await publishForOwner(owner, payload);
      return 'access_denied';
    }

    Object.assign(api, {
      bindControls, bindControl, claimContainer, releaseContainer, controlCurrent, trackView,
      renderContextFor, publishForOwner, publish, republish, viewTarget, fail, unverify, isAccessStatus,
      handleAccessLost,
    });
  }

  // ── machine discovery + volatile selection ────────────────────────────────
  // The machine list is read once per owner under the private lease, and the SELECTION lives only in
  // volatile memory: no storage, no cache, no roster or default remembered across owners.
  function installMachineApi(rt) {
    const api = rt.api;
    const { begin, finish, verify, facadeParts, stopPoll } = api;
    const { abortMachineRequests, clearPrompt, safeFetch, publicCode } = api;
    const { publish, publishForOwner, fail, unverify, isAccessStatus, handleAccessLost } = api;

    async function loadMachineOptions(context) {
      const owner = context.owner;
      if (owner.machinesLoaded) return owner.machines;
      const manifest = await safeFetch(context, '/api/instance/manifest', { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
      if (manifest === null) return null;
      const body = manifest.data;
      const selfId = manifest.response.ok && body
        ? ((body.identity && body.identity.instanceId) || body.instanceId || null)
        : null;
      const selfName = manifest.response.ok && body
        ? ((body.identity && body.identity.displayName) || body.displayName || null)
        : null;
      let list = [];
      let listError = null;
      const machines = await safeFetch(context, '/api/machines', { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
      if (machines === null) return null;
      if (machines.response.ok && machines.data && Array.isArray(machines.data.machines)) {
        list = machines.data.machines;
      } else {
        listError = publicCode(machines.data) || 'network_unavailable';
      }
      const options = [];
      const seen = new Set();
      if (typeof selfId === 'string' && selfId) {
        seen.add(selfId);
        options.push({ instanceId: selfId, displayName: selfName || 'This computer', local: true, access: null });
      }
      for (const machine of list) {
        if (options.length >= MAX_MACHINE_OPTIONS) break;
        const instanceId = machine && typeof machine.instanceId === 'string' ? machine.instanceId : null;
        if (!instanceId || seen.has(instanceId)) continue;
        seen.add(instanceId);
        options.push({
          instanceId,
          displayName: typeof machine.displayName === 'string' && machine.displayName ? machine.displayName : instanceId,
          local: false,
          access: machine.access === undefined ? null : machine.access,
        });
      }
      owner.machinesLoaded = true;
      owner.machines = { selfId, options, listError };
      if (!owner.selectedInstanceId) owner.selectedInstanceId = selfId || null;
      return owner.machines;
    }

    function newPayload(machines) {
      return {
        status: 'loading',
        code: null,
        message: null,
        machineId: null,
        machineOptions: machines ? machines.options : [],
        machineListError: machines ? machines.listError : null,
        nativeGh: null,
        candidates: [],
        accounts: [],
        bindings: { machine: null, projects: {} },
        revision: null,
        checkedAt: null,
        prompt: null,
        promptUnavailable: false,
        polling: false,
        pending: false,
        refreshing: true,
      };
    }

    // ── accounts list ─────────────────────────────────────────────────────────
    async function fetchAccounts(context) {
      const machineId = context.machineId;
      if (!machineId) return { ok: false, code: 'account_required', status: 0 };
      const result = await safeFetch(context,
        `${PREFIX}/accounts?machine=${encodeURIComponent(machineId)}`,
        { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
      if (result === null) return null;
      if (!result.response.ok) {
        return {
          ok: false,
          status: Number(result.response.status) || 0,
          code: publicCode(result.data) || 'network_unavailable',
        };
      }
      const data = result.data;
      if (!data || typeof data !== 'object' || data.machineId !== machineId) {
        return { ok: false, status: 0, code: 'wrong_machine' };
      }
      return { ok: true, data };
    }

    function applyList(payload, data) {
      payload.status = 'ready';
      payload.code = null;
      payload.message = null;
      payload.machineId = data.machineId;
      payload.revision = Number.isInteger(data.revision) ? data.revision : null;
      payload.nativeGh = data.nativeGh || null;
      payload.accounts = Array.isArray(data.accounts) ? data.accounts : [];
      payload.bindings = data.bindings || { machine: null, projects: {} };
      payload.candidates = Array.isArray(data.candidates) ? data.candidates : [];
      payload.checkedAt = typeof data.checkedAt === 'string' ? data.checkedAt : null;
      payload.refreshing = false;
      return payload;
    }

    async function loadForOwner(owner, options = {}) {
      // Start UNQUALIFIED: the machine is not known until /api/instance/manifest and /api/machines
      // have been read, so binding owner.selectedInstanceId here would bind null and every list read
      // would fail with account_required. `qualify()` binds the VERIFIED selected id afterwards.
      const context = begin('load', null, { machineId: null });
      if (!context) return null;
      try {
        if (!await verify(context)) return null;
        const machines = await loadMachineOptions(context);
        if (machines === null) return null;
        const qualified = await context.qualify(owner.selectedInstanceId);
        const payload = options.payload || newPayload(machines);
        payload.machineOptions = machines.options;
        payload.machineListError = machines.listError;
        if (!qualified) {
          if (!context.current()) return null;       // the load moved on: no invented state
          payload.machineId = null;
          fail(payload, 'context_unavailable');
          payload.refreshing = false;
          await publish(context, payload);
          return null;
        }
        payload.machineId = context.machineId;
        if (!await publish(context, payload)) return null;
        const result = await fetchAccounts(context);
        if (result === null) return null;
        if (!result.ok) {
          if (isAccessStatus({ status: result.status })) {
            await handleAccessLost(owner, payload);
            return null;
          }
          unverify(payload);
          fail(payload, result.code);
          payload.refreshing = false;
          await publish(context, payload);
          return null;
        }
        applyList(payload, result.data);
        await publish(context, payload);
        return result.data;
      } catch {
        return null;
      } finally { finish(context); }
    }

    function load(parent = null) {
      const parts = facadeParts(parent);
      if (!parts || parts.owner.retired) return Promise.resolve(null);
      return loadForOwner(parts.owner);
    }

    function refresh(parent = null) {
      return load(parent);
    }

    // Volatile machine switch: empty the roster + prompt immediately, keep the selection/error
    // visible if the new load fails, and never touch storage. No secret POST is sent here.
    async function selectMachine(parent, instanceId) {
      const parts = facadeParts(parent);
      if (!parts || parts.owner.retired) return null;
      const owner = parts.owner;
      const next = typeof instanceId === 'string' ? instanceId : null;
      if (!next || next === owner.selectedInstanceId) return null;
      // Only a machine this owner actually REGISTERED can be selected: an arbitrary id (or a
      // detached old control's stale value) is refused here and never reaches a request URL.
      const registered = (owner.machines && Array.isArray(owner.machines.options)) ? owner.machines.options : [];
      if (!registered.some((option) => option && option.instanceId === next)) return null;
      owner.selectedInstanceId = next;
      owner.generations.load = (owner.generations.load || 0) + 1;
      owner.generations.action = (owner.generations.action || 0) + 1;
      owner.generations.render = (owner.generations.render || 0) + 1;
      stopPoll(owner);
      abortMachineRequests(owner, next);
      const payload = owner.payload || newPayload(owner.machines);
      clearPrompt(owner);
      payload.accounts = [];
      payload.candidates = [];
      payload.nativeGh = null;
      payload.revision = null;
      payload.bindings = { machine: null, projects: {} };
      payload.checkedAt = null;
      payload.polling = false;
      payload.status = 'loading';
      payload.code = null;
      payload.message = null;
      payload.machineId = next;
      payload.refreshing = true;
      owner.payload = payload;
      await publishForOwner(owner, payload);
      return loadForOwner(owner, { payload });
    }

    Object.assign(api, {
      loadMachineOptions, newPayload, fetchAccounts, applyList, loadForOwner, load, refresh,
      selectMachine,
    });
  }

  // ── mutations ─────────────────────────────────────────────────────────────
  // One action at a time per owner. The busy flag is derived from the in-flight mutation (never a
  // raw latch), a 409 reloads the CORRECT machine and never replays the mutation, and a 401/403 is
  // classified by HTTP status before any error code.
  function installMutationApi(rt) {
    const { deps } = rt;
    const api = rt.api;
    const { begin, finish, verify, reportObserverError, facadeParts } = api;
    const { fail, publish, publishForOwner, handleAccessLost, unverify, isAccessStatus } = api;
    const { publicCode, revisionOf, postInit, fetchJSON } = api;
    const { applyList, loadMachineOptions, fetchAccounts } = api;

    function runMutation(kind, parent, options = {}) {
      // ADMISSION is synchronous and happens BEFORE `begin`: validate the facade/lease and claim the
      // one-mutation latch first. `begin` bumps this kind's generation, so a concurrent second call
      // admitted through `begin` would invalidate the context the FIRST call is already using and
      // then refuse itself — the first mutation would silently return null. A refused call now
      // creates no context, bumps no generation and never touches the live latch.
      const fromView = Boolean(parent);
      const parts = facadeParts(parent || null, { fromView });
      if (!parts || parts.owner.retired) return Promise.resolve(null);
      const owner = parts.owner;
      if (owner.pendingAction) return Promise.resolve(null);   // one mutation at a time per owner
      owner.pendingAction = true;
      const context = begin(kind, parent || null, {
        generation: options.generation,
        machineId: options.machineId,
        fromView,
        bindParent: Boolean(parent),
      });
      if (!context) {
        owner.pendingAction = false;   // `begin` refused: release only OUR claim
        return Promise.resolve(null);
      }
      return (async () => {
        try {
          if (!await verify(context)) return null;
          const payload = owner.payload;
          if (options.requireList && (!payload || payload.status !== 'ready' || !Number.isInteger(payload.revision))) {
            if (payload) { fail(payload, 'unexpected'); await publish(context, payload); }
            return null;
          }
          if (payload) {
            payload.pending = true;
            await publish(context, payload);
          }
          if (!context.current()) return null;
          if (options.confirm) {
            if (!context.current()) return null;
            let answer = false;
            try { answer = deps.confirm ? deps.confirm(options.confirm) === true : true; } catch { answer = false; }
            if (!context.current()) return null;      // synchronous re-check AFTER the confirmation
            if (!answer) return null;
          }
          const body = { ...(options.body || {}) };
          if (options.expectedRevision !== undefined) {
            body.expectedRevision = options.expectedRevision === null ? payload.revision : options.expectedRevision;
          }
          const machineId = context.machineId;
          if (!machineId) {
            if (payload) { fail(payload, 'account_required'); await publish(context, payload); }
            return null;
          }
          const url = `${options.path}?machine=${encodeURIComponent(machineId)}`;
          let result;
          try { result = await fetchJSON(context, url, postInit(context, body)); }
          catch { if (payload) { fail(payload, 'network_unavailable'); await publish(context, payload); } return null; }
          if (result === null) return null;
          const status = result.response.status;
          if (status === 401 || status === 403) {
            await handleAccessLost(owner, payload);   // status-first: never retry, never auto-login
            return null;
          }
          if (status === 409 || status === 404 || status === 503 || status >= 400) {
            const code = publicCode(result.data) || 'unexpected';
            const revision = revisionOf(result.data);
            if (revision !== null) context.owner.lastRevision = revision;
            if (RELOAD_CODES.includes(code)) {
              await reloadSameMachine(context);        // reload the CORRECT machine; NEVER replay
            } else if (payload) {
              fail(payload, code);
              await publish(context, payload);
            }
            try { deps.onActionError?.(code, guidanceFor(code)); } catch { reportObserverError(owner, 'action-error-reporter'); }
            return null;
          }
          if (!context.current()) return null;
          // The poll family installs after this one: reach it through the shared namespace.
          if (options.poll) await api.startFlowPolling(context, result.data, { refresh: false });
          if (!context.current()) return null;
          if (payload && options.after === 'list' && result.data && Array.isArray(result.data.accounts)
            && (!result.data.machineId || result.data.machineId === payload.machineId)) {
            applyList(payload, result.data);
            payload.code = null;
            await publish(context, payload);
          } else if (options.after === 'reload') {
            await reloadSameMachine(context);
          } else if (payload) {
            payload.refreshing = false;
            await publish(context, payload);
          }
          return result.data;
        } finally {
          owner.pendingAction = false;
          await releaseBusy(owner);
          finish(context);
        }
      })();
    }

    // Release the busy latch and REPUBLISH so the controls come back — guarded by the final
    // owner/machine/render claim so a stale owner can never re-render over, or un-block, a newer
    // owner's view. `payload.pending` is derived on every publish, so it cannot stick.
    async function releaseBusy(owner) {
      if (!owner || owner.retired || !owner.payload) return false;
      const render = owner.renderContext;
      if (!render || !render.current()) return false;
      return publishForOwner(owner, owner.payload);
    }

    async function reloadSameMachine(context) {
      const owner = context && context.owner;
      if (!owner || owner.retired) return false;
      const payload = owner.payload;
      if (!payload) return false;
      const ctx = begin('reload', null, { machineId: owner.selectedInstanceId });
      if (!ctx) return false;
      try {
        if (!await verify(ctx)) return false;
        const machines = owner.machines || await loadMachineOptions(ctx);
        if (machines === null || !ctx.current()) return false;
        payload.machineOptions = machines.options;
        payload.machineListError = machines.listError;
        payload.machineId = owner.selectedInstanceId;
        payload.refreshing = true;
        if (!await publishForOwner(owner, payload)) return false;
        const result = await fetchAccounts(ctx);
        if (result === null || !ctx.current()) return false;
        if (result.ok) {
          applyList(payload, result.data);
          payload.code = null;
          payload.message = null;
        } else if (isAccessStatus({ status: result.status })) {
          await handleAccessLost(owner, payload);
          return false;
        } else {
          unverify(payload);
          fail(payload, result.code);
        }
        await publishForOwner(owner, payload);
        return result.ok;
      } catch { return false; }
      finally { finish(ctx); }
    }

    function adopt(parent, input = {}) {
      return runMutation('adopt', parent, {
        path: `${PREFIX}/accounts/adopt`,
        requireList: true,
        after: 'reload',
        expectedRevision: null,
        body: { nativeProfileId: input.nativeProfileId, login: input.login },
      });
    }

    function connect(parent) {
      return runMutation('connect', parent, {
        path: `${PREFIX}/accounts/connect`,
        requireList: true,
        poll: true,
        expectedRevision: null,
        body: { expectedAccountId: null },
      });
    }

    function reconnect(parent, accountId) {
      return runMutation('reconnect', parent, {
        path: `${PREFIX}/accounts/${encodeURIComponent(String(accountId))}/reconnect`,
        requireList: true,
        poll: true,
        expectedRevision: null,
        body: {},
      });
    }

    function check(parent, accountId) {
      return runMutation('check', parent, {
        path: `${PREFIX}/accounts/${encodeURIComponent(String(accountId))}/check`,
        requireList: true,
        after: 'reload',
        expectedRevision: null,
        body: {},
      });
    }

    function disconnect(parent, accountId) {
      return runMutation('disconnect', parent, {
        path: `${PREFIX}/accounts/${encodeURIComponent(String(accountId))}/disconnect`,
        requireList: true,
        after: 'list',
        expectedRevision: null,
        confirm: 'Disconnect this GitHub account from Memda on this computer? The selection is removed; '
          + 'the native gh login is not logged out or revoked.',
        body: {},
      });
    }

    function setBinding(parent, input = {}) {
      const scope = input.scope === 'project' ? 'project' : 'machine';
      let scopeKey = null;
      if (scope === 'project') {
        scopeKey = normalizeProjectKey(input.scopeKey);
        if (!scopeKey) {
          const owner = facadeParts(parent)?.owner;
          const payload = owner?.payload;
          if (!payload) return Promise.resolve(null);
          fail(payload, 'invalid_argument');
          return publishForOwner(owner, payload);
        }
      }
      return runMutation('binding', parent, {
        path: `${PREFIX}/bindings`,
        requireList: true,
        after: 'list',
        expectedRevision: null,
        body: { scope, scopeKey, accountId: input.accountId },
      });
    }

    function makeMachineDefault(parent, accountId) {
      return setBinding(parent, { scope: 'machine', scopeKey: null, accountId });
    }

    function setProjectDefault(parent, repoInput, accountId) {
      return setBinding(parent, { scope: 'project', scopeKey: repoInput, accountId });
    }

    Object.assign(api, {
      runMutation, releaseBusy, reloadSameMachine, adopt, connect, reconnect, check, disconnect,
      setBinding, makeMachineDefault, setProjectDefault,
    });
  }

  // ── login-flow polling ────────────────────────────────────────────────────
  // The device-flow poll: one scheduled request at a time on ONE machine, a bounded deadline, and a
  // completion claim re-checked AFTER the awaited refresh so a stale completion can never toast.
  function installFlowApi(rt) {
    const { deps } = rt;
    const api = rt.api;
    const { begin, finish, verify, stopPoll, reportObserverError, now, installResource } = api;
    const { facadeParts, publish, publishForOwner, fail, unverify } = api;
    const { isAccessStatus, handleAccessLost, publicCode, viewTarget, fetchJSON } = api;
    const { runMutation, reloadSameMachine } = api;

    function flowUrl(entry) {
      return `${PREFIX}/flows/${encodeURIComponent(entry.flowId)}?machine=${encodeURIComponent(entry.machineId)}`;
    }

    function deadlineFrom(flow) {
      let created = NaN;
      if (flow && typeof flow.createdAt === 'string') created = Date.parse(flow.createdAt);
      const base = Number.isFinite(created) ? created : now();
      return base + POLL_HANG_GUARD_MS;
    }

    function isTerminal(flow) {
      if (!flow) return false;
      if (flow.terminal === true) return true;
      return typeof flow.status === 'string' && TERMINAL_STATUSES.includes(flow.status);
    }

    function presentationFor(flow) {
      if (!flow || flow.presentationAvailable !== true || !flow.presentation) return null;
      const links = Array.isArray(flow.presentation.links)
        ? flow.presentation.links.filter((link) => link === DEVICE_LOGIN_URL)
        : [];
      return {
        text: truncateUtf8(typeof flow.presentation.text === 'string' ? flow.presentation.text : '', PRESENTATION_MAX_BYTES),
        links,
        truncated: flow.presentation.truncated === true,
      };
    }

    function startPoll(context, flow) {
      const owner = context.owner;
      stopPoll(owner);
      const machineId = context.machineId || flow.machineId;
      const pollContext = begin('poll', null, { machineId });
      if (!pollContext) return false;
      const entry = {
        context: pollContext,
        flowId: flow.flowId,
        machineId,
        revision: Number.isInteger(flow.revision) ? flow.revision : null,
        deadlineAt: deadlineFrom(flow),
        timer: null,
        resource: null,
        terminal: false,
      };
      owner.poll = entry;
      entry.resource = installResource(pollContext, 'github-poll-timer', () => {
        if (entry.timer != null) deps.clearTimeout?.(entry.timer);
        entry.timer = null;
      });
      if (!entry.resource) { owner.poll = null; finish(pollContext); return false; }
      applyFlow(owner, flow);
      if (owner.payload) owner.payload.polling = true;
      schedulePoll(entry, POLL_INTERVAL_MS);
      return true;
    }

    function applyFlow(owner, flow) {
      const payload = owner.payload;
      if (!payload) return;
      if (isTerminal(flow)) {
        payload.prompt = null;
        payload.promptUnavailable = false;
        return;
      }
      const presentation = presentationFor(flow);
      payload.prompt = presentation
        ? { text: presentation.text, links: presentation.links, truncated: presentation.truncated, revision: flow.revision }
        : null;
      payload.promptUnavailable = !presentation;
    }

    function schedulePoll(entry, delay) {
      if (!entry || entry.terminal) return false;
      const context = entry.context;
      if (!context.current()) return false;
      entry.timer = deps.setTimeout(() => {
        entry.timer = null;
        if (!context.current()) return;
        pollOnce(entry);
      }, delay);
      return true;
    }

    async function pollOnce(entry) {
      const context = entry.context;
      const owner = context.owner;
      if (!await verify(context)) return;
      const payload = owner.payload;
      const publishNow = async () => {
        if (payload && context.current()) await publish(context, payload);
      };
      if (now() >= entry.deadlineAt) {
        // The poll context is finished by stopPoll, so publish through the OWNER claim instead.
        stopPoll(owner);
        if (!machineClaimCurrent(owner, entry.machineId)) return;
        if (payload) { fail(payload, 'timed_out'); await publishForOwner(owner, payload); }
        return;
      }
      let result;
      try { result = await fetchJSON(context, flowUrl(entry), { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } }); }
      catch { result = null; }
      if (result === null) { if (context.current()) schedulePoll(entry, POLL_INTERVAL_MS); return; }
      if (!context.current()) return;
      if (!result.response.ok) {
        if (isAccessStatus(result.response)) {
          await handleAccessLost(owner, payload);      // status-first, never retries
          return;
        }
        const code = publicCode(result.data) || 'network_unavailable';
        if (code === 'presentation_unavailable') {
          if (payload) { payload.prompt = null; payload.promptUnavailable = true; await publishNow(); }
          schedulePoll(entry, POLL_INTERVAL_MS);
          return;
        }
        if (code === 'account_unknown' || code === 'access_denied') {
          stopPoll(owner);
          if (payload) { fail(payload, code); await publishPoll(owner, entry.machineId, payload); }
          return;
        }
        schedulePoll(entry, POLL_INTERVAL_MS);
        return;
      }
      const flow = result.data;
      if (!flow || flow.machineId !== entry.machineId) {
        stopPoll(owner);
        if (payload) { fail(payload, 'wrong_machine'); await publishPoll(owner, entry.machineId, payload); }
        return;
      }
      if (Number.isInteger(flow.revision)) entry.revision = flow.revision;
      applyFlow(owner, flow);
      await publishNow();
      if (isTerminal(flow)) {
        const succeeded = flow.status === 'complete';
        const machineId = entry.machineId;
        stopPoll(owner);
        await reloadSameMachine(entry.context);
        // AFTER the awaited refresh: the same lease and the same machine must still be live, or the
        // owner retired / the machine changed while we waited and this completion is stale.
        if (!machineClaimCurrent(owner, machineId)) return;
        if (succeeded) {
          try { deps.setupToast?.('GitHub connected', 'success'); } catch { reportObserverError(owner, 'toast-reporter'); }
        } else if (owner.payload && owner.payload.machineId === machineId) {
          unverify(owner.payload);
          fail(owner.payload, publicCode(flow) || flow.code || 'login_interrupted');
          await publishForOwner(owner, owner.payload);
        }
        return;
      }
      schedulePoll(entry, POLL_INTERVAL_MS);
    }

    // The bounded completion claim: the ACTION owner's lease is still current and the selected
    // machine has not moved. Deliberately NOT the finished poll context's own `current()`.
    function machineClaimCurrent(owner, machineId) {
      if (!owner || owner.retired) return false;
      let access;
      try { access = deps.getAccess?.(); } catch { return false; }
      if (access !== owner.access) return false;
      let current = false;
      try { current = owner.access.isCurrent(owner.lease) === true; } catch { current = false; }
      if (!current) return false;
      if (typeof machineId === 'string' && machineId !== '' && owner.selectedInstanceId !== machineId) return false;
      return true;
    }

    async function publishPoll(owner, machineId, payload) {
      if (!machineClaimCurrent(owner, machineId)) return false;
      return publishForOwner(owner, payload || owner.payload);
    }

    function cancelFlow(parent, flowId) {
      const parts = facadeParts(parent);
      if (!parts || parts.owner.retired) return Promise.resolve(null);
      const owner = parts.owner;
      const entry = owner.poll;
      if (!entry || (flowId && entry.flowId !== flowId)) return Promise.resolve(null);
      const machineId = entry.machineId;
      // Cancel uses the POLLED flow's own revision (the start revision is accepted per backend).
      return runMutation('cancel', viewTarget(owner, null), {
        path: `${PREFIX}/flows/${encodeURIComponent(entry.flowId)}/cancel`,
        expectedRevision: Number.isInteger(entry.revision) ? entry.revision : undefined,
        body: {},
        machineId,
      }).then(async (flow) => {
        if (!flow) return null;
        // Same bounded claim as a completed poll: the lease and the machine must still be live.
        if (!machineClaimCurrent(owner, machineId)) return flow;
        if (isTerminal(flow)) {
          stopPoll(owner);
          applyFlow(owner, flow);
          await publishForOwner(owner, owner.payload);
        } else if (flow.presentationAvailable === false && owner.payload) {
          owner.payload.prompt = null;
          owner.payload.promptUnavailable = true;
          await publishForOwner(owner, owner.payload);
        }
        return flow;
      });
    }

    function cancelOwnedFlow(parent) {
      const parts = facadeParts(parent);
      if (!parts || !parts.owner.poll) return Promise.resolve(null);
      return cancelFlow(parent, parts.owner.poll.flowId);
    }

    function currentFlow(parent) {
      const parts = facadeParts(parent);
      if (!parts || !parts.owner.poll) return null;
      const entry = parts.owner.poll;
      return { flowId: entry.flowId, machineId: entry.machineId, revision: entry.revision, terminal: entry.terminal };
    }

    async function startFlowPolling(context, data, options = {}) {
      const flow = data && (data.flow || (data.flowId ? data : null));
      if (!flow || typeof flow.flowId !== 'string') return false;
      if (isTerminal(flow)) {
        if (options.refresh !== false) await reloadSameMachine(context);
        return false;
      }
      const started = startPoll(context, flow);
      if (started && context.owner.payload) await publishForOwner(context.owner, context.owner.payload);
      return started;
    }

    Object.assign(api, {
      flowUrl, deadlineFrom, isTerminal, presentationFor, startPoll, applyFlow, schedulePoll, pollOnce,
      machineClaimCurrent, publishPoll, cancelFlow, cancelOwnedFlow, currentFlow, startFlowPolling,
    });
  }

  // ── composition root ──────────────────────────────────────────────────────
  // The runtime is the ONLY shared state between the families: the dependency object, the namespace
  // they fill, and the container-claim map (the one map both the core and the view half touch).
  // Installing is pure wiring — nothing here reads the DOM, the network or storage.
  function create(deps = {}) {
    const rt = { deps, api: Object.create(null), containerOwners: new WeakMap() };
    installContextApi(rt);
    installRequestApi(rt);
    installViewApi(rt);
    installMachineApi(rt);
    installMutationApi(rt);
    installFlowApi(rt);
    return publicApi(rt.api);
  }

  return Object.freeze({ create, PREFIX, DEVICE_LOGIN_URL, CLI_INSTALL_URL, PRESENTATION_MAX_BYTES, ERROR_GUIDANCE, normalizeProjectKey, truncateUtf8 });
});
