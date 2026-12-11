'use strict';
// Memda Connections view.
//
// Three sections, in this order, over three routes:
//   1. Accounts      — GET /connections (one card per kind: slack/gmail/calendar),
//                      POST /connections/:kind/probe ("Check now"),
//                      POST /connections/slack/reconnect (Slack's in-app OAuth).
//   2. MCP gateway   — the `mcp_gateway` row of the same GET, plus the gateway's
//                      own live `/_status` server table (`mcp_gateway.servers`).
//   3. Policies      — GET/POST /policies and DELETE /policies/:id.
//
// This is a NATIVE shell view (not a legacy view adapter): it takes its transport
// from `ctx.api`, aborts on `ctx.signal`, and drops every stale write on
// `ctx.isCurrent()`, exactly like views/jobs.js and views/inbox.js. It replaces
// the deleted legacy MCP tab, whose scan machinery the shared MCP gateway made
// redundant.
//
// UMD wrapper mirrors public/js/memda/views/jobs.js: browser global
// (`window.MemdaConnectionsView`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaConnectionsView = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var ACCOUNT_KINDS = ['slack', 'gmail', 'calendar'];
  var KIND_TITLES = { slack: 'Slack', gmail: 'Gmail', calendar: 'Calendar', mcp_gateway: 'MCP gateway' };
  // Server-side vocabulary lives in brain/connection-store.js; an unknown value
  // renders as 'unknown' rather than being dropped.
  var STATE_LABELS = {
    ok: 'ok',
    degraded: 'degraded',
    reconnect_required: 'reconnect required',
    disabled: 'disabled',
    unknown: 'unknown',
  };
  var EXPIRY_CHOICES = [
    { value: 'never', label: 'never', days: 0 },
    { value: '1d', label: '1 day', days: 1 },
    { value: '7d', label: '7 days', days: 7 },
    { value: '30d', label: '30 days', days: 30 },
  ];
  var DAY_MS = 24 * 60 * 60 * 1000;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function absoluteTime(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    return new Date(n).toLocaleString();
  }

  function relativeFrom(ms, nowMs) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    var diff = (nowMs == null ? Date.now() : nowMs) - n;
    var future = diff < 0;
    var abs = Math.abs(diff);
    var minutes = Math.floor(abs / 60000);
    var text;
    if (minutes < 1) text = 'less than a minute';
    else if (minutes < 60) text = minutes + 'm';
    else {
      var hours = Math.floor(minutes / 60);
      if (hours < 24) text = hours + 'h';
      else text = Math.floor(hours / 24) + 'd';
    }
    return future ? 'in ' + text : text + ' ago';
  }

  function stateLabel(state) {
    return STATE_LABELS[state] || 'unknown';
  }

  // The gateway's own vocabulary is not the connection record's: `cold` means
  // "no child is warm right now", which is the steady state for a shared server
  // nobody is calling — an idle fact, never an error.
  function gatewayStateLabel(state) {
    var value = state == null || state === '' ? 'unknown' : String(state);
    if (value === 'cold') return 'idle';
    return value;
  }

  function isErrorState(state) {
    return state === 'degraded' || state === 'reconnect_required';
  }

  function mount(container, ctx) {
    var api = ctx.api;
    var unmounted = false;
    var requestSeq = 0;
    var connections = [];
    // Server-supplied vocabularies (GET /policies, from brain/policy-store.js);
    // the selects stay empty until the first GET lands — no client copy to drift.
    var capabilities = [];
    var decisions = [];

    var root = el('div', 'md-connections');
    var header = el('div', 'md-connections-header');
    header.appendChild(el('h2', 'md-connections-title', 'Connections'));
    var viewError = el('div', 'md-connections-error');
    viewError.hidden = true;

    var accountsSection = el('section', 'md-connections-section md-connections-accounts');
    accountsSection.appendChild(el('h3', 'md-connections-section-title', 'Accounts'));
    var accountCards = el('div', 'md-connections-cards');
    accountsSection.appendChild(accountCards);

    var gatewaySection = el('section', 'md-connections-section md-connections-gateway');
    gatewaySection.appendChild(el('h3', 'md-connections-section-title', 'MCP gateway'));
    var gatewayCards = el('div', 'md-connections-cards');
    var gatewayUnavailable = el('div', 'md-connections-gateway-unavailable', 'Gateway status unavailable');
    gatewayUnavailable.hidden = true;
    var gatewayTable = el('table', 'md-connections-table md-connections-servers');
    var gatewayHead = el('thead', 'md-connections-servers-head');
    var gatewayHeadRow = el('tr', 'md-connections-servers-row');
    ['Name', 'State', 'Class', 'Tool calls', 'Last error'].forEach(function(label) {
      gatewayHeadRow.appendChild(el('th', 'md-connections-servers-th', label));
    });
    gatewayHead.appendChild(gatewayHeadRow);
    gatewayTable.appendChild(gatewayHead);
    var gatewayBody = el('tbody', 'md-connections-servers-body');
    gatewayTable.appendChild(gatewayBody);
    gatewaySection.appendChild(gatewayCards);
    gatewaySection.appendChild(gatewayUnavailable);
    gatewaySection.appendChild(gatewayTable);

    var policiesSection = el('section', 'md-connections-section md-connections-policies');
    policiesSection.appendChild(el('h3', 'md-connections-section-title', 'Policies'));
    var policiesTable = el('table', 'md-connections-table md-connections-policies-table');
    var policiesHead = el('thead', 'md-connections-policies-head');
    var policiesHeadRow = el('tr', 'md-connections-policies-row');
    ['Capability', 'Target', 'Decision', 'Note', 'Expires', ''].forEach(function(label) {
      policiesHeadRow.appendChild(el('th', 'md-connections-policies-th', label));
    });
    policiesHead.appendChild(policiesHeadRow);
    policiesTable.appendChild(policiesHead);
    var policiesBody = el('tbody', 'md-connections-policies-body');
    policiesTable.appendChild(policiesBody);
    var policiesEmpty = el('div', 'md-connections-policies-empty', 'No policies yet.');
    policiesEmpty.hidden = true;

    var form = buildForm();

    policiesSection.appendChild(policiesTable);
    policiesSection.appendChild(policiesEmpty);
    policiesSection.appendChild(form.root);

    root.appendChild(header);
    root.appendChild(viewError);
    root.appendChild(accountsSection);
    root.appendChild(gatewaySection);
    root.appendChild(policiesSection);
    container.appendChild(root);

    function guard() {
      return !unmounted && ctx.isCurrent();
    }

    function showViewError(message) {
      viewError.textContent = message;
      viewError.hidden = false;
    }

    function clearViewError() {
      viewError.hidden = true;
      viewError.textContent = '';
    }

    // ── Accounts + gateway cards ──

    function detailFacts(row) {
      var detail = (row && row.detail) || {};
      var facts = [];
      if (row && row.kind === 'slack') {
        if (detail.team_id) facts.push('team ' + detail.team_id);
        if (detail.user_id) facts.push('user ' + detail.user_id);
        var expires = absoluteTime(detail.expires_at_ms);
        if (expires) facts.push('token expires ' + expires);
      } else if (row && row.kind === 'calendar') {
        if (Number(detail.accounts) > 0) facts.push(Number(detail.accounts) + ' account' + (Number(detail.accounts) === 1 ? '' : 's'));
        if (detail.source === 'macos') facts.push('macOS');
      } else if (row && row.kind === 'gmail') {
        if (Number(detail.accounts) > 0) facts.push(Number(detail.accounts) + ' account' + (Number(detail.accounts) === 1 ? '' : 's'));
      } else if (row && row.kind === 'mcp_gateway') {
        if (Number(detail.servers) >= 0) facts.push(Number(detail.servers) + ' server' + (Number(detail.servers) === 1 ? '' : 's'));
        var port = Number(detail.port);
        if (isFinite(port) && port > 0) facts.push('port ' + port);
      }
      return facts;
    }

    function renderCard(row, opts) {
      var options = opts || {};
      var state = row && row.state ? String(row.state) : 'unknown';
      var card = el('div', 'md-connections-card');
      card.dataset.memdaConnectionKind = (row && row.kind) || '';
      card.dataset.state = state;

      var top = el('div', 'md-connections-card-top');
      top.appendChild(el('span', 'md-connections-card-name', (row && row.kind ? KIND_TITLES[row.kind] : '') || (row && row.kind) || ''));
      var chip = el('span', 'md-connections-chip md-connections-chip--' + state, stateLabel(state));
      chip.dataset.memdaConnectionState = state;
      top.appendChild(chip);
      top.appendChild(el('span', 'md-connections-last-ok', row && row.last_ok_at_ms
        ? 'last ok ' + relativeFrom(row.last_ok_at_ms)
        : 'last ok never'));

      var actions = el('div', 'md-connections-card-actions');
      var check = el('button', 'md-connections-probe', 'Check now');
      check.type = 'button';
      check.dataset.memdaConnectionsAction = 'probe';
      var note = el('div', 'md-connections-card-note');
      note.hidden = true;
      var noteText = el('span', 'md-connections-card-note-text');
      note.appendChild(noteText);
      check.onclick = function() {
        if (check.disabled) return;
        check.disabled = true;
        clearRowError(card);
        api.post('/connections/' + encodeURIComponent(row.kind) + '/probe', {}, { signal: ctx.signal })
          .then(function(updated) {
            if (!guard()) return;
            check.disabled = false;
            replaceCard(card, updated, options);
          })
          .catch(function(error) {
            if (!guard()) return;
            check.disabled = false;
            showRowError(card, (error && error.message) || 'Could not check this connection.');
          });
      };
      actions.appendChild(check);

      if (options.reconnect === 'post') {
        var reconnect = el('button', 'md-connections-reconnect', 'Reconnect');
        reconnect.type = 'button';
        reconnect.dataset.memdaConnectionsAction = 'reconnect';
        reconnect.onclick = function() {
          if (reconnect.disabled) return;
          reconnect.disabled = true;
          api.post('/connections/' + encodeURIComponent(row.kind) + '/reconnect', {}, { signal: ctx.signal })
            .then(function() {
              if (!guard()) return;
              reconnect.hidden = true;
              noteText.textContent = 'Finish signing in in your browser';
              note.hidden = false;
              var done = el('button', 'md-connections-reconnect-done', 'Done');
              done.type = 'button';
              done.dataset.memdaConnectionsAction = 'reconnect-done';
              done.onclick = function() {
                if (done.disabled) return;
                done.disabled = true;
                api.post('/connections/' + encodeURIComponent(row.kind) + '/probe', {}, { signal: ctx.signal })
                  .then(function(updated) {
                    if (!guard()) return;
                    replaceCard(card, updated, options);
                  })
                  .catch(function(error) {
                    if (!guard()) return;
                    done.disabled = false;
                    showRowError(card, (error && error.message) || 'Could not check this connection.');
                  });
              };
              note.appendChild(done);
            })
            .catch(function(error) {
              if (!guard()) return;
              reconnect.disabled = false;
              showRowError(card, (error && error.message) || 'Could not start the sign-in flow.');
            });
        };
        actions.appendChild(reconnect);
      } else if (options.reconnect === 'link') {
        // Gmail/Calendar are configured on the setup page; the record links
        // there rather than inventing a second connect path on this surface.
        var link = el('a', 'md-connections-reconnect md-connections-reconnect-link', 'Reconnect');
        link.setAttribute('href', '/setup');
        link.dataset.memdaConnectionsAction = 'reconnect-link';
        actions.appendChild(link);
      }

      top.appendChild(actions);
      card.appendChild(top);

      var facts = detailFacts(row);
      if (facts.length) card.appendChild(el('div', 'md-connections-card-facts', facts.join(' · ')));
      if (row && row.last_error) card.appendChild(el('div', 'md-connections-card-last-error', String(row.last_error)));
      card.appendChild(note);
      // Appended up front (hidden) so its position is stable across re-renders;
      // showRowError() only reveals it.
      var rowError = el('div', 'md-connections-card-row-error');
      rowError.hidden = true;
      card.appendChild(rowError);
      return card;
    }

    function showRowError(card, message) {
      var rows = card.querySelectorAll ? card.querySelectorAll('.md-connections-card-row-error') : [];
      var line = rows.length ? rows[0] : el('div', 'md-connections-card-row-error');
      if (!rows.length) card.appendChild(line);
      line.textContent = message;
      line.hidden = false;
    }

    function clearRowError(card) {
      var rows = card.querySelectorAll ? card.querySelectorAll('.md-connections-card-row-error') : [];
      for (var i = 0; i < rows.length; i += 1) rows[i].hidden = true;
    }

    function replaceCard(card, row, opts) {
      if (!row || !row.kind) return;
      for (var i = 0; i < connections.length; i += 1) {
        if (connections[i].kind === row.kind) connections[i] = row;
      }
      var next = renderCard(row, opts);
      if (card.parentNode) {
        card.parentNode.insertBefore(next, card);
        card.parentNode.removeChild(card);
      } else if (row.kind === 'mcp_gateway') {
        gatewayCards.appendChild(next);
      } else {
        accountCards.appendChild(next);
      }
    }

    function renderCards() {
      while (accountCards.firstChild) accountCards.removeChild(accountCards.firstChild);
      while (gatewayCards.firstChild) gatewayCards.removeChild(gatewayCards.firstChild);
      for (var i = 0; i < ACCOUNT_KINDS.length; i += 1) {
        var kind = ACCOUNT_KINDS[i];
        var row = findConnection(kind);
        if (!row) continue;
        accountCards.appendChild(renderCard(row, { reconnect: kind === 'slack' ? 'post' : 'link' }));
      }
      var gateway = findConnection('mcp_gateway');
      if (gateway) gatewayCards.appendChild(renderCard(gateway, { reconnect: 'none' }));
    }

    function findConnection(kind) {
      for (var i = 0; i < connections.length; i += 1) {
        if (connections[i] && connections[i].kind === kind) return connections[i];
      }
      return null;
    }

    // ── Gateway server table ──

    function gatewayServerState(entry) {
      if (!entry) return null;
      if (entry.state) return entry.state;
      return entry.downstream && entry.downstream.state ? entry.downstream.state : null;
    }

    function renderGatewayServers(payload) {
      while (gatewayBody.firstChild) gatewayBody.removeChild(gatewayBody.firstChild);
      if (!payload || !payload.servers || typeof payload.servers !== 'object') {
        gatewayUnavailable.hidden = false;
        gatewayTable.hidden = true;
        return;
      }
      gatewayUnavailable.hidden = true;
      gatewayTable.hidden = false;
      var names = Object.keys(payload.servers);
      for (var i = 0; i < names.length; i += 1) {
        var entry = payload.servers[names[i]] || {};
        var downstream = entry.downstream || {};
        var row = el('tr', 'md-connections-server-row');
        row.dataset.serverName = names[i];
        var rawState = gatewayServerState(entry);
        row.dataset.state = rawState == null ? '' : String(rawState);
        row.appendChild(el('td', 'md-connections-server-name', names[i]));
        var stateCell = el('td', 'md-connections-server-state', gatewayStateLabel(rawState));
        // `cold` is an idle fact, not a failure: only a real error class is tinted.
        if (isErrorState(rawState)) stateCell.dataset.error = '1';
        row.appendChild(stateCell);
        row.appendChild(el('td', 'md-connections-server-class', entry.class || downstream.class || ''));
        var calls = entry.toolCalls != null ? entry.toolCalls : downstream.toolCalls;
        row.appendChild(el('td', 'md-connections-server-calls', calls == null ? '' : String(calls)));
        var lastError = entry.lastError || downstream.lastError || '';
        row.appendChild(el('td', 'md-connections-server-last-error', lastError));
        gatewayBody.appendChild(row);
      }
    }

    // ── Policies ──

    function isExpired(row, nowMs) {
      var expires = Number(row && row.expires_at_ms);
      if (!isFinite(expires) || expires <= 0) return false;
      return expires <= (nowMs == null ? Date.now() : nowMs);
    }

    // One row per policy, built in its own function scope. The builder is a
    // function — not a `for (var i ...)` loop — because the Delete handler
    // closes over `policy`/`row`/`del`: with `var` those bindings are shared by
    // every iteration, so every button would delete the LAST policy in the list
    // and remove the LAST row from the DOM.
    function buildPolicyRow(policy, nowMs) {
      var row = el('tr', 'md-connections-policy');
      row.dataset.policyId = policy.id;
      var expired = isExpired(policy, nowMs);
      row.dataset.expired = expired ? '1' : '0';
      if (expired) row.className = 'md-connections-policy md-connections-policy--expired';
      row.appendChild(el('td', 'md-connections-policy-capability', policy.capability));
      row.appendChild(el('td', 'md-connections-policy-target', policy.target_pattern));
      row.appendChild(el('td', 'md-connections-policy-decision', policy.decision));
      row.appendChild(el('td', 'md-connections-policy-note', policy.note || ''));
      var expires = absoluteTime(policy.expires_at_ms);
      row.appendChild(el('td', 'md-connections-policy-expires', expires || 'never'));
      var cell = el('td', 'md-connections-policy-actions');
      var del = el('button', 'md-connections-policy-delete', 'Delete');
      del.type = 'button';
      del.dataset.memdaConnectionsAction = 'delete-policy';
      del.onclick = function() {
        if (del.disabled) return;
        del.disabled = true;
        api.del('/policies/' + encodeURIComponent(policy.id), { signal: ctx.signal })
          .then(function() {
            if (!guard()) return;
            if (row.parentNode) row.parentNode.removeChild(row);
            policiesEmpty.hidden = policiesBody.children.length > 0;
          })
          .catch(function(error) {
            if (!guard()) return;
            del.disabled = false;
            form.showFormError((error && error.message) || 'Could not delete this policy.');
          });
      };
      cell.appendChild(del);
      row.appendChild(cell);
      return row;
    }

    function renderPolicies(rows) {
      var nowMs = Date.now();
      while (policiesBody.firstChild) policiesBody.removeChild(policiesBody.firstChild);
      policiesEmpty.hidden = rows.length > 0;
      for (var i = 0; i < rows.length; i += 1) {
        policiesBody.appendChild(buildPolicyRow(rows[i] || {}, nowMs));
      }
    }

    function fillSelect(select, values) {
      var previous = select.value;
      while (select.firstChild) select.removeChild(select.firstChild);
      for (var i = 0; i < values.length; i += 1) {
        var option = el('option', 'md-connections-form-option', String(values[i]));
        option.value = String(values[i]);
        select.appendChild(option);
      }
      // Keep the user's pick when it survives the new vocabulary; otherwise fall
      // to the first option, the way a real <select> resolves a stale value.
      if (values.indexOf(previous) !== -1) select.value = previous;
      else if (values.length) select.value = String(values[0]);
    }

    function applyVocabularies(payload) {
      var nextCapabilities = payload && Array.isArray(payload.capabilities) && payload.capabilities.length
        ? payload.capabilities : capabilities;
      var nextDecisions = payload && Array.isArray(payload.decisions) && payload.decisions.length
        ? payload.decisions : decisions;
      if (nextCapabilities.join(',') === capabilities.join(',')) capabilities = nextCapabilities;
      else { capabilities = nextCapabilities; fillSelect(form.capability, capabilities); }
      if (nextDecisions.join(',') === decisions.join(',')) decisions = nextDecisions;
      else { decisions = nextDecisions; fillSelect(form.decision, decisions); }
    }

    // ── Add-policy form ──

    function buildForm() {
      var formRoot = el('div', 'md-connections-form');
      var capability = el('select', 'md-connections-form-capability');
      fillSelect(capability, capabilities);
      var target = el('input', 'md-connections-form-target');
      target.type = 'text';
      target.value = '*';
      target.placeholder = '*';
      target.autocomplete = 'off';
      var decision = el('select', 'md-connections-form-decision');
      fillSelect(decision, decisions);
      var note = el('input', 'md-connections-form-note');
      note.type = 'text';
      note.value = '';
      note.placeholder = 'Note (optional)';
      note.autocomplete = 'off';
      var expires = el('select', 'md-connections-form-expires');
      for (var i = 0; i < EXPIRY_CHOICES.length; i += 1) {
        var option = el('option', 'md-connections-form-option', EXPIRY_CHOICES[i].label);
        option.value = EXPIRY_CHOICES[i].value;
        expires.appendChild(option);
      }
      expires.value = 'never';
      var submit = el('button', 'md-connections-form-submit', 'Add policy');
      submit.type = 'button';
      var formError = el('div', 'md-connections-form-error');
      formError.hidden = true;

      var fields = el('div', 'md-connections-form-fields');
      fields.appendChild(capability);
      fields.appendChild(target);
      fields.appendChild(decision);
      fields.appendChild(note);
      fields.appendChild(expires);
      fields.appendChild(submit);
      formRoot.appendChild(fields);
      formRoot.appendChild(formError);

      function showFormError(message) {
        formError.textContent = message;
        formError.hidden = false;
      }

      function buildBody() {
        var choice = null;
        for (var index = 0; index < EXPIRY_CHOICES.length; index += 1) {
          if (EXPIRY_CHOICES[index].value === expires.value) choice = EXPIRY_CHOICES[index];
        }
        return {
          capability: capability.value,
          target_pattern: target.value.trim() || '*',
          decision: decision.value,
          note: note.value.trim(),
          expires_at_ms: choice && choice.days > 0 ? Date.now() + choice.days * DAY_MS : null,
        };
      }

      submit.onclick = function() {
        if (submit.disabled) return;
        formError.hidden = true;
        formError.textContent = '';
        submit.disabled = true;
        api.post('/policies', buildBody(), { signal: ctx.signal })
          .then(function() {
            if (!guard()) return;
            submit.disabled = false;
            target.value = '*';
            note.value = '';
            expires.value = 'never';
            loadPolicies();
          })
          .catch(function(error) {
            if (!guard()) return;
            submit.disabled = false;
            // A 4xx carries the store's own `message`; show it, not a generic line.
            showFormError(((error && error.message) || 'Could not add this policy.').toString());
          });
      };

      return {
        root: formRoot,
        capability: capability,
        target: target,
        decision: decision,
        note: note,
        expires: expires,
        submit: submit,
        showFormError: showFormError,
      };
    }

    // ── Load ──

    function loadConnections() {
      requestSeq += 1;
      var seq = requestSeq;
      api.get('/connections', { signal: ctx.signal })
        .then(function(payload) {
          if (!guard() || seq !== requestSeq) return;
          clearViewError();
          connections = (payload && payload.connections) || [];
          renderCards();
          renderGatewayServers(payload && payload.mcp_gateway);
        })
        .catch(function(error) {
          if (!guard() || seq !== requestSeq) return;
          while (accountCards.firstChild) accountCards.removeChild(accountCards.firstChild);
          while (gatewayCards.firstChild) gatewayCards.removeChild(gatewayCards.firstChild);
          showViewError('Could not load connections: ' + ((error && error.message) || 'unknown error'));
        });
    }

    function loadPolicies() {
      api.get('/policies', { signal: ctx.signal })
        .then(function(payload) {
          if (!guard()) return;
          applyVocabularies(payload);
          renderPolicies((payload && payload.policies) || []);
        })
        .catch(function(error) {
          if (!guard()) return;
          renderPolicies([]);
          form.showFormError('Could not load policies: ' + ((error && error.message) || 'unknown error'));
        });
    }

    loadConnections();
    loadPolicies();

    return {
      unmount: function() {
        unmounted = true;
        requestSeq += 1;
      },
    };
  }

  return {
    id: 'connections',
    title: 'Connections',
    mount: mount,
  };
});
