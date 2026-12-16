'use strict';

// The DOM renderer + controller glue for the Settings → Connected Services → GitHub card.
// All lease/machine/request/poll lifetime lives in setup-github-lifetime.js; this module
// only builds the visible card and forwards user intent through the lifetime's control guard.
//
// Facts are shown HONESTLY: a value the backend reports as `unknown` is rendered as unknown, never
// as green. There is no fabricated capability, no login form, no root/PAT/manual-binary input, and
// no storage — the machine selection is volatile and lives on the lifetime owner.
//
// No top-level DOM/network access: nothing runs at module load.

(function exposeSetupGitHubAccounts(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMSetupGitHubAccounts = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createApi() {
  const MOUNT_ID = 'setup-github-accounts';
  // The Google/macOS/Slack card's list; the GitHub mount is created as its immediate sibling.
  const GWS_LIST_ID = 'setup-svc-accounts-list';
  const CLI_INSTALL_URL = 'https://cli.github.com/';
  const COMMIT_IDENTITY_TEXT = 'Commit identity is configured separately. Connecting GitHub does not change commit authors or email.';

  function el(document, tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function pill(document, label, tone) {
    return el(document, 'span', 'integration-pill integration-pill-' + (tone || 'neutral'), label);
  }

  function stamp(value) {
    return typeof value === 'string' && value ? value : 'unknown';
  }

  function isPartial(account) {
    const status = (account && account.status) || {};
    return status.api === 'ok' && (status.cli !== 'configured' || status.mcp !== 'available');
  }

  // The ONE bounded failure report for this card's own view-level calls (`load`, `refresh`,
  // `selectMachine`, and the page bootstrap's first load). The lifetime already reports every
  // failure IT owns; this covers only a call that rejected unexpectedly. A FIXED code and a FIXED
  // sentence go through whichever reporter the caller already injected -- never the caught error,
  // a path, a token or a raw message. A throwing reporter is contained, and the boolean result is
  // the explicit outcome of the report attempt. Nothing here touches a view, an owner or a
  // generation, so one older request failing can never clear a newer owner's view.
  const VIEW_FAILED_CODE = 'unexpected';
  const VIEW_FAILED_MESSAGE = 'Something went wrong. Refresh the list and try again.';

  function reportViewFailure(reporters) {
    const bag = reporters && typeof reporters === 'object' ? reporters : {};
    try {
      if (typeof bag.onActionError === 'function') {
        bag.onActionError(VIEW_FAILED_CODE, VIEW_FAILED_MESSAGE);
        return true;
      }
      if (typeof bag.setupToast === 'function') {
        bag.setupToast(VIEW_FAILED_MESSAGE, 'error');
        return true;
      }
    } catch {
      // The reporters are the caller's: a throwing one is contained here so one rejected view call
      // can never become two failures. `false` is the explicit "nothing was reported".
      return false;
    }
    return false;
  }

  function create(deps = {}) {
    const document = deps.document;
    const lifetimeApi = deps.lifetimeApi
      || (typeof globalThis !== 'undefined' && globalThis.CTMSetupGitHubLifetime)
      || null;

    function mount() {
      if (!document || typeof document.getElementById !== 'function') return null;
      const existing = document.getElementById(MOUNT_ID);
      if (existing) return existing;
      // The mount point is created HERE rather than in public/index.html (which stays byte-identical
      // to main): the Google/macOS/Slack card OWNS its own list element and replaces its children on
      // every render, so the GitHub card is inserted as that list's immediate SIBLING under the same
      // parent. Only this lease-validated render path calls mount(), so nothing is created at module
      // load or before an owner exists, and a missing list or parent creates nothing.
      const list = document.getElementById(GWS_LIST_ID);
      const parent = list && list.parentNode;
      if (!parent || typeof document.createElement !== 'function' || typeof parent.insertBefore !== 'function') return null;
      const node = document.createElement('div');
      node.id = MOUNT_ID;
      node.className = 'setup-github-accounts';
      parent.insertBefore(node, list.nextSibling || null);
      return node;
    }

    // Retirement clears the WHOLE owned container, not just the prompt: the previous owner's
    // account logins, roster, machine label and form must not stay readable in the DOM. The
    // lifetime only calls this while the container is still claimed by the retiring view, so a
    // newer owner's reclaimed container is never cleared from here.
    function clearView(view) {
      if (!view) return false;
      if (view.container && typeof view.container.replaceChildren === 'function') view.container.replaceChildren();
      if (view.promptEl) view.promptEl.replaceChildren();
      if (view.errorEl) view.errorEl.replaceChildren();
      if (view.projectInput) view.projectInput.value = '';
      if (view.projectAccount) view.projectAccount.value = '';
      return true;
    }

    function mutationReady(payload) {
      return Boolean(payload && payload.status === 'ready' && Number.isInteger(payload.revision)
        && payload.machineId && payload.pending !== true);
    }

    // ── renderer ──────────────────────────────────────────────────────────────
    function renderAccounts(context, payload) {
      const container = mount();
      if (!container) return null;

      const frag = document.createDocumentFragment();
      const actions = {};
      frag.appendChild(el(document, 'h3', 'setup-github-heading', 'GitHub'));

      frag.appendChild(renderMachineRow(context, payload));

      const errorEl = el(document, 'div', 'setup-github-error');
      errorEl.id = 'setup-github-error';
      errorEl.setAttribute('role', 'status');
      if (payload.machineListError) {
        errorEl.appendChild(el(document, 'div', null,
          'Could not list the registered computers. Showing this computer only.'));
      }
      if (payload.status === 'error' && payload.message) {
        errorEl.appendChild(el(document, 'div', null, payload.message));
      }
      frag.appendChild(errorEl);

      const btnRow = el(document, 'div', 'btn-row setup-github-actions');
      const refreshBtn = el(document, 'button', 'setup-btn setup-btn-secondary', 'Refresh');
      refreshBtn.type = 'button';
      refreshBtn.id = 'setup-github-refresh';
      refreshBtn.setAttribute('data-github-control', 'refresh');
      refreshBtn.disabled = payload.status === 'loading' && payload.refreshing === true;
      refreshBtn.onclick = () => controller.dispatch('refresh', context, refreshBtn);
      btnRow.appendChild(refreshBtn);

      const connectBtn = el(document, 'button', 'setup-btn setup-btn-primary', 'Connect GitHub');
      connectBtn.type = 'button';
      connectBtn.id = 'setup-github-connect';
      connectBtn.setAttribute('data-github-control', 'connect');
      connectBtn.disabled = !mutationReady(payload) || payload.polling === true;
      connectBtn.onclick = () => controller.dispatch('connect', context, connectBtn);
      btnRow.appendChild(connectBtn);
      actions.refresh = refreshBtn;
      actions.connect = connectBtn;
      frag.appendChild(btnRow);

      if (!payload.nativeGh) {
        const hint = el(document, 'div', 'integration-desc setup-github-cli-hint');
        hint.appendChild(el(document, 'span', null,
          'GitHub CLI setup on this computer is not verified yet. This list read does not run the CLI, '
          + 'so it is not proof the CLI is missing: adopt an existing login below, or Connect to verify it. '));
        const link = document.createElement('a');
        link.href = CLI_INSTALL_URL;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Install the official GitHub CLI';
        hint.appendChild(link);
        hint.appendChild(el(document, 'span', null,
          ' if it turns out to be missing. Sign-in starts only when you choose Connect or Reconnect; '
          + 'nothing here logs you in on its own.'));
        frag.appendChild(hint);
      } else {
        frag.appendChild(el(document, 'div', 'integration-desc',
          'GitHub CLI qualified (version ' + stamp(payload.nativeGh.version) + ') on this computer.'));
      }

      frag.appendChild(renderCandidates(context, payload));

      frag.appendChild(el(document, 'div', 'integration-desc setup-github-commit-note', COMMIT_IDENTITY_TEXT));

      const accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
      const enabled = accounts.filter((account) => account && account.enabled !== false);
      const disabled = accounts.filter((account) => account && account.enabled === false);
      const listWrap = el(document, 'div', 'setup-github-list');
      if (payload.status === 'loading' && !accounts.length) {
        listWrap.appendChild(el(document, 'div', 'integration-desc', 'Loading GitHub accounts…'));
      } else if (!enabled.length) {
        listWrap.appendChild(el(document, 'div', 'integration-desc', 'No GitHub account is connected on this computer yet.'));
      }
      for (const account of enabled) listWrap.appendChild(renderAccountRow(context, payload, account));
      if (disabled.length) {
        listWrap.appendChild(el(document, 'div', 'integration-desc',
          disabled.length + ' disabled GitHub account record' + (disabled.length === 1 ? '' : 's') + ' hidden.'));
      }
      frag.appendChild(listWrap);

      const form = el(document, 'form', 'setup-github-project-form');
      form.id = 'setup-github-project-form';
      form.setAttribute('data-github-control', 'set-project-default');
      form.onsubmit = (event) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        controller.dispatch('set-project-default', context, form);
      };
      const projectLabel = el(document, 'label', null, 'Default account for a repository');
      projectLabel.setAttribute('for', 'setup-github-project-key');
      form.appendChild(projectLabel);
      const projectInput = document.createElement('input');
      projectInput.type = 'text';
      projectInput.id = 'setup-github-project-key';
      projectInput.setAttribute('data-github-control', 'set-project-default');
      projectInput.setAttribute('aria-label', 'Repository, as owner/repo or a GitHub remote URL');
      projectInput.placeholder = 'owner/repo or https://github.com/owner/repo';
      projectInput.autocomplete = 'off';
      projectInput.spellcheck = false;
      projectInput.disabled = !mutationReady(payload) || !enabled.length;
      form.appendChild(projectInput);
      const projectAccount = document.createElement('select');
      projectAccount.id = 'setup-github-project-account';
      projectAccount.setAttribute('aria-label', 'GitHub account for the repository default');
      for (const account of enabled) {
        const node = document.createElement('option');
        node.value = account.accountId;
        node.textContent = account.login || account.accountId;
        projectAccount.appendChild(node);
      }
      projectAccount.disabled = !mutationReady(payload) || !enabled.length;
      form.appendChild(projectAccount);
      const projectBtn = el(document, 'button', 'setup-btn setup-btn-secondary', 'Set project default');
      projectBtn.type = 'submit';
      projectBtn.setAttribute('data-github-control', 'set-project-default');
      projectBtn.disabled = !mutationReady(payload) || !enabled.length;
      form.appendChild(projectBtn);
      if (payload.bindings && payload.bindings.machine) {
        const machineAccount = accounts.find((account) => account.accountId === payload.bindings.machine);
        form.appendChild(el(document, 'div', 'integration-desc',
          'Machine default: ' + ((machineAccount && machineAccount.login) || payload.bindings.machine) + '.'));
      }
      frag.appendChild(form);

      const promptEl = renderPrompt(context, payload);
      frag.appendChild(promptEl);

      // Bind BEFORE the fragment is moved into the container: after `replaceChildren(frag)` the
      // fragment is empty, so binding it afterwards would leave every real button unowned and the
      // control guard would refuse all of them.
      if (lifetime && typeof lifetime.bindControls === 'function') lifetime.bindControls(context, frag);
      container.replaceChildren(frag);
      return { container, promptEl, errorEl, projectInput, projectAccount, actions };
    }

    function renderAccountRow(context, payload, account) {
      const row = el(document, 'div', 'integration setup-github-account');
      row.setAttribute('data-github-account', account.accountId);
      const info = el(document, 'div', 'integration-info');
      const body = el(document, 'div', 'google-account-body');
      const heading = el(document, 'div', 'google-account-heading');
      heading.appendChild(el(document, 'div', 'integration-name', account.login || 'unknown login'));
      const badges = el(document, 'div', 'google-account-badges');
      const status = account.status || {};
      badges.appendChild(pill(document, account.machineId === payload.machineId ? 'this computer' : (account.machineId || 'unknown computer'), 'info'));
      if (payload.bindings && payload.bindings.machine === account.accountId) {
        badges.appendChild(pill(document, 'default', 'success'));
      }
      if (isPartial(account)) badges.appendChild(pill(document, 'partially available', 'warning'));
      heading.appendChild(badges);
      body.appendChild(heading);
      body.appendChild(el(document, 'div', 'integration-desc',
        'API last result: ' + stamp(status.api) + ' · API checked ' + stamp(account.checkedAt)
        + ' · last verified ' + stamp(account.verifiedAt)));
      body.appendChild(el(document, 'div', 'integration-desc',
        'GitHub CLI: ' + stamp(status.cli) + ' · MCP tools: ' + stamp(status.mcp)
        + ' · Credential storage: ' + stamp(account.storage)));
      if (status.cli === 'restricted' || status.cli === 'network_restricted') {
        body.appendChild(el(document, 'div', 'integration-desc',
          'This computer reports GitHub network access as restricted.'));
      } else {
        // A qualified CLI is NOT proof of network approval: say so on every non-restricted row.
        body.appendChild(el(document, 'div', 'integration-desc',
          'GitHub commands follow this session\u2019s permissions; network access was not checked.'));
      }
      info.appendChild(body);
      row.appendChild(info);

      const actions = el(document, 'div', 'setup-github-account-actions');
      const buttons = [
        ['reconnect', 'Reconnect'], ['check', 'Check'], ['make-default', 'Make default'], ['disconnect', 'Disconnect'],
      ];
      for (const [kind, label] of buttons) {
        const btn = el(document, 'button', 'setup-btn setup-btn-secondary', label);
        btn.type = 'button';
        btn.setAttribute('data-github-control', kind);
        btn.disabled = !mutationReady(payload);
        btn.onclick = () => controller.dispatch(kind, context, btn, account);
        actions.appendChild(btn);
      }
      row.appendChild(actions);
      return row;
    }

    // Selected computer label + machine selector (volatile; nothing is remembered). The select is
    // routed through the SAME control guard as every other control, so a detached old select can
    // never switch the machine behind a newer view's back.
    function renderMachineRow(context, payload) {
      const machineRow = el(document, 'div', 'setup-github-machine-row');
      const machineLabel = el(document, 'label', null, 'Computer');
      machineLabel.setAttribute('for', 'setup-github-machine');
      const select = document.createElement('select');
      select.id = 'setup-github-machine';
      select.className = 'setup-github-machine-select';
      select.setAttribute('data-github-control', 'machine');
      select.setAttribute('aria-label', 'Computer to manage GitHub accounts for');
      const options = Array.isArray(payload.machineOptions) ? payload.machineOptions : [];
      if (!options.length) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'Computer identity unavailable';
        select.appendChild(opt);
        select.disabled = true;
      }
      for (const option of options) {
        const node = document.createElement('option');
        node.value = option.instanceId;
        node.textContent = option.local ? (option.displayName || 'This computer') : (option.displayName || option.instanceId);
        select.appendChild(node);
      }
      if (payload.machineId) select.value = payload.machineId;
      select.onchange = () => { controller.dispatch('machine', context, select); };
      machineRow.appendChild(machineLabel);
      machineRow.appendChild(select);
      return machineRow;
    }

    // Existing native/Memda logins that can be ADOPTED without a fresh sign-in. Nothing is
    // auto-selected: each row is its own explicit Adopt action.
    function renderCandidates(context, payload) {
      const wrap = document.createDocumentFragment();
      const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
      if (!candidates.length) return wrap;
      const section = el(document, 'div', 'setup-github-candidates');
      section.appendChild(el(document, 'div', 'integration-desc', 'Existing GitHub logins on this computer'));
      for (const candidate of candidates) {
        const row = el(document, 'div', 'integration setup-github-candidate');
        const info = el(document, 'div', 'integration-info');
        const body = el(document, 'div', 'google-account-body');
        const heading = el(document, 'div', 'google-account-heading');
        heading.appendChild(el(document, 'div', 'integration-name', candidate.login || 'unknown login'));
        const badges = el(document, 'div', 'google-account-badges');
        badges.appendChild(pill(document, candidate.host || 'github.com', 'info'));
        badges.appendChild(pill(document, candidate.source === 'managed' ? 'Memda profile' : 'Native profile', 'neutral'));
        heading.appendChild(badges);
        body.appendChild(heading);
        info.appendChild(body);
        row.appendChild(info);
        const adoptBtn = el(document, 'button', 'setup-btn setup-btn-secondary', 'Adopt');
        adoptBtn.type = 'button';
        adoptBtn.setAttribute('data-github-control', 'adopt');
        adoptBtn.disabled = !mutationReady(payload);
        adoptBtn.onclick = () => controller.dispatch('adopt', context, adoptBtn, candidate);
        row.appendChild(adoptBtn);
        section.appendChild(row);
      }
      wrap.appendChild(section);
      return wrap;
    }

    // Sign-in instructions are VOLATILE: server text only, bounded, rendered as text (never parsed
    // as HTML), links restricted to the allowlisted device-login URL the lifetime already filtered.
    function renderPrompt(context, payload) {
      const promptEl = el(document, 'div', 'setup-github-prompt');
      promptEl.id = 'setup-github-prompt';
      promptEl.setAttribute('role', 'status');
      if (payload.promptUnavailable) {
        promptEl.appendChild(el(document, 'div', null,
          'Sign-in instructions are no longer available; cancel and reconnect on this computer.'));
      }
      if (payload.prompt) {
        const pre = document.createElement('pre');
        pre.className = 'setup-github-prompt-text';
        pre.style.whiteSpace = 'pre-wrap';
        pre.style.overflowWrap = 'anywhere';
        pre.style.maxHeight = '260px';
        pre.style.overflow = 'auto';
        pre.textContent = payload.prompt.text;
        promptEl.appendChild(pre);
        if (payload.prompt.truncated) {
          promptEl.appendChild(el(document, 'div', 'integration-desc', 'Instructions truncated for display.'));
        }
        for (const href of (Array.isArray(payload.prompt.links) ? payload.prompt.links : [])) {
          const link = document.createElement('a');
          link.href = href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = href;
          promptEl.appendChild(link);
        }
      }
      if (payload.prompt || payload.promptUnavailable) {
        const cancelBtn = el(document, 'button', 'setup-btn setup-btn-secondary', 'Cancel sign-in');
        cancelBtn.type = 'button';
        cancelBtn.setAttribute('data-github-control', 'cancel-flow');
        cancelBtn.disabled = !(lifetime && typeof lifetime.cancelOwnedFlow === 'function');
        cancelBtn.onclick = () => controller.dispatch('cancel-flow', context, cancelBtn);
        promptEl.appendChild(cancelBtn);
      }
      return promptEl;
    }

    // ── lifetime ──────────────────────────────────────────────────────────────
    const lifetime = deps.lifetime || (lifetimeApi && typeof lifetimeApi.create === 'function'
      ? lifetimeApi.create({
        getAccess: deps.getAccess,
        getToken: deps.getToken,
        fetch: deps.fetch,
        AbortController: deps.AbortController,
        setTimeout: deps.setTimeout,
        clearTimeout: deps.clearTimeout,
        now: deps.now,
        confirm: deps.confirm,
        setupToast: deps.setupToast,
        onAccessLost: deps.onAccessLost,
        onActionError: deps.onActionError,
        renderAccounts,
        clearView,
      })
      : null);

    const controller = {
      lifetime,
      load(parent) {
        if (!lifetime) return Promise.resolve(null);
        return Promise.resolve(lifetime.load(parent)).catch(() => {
          reportViewFailure(deps);
          return null;
        });
      },
      refresh(parent) {
        if (!lifetime) return Promise.resolve(null);
        return Promise.resolve(lifetime.refresh(parent)).catch(() => {
          reportViewFailure(deps);
          return null;
        });
      },
      selectMachine(instanceId, parent) {
        if (!lifetime) return Promise.resolve(null);
        return Promise.resolve(lifetime.selectMachine(parent || null, instanceId)).catch(() => {
          reportViewFailure(deps);
          return null;
        });
      },
      isCurrent(context) {
        return Boolean(lifetime && lifetime.isCurrent(context));
      },
      dispatch(kind, context, node, input) {
        if (!lifetime) return null;
        if (!lifetime.controlCurrent(context, node)) return null;   // detached / stale control
        switch (kind) {
          case 'machine': return node ? lifetime.selectMachine(context, node.value) : null;
          case 'refresh': return controller.refresh(context);
          case 'connect': return lifetime.connect(context);
          case 'adopt': return input
            ? lifetime.adopt(context, { nativeProfileId: input.nativeProfileId, login: input.login })
            : null;
          case 'reconnect': return input ? lifetime.reconnect(context, input.accountId) : null;
          case 'check': return input ? lifetime.check(context, input.accountId) : null;
          case 'disconnect': return input ? lifetime.disconnect(context, input.accountId) : null;
          case 'make-default': return input ? lifetime.makeMachineDefault(context, input.accountId) : null;
          case 'set-project-default': {
            const view = context.owner && context.owner.view;
            const keyInput = view && view.projectInput;
            const accountInput = view && view.projectAccount;
            if (!keyInput) return null;
            const accountId = accountInput ? accountInput.value : null;
            if (!accountId) return null;
            return lifetime.setProjectDefault(context, keyInput.value, accountId);
          }
          case 'cancel-flow': return lifetime.cancelOwnedFlow(context);
          default: return null;
        }
      },
    };

    return controller;
  }

  // ── page bootstrap ───────────────────────────────────────────────────────
  // The Settings page calls this instead of building the adapter itself: setup.js stays a thin
  // composition call and this module owns the page wiring (patched fetch, AbortController, clock,
  // confirm) plus the once-per-page controller cache. Nothing runs at module load, and a missing
  // global, a null document or a failed init resolves to "no card" rather than an exception.
  let setupGlue = null;

  function loadConnectedAccounts(deps = {}) {
    const win = deps.window;
    if (!win || typeof win.document === 'undefined') return null;
    if (!setupGlue) {
      setupGlue = create({
        getAccess: () => win.CTMRootPrivateAccess,
        getToken: () => (typeof deps.getToken === 'function' ? deps.getToken() : null),
        fetch: function patchedFetch() { return win.fetch.apply(win, arguments); },
        AbortController: win.AbortController || (typeof AbortController === 'function' ? AbortController : null),
        document: win.document,
        setTimeout: (callback, delay) => win.setTimeout(callback, delay),
        clearTimeout: (timer) => win.clearTimeout(timer),
        now: () => Date.now(),
        confirm: (message) => (typeof win.confirm === 'function' ? win.confirm(message) === true : false),
        setupToast: (message, type) => (typeof deps.setupToast === 'function' ? deps.setupToast(message, type) : undefined),
      });
    }
    if (!setupGlue) return null;
    try {
      const pending = setupGlue.load(null);
      // The controller's own `load` already reports a rejection; this is the page bootstrap's
      // last-resort guard, and it resolves the same `null` as before while still reporting a FIXED
      // failure through the caller's own reporters.
      if (pending && typeof pending.catch === 'function') {
        pending.catch(() => {
          reportViewFailure(deps);
          return null;
        });
      }
    } catch { return null; }
    return setupGlue;
  }

  return Object.freeze({ create, loadConnectedAccounts, MOUNT_ID, COMMIT_IDENTITY_TEXT, CLI_INSTALL_URL });
});
