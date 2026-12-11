(function(root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaExternalInteraction = api;
}(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  var ACTIONS = ['approve', 'deny', 'take_control', 'hand_back', 'retry', 'paste', 'upload', 'cancel',
    'attach_external', 'revoke_external'];
  var STATES = ['requested', 'pending_origin_consent', 'agent_operating', 'waiting_user_auth',
    'user_operating_sensitive', 'auth_candidate', 'fallback', 'continuing', 'blocked', 'resolved',
    'cancelled', 'expired'];
  var TOP_FIELDS = ['contractVersion', 'interactionId', 'goalId', 'kind', 'source', 'origin', 'message',
    'status', 'state', 'pendingReason', 'version', 'deadlineAtMs', 'updatedAtMs', 'allowedActions', 'browser'];
  var BROWSER_FIELDS = ['mode', 'controlOwner', 'sensitive'];
  var MAX_PROTECTED_CONTENT_BYTES = 2 * 1024 * 1024;
  var PRIVACY_COPY = 'While you control it, Memda cannot see the page, screenshots, or what you type.';

  function exactFields(value, fields) {
    return Object.keys(value || {}).every(function(key) { return fields.indexOf(key) >= 0; });
  }

  function safeText(value, max) {
    var text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return text.length <= max ? text : '';
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !exactFields(raw, TOP_FIELDS)) return null;
    if (!raw.browser || typeof raw.browser !== 'object' || Array.isArray(raw.browser)
      || !exactFields(raw.browser, BROWSER_FIELDS)) return null;
    var interactionId = safeText(raw.interactionId, 200);
    var goalId = safeText(raw.goalId, 200);
    var kind = safeText(raw.kind, 60).toLowerCase();
    var status = safeText(raw.status, 60).toLowerCase();
    var state = safeText(raw.state || status, 60).toLowerCase();
    var actions = Array.isArray(raw.allowedActions) ? raw.allowedActions.map(String) : [];
    if (!interactionId || !goalId || Number(raw.contractVersion) !== 1 || !Number.isSafeInteger(Number(raw.version))
      || !['external_auth', 'pending_origin_consent', 'approval'].includes(kind)
      || (!STATES.includes(state) && !['waiting_approval'].includes(status))
      || actions.some(function(action) { return ACTIONS.indexOf(action) < 0; })) return null;
    var origin = safeText(raw.origin, 2048);
    if (origin) {
      try {
        var parsed = new URL(origin);
        if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) return null;
      } catch (_) { return null; }
    }
    if (['agent', 'user', 'none'].indexOf(String(raw.browser.controlOwner || 'none')) < 0
      || ['managed', 'external'].indexOf(String(raw.browser.mode || 'managed')) < 0) return null;
    return {
      contractVersion: 1,
      interactionId: interactionId,
      goalId: goalId,
      kind: kind,
      source: safeText(raw.source, 128),
      origin: origin,
      message: safeText(raw.message, 1000),
      status: status,
      state: state,
      pendingReason: safeText(raw.pendingReason, 160),
      version: Number(raw.version),
      deadlineAtMs: Math.max(0, Number(raw.deadlineAtMs) || 0),
      updatedAtMs: Math.max(0, Number(raw.updatedAtMs) || 0),
      allowedActions: actions.filter(function(action, index) { return actions.indexOf(action) === index; }),
      browser: {
        mode: String(raw.browser.mode || 'managed'),
        controlOwner: String(raw.browser.controlOwner || 'none'),
        sensitive: raw.browser.sensitive === true,
      },
    };
  }

  function presentation(raw) {
    var value = normalize(raw);
    if (!value) return null;
    var state = value.state;
    var result = {
      title: 'Finish signing in', label: 'Needs you', tone: 'needs-you',
      detail: value.message || 'Sign in in the protected browser to continue.', sensitive: false,
    };
    if ((value.status === 'cancelled' || state === 'cancelled') && value.kind === 'approval') return { ...result,
      title: 'Browser action cancelled', label: 'Cancelled', tone: 'neutral', detail: 'The action was not executed.' };
    if (value.status === 'cancelled' || state === 'cancelled') return { ...result,
      title: 'Authentication cancelled', label: 'Cancelled', tone: 'neutral', detail: 'Cancelled by you.' };
    if (value.status === 'expired' || state === 'expired') return { ...result,
      title: 'Authentication request expired', label: 'Expired', tone: 'blocked', detail: 'Retry to request access again.' };
    if (value.status === 'resolved') return { ...result,
      title: 'Continuing securely', label: 'Continuing', tone: 'continuing', detail: 'Resuming the exact interrupted operation.' };
    if (state === 'pending_origin_consent' || value.kind === 'pending_origin_consent') return { ...result,
      title: 'Approve browser access', label: 'Needs your approval', tone: 'approval',
      detail: value.origin ? 'Allow Memda to access ' + value.origin + '.' : 'Review this browser access request.' };
    if (value.kind === 'approval') return { ...result,
      title: 'Approve browser action', label: 'Needs your approval', tone: 'approval',
      detail: value.message || 'Review the exact consequential browser action.' };
    if (state === 'user_operating_sensitive') return { ...result,
      title: 'You have browser control', label: 'Memda paused', tone: 'sensitive', sensitive: true,
      detail: PRIVACY_COPY };
    if (state === 'auth_candidate') return { ...result,
      title: 'Checking sign-in', label: 'Continuing', tone: 'continuing', detail: 'Validating this page before Memda resumes.' };
    if (state === 'agent_operating' || state === 'continuing') return { ...result,
      title: 'Continuing securely', label: 'Continuing', tone: 'continuing', detail: 'Resuming the exact interrupted operation.' };
    if (state === 'fallback') return { ...result, title: 'Use another way to continue',
      detail: value.message || 'Paste text or upload a file to continue.' };
    if (state === 'blocked') return { ...result, title: 'Access is blocked', label: 'Blocked', tone: 'blocked',
      detail: value.message || 'External access is unavailable.' };
    return result;
  }

  var ACTION_LABELS = {
    approve: 'Approve access', deny: 'Deny action', take_control: 'Take browser control', hand_back: 'I’m signed in — hand back',
    retry: 'Retry', paste: 'Paste text', upload: 'Upload file', cancel: 'Cancel run',
    attach_external: 'Attach one browser tab', revoke_external: 'Revoke attached tab',
  };

  function actionModel(raw) {
    var value = normalize(raw);
    if (!value || ['resolved', 'cancelled', 'expired'].includes(value.status)) return [];
    var permitted = value.allowedActions.slice();
    var state = value.state;
    if (state === 'pending_origin_consent') permitted = permitted.filter(function(action) {
      return action === 'approve' || action === 'cancel';
    });
    if (value.kind === 'approval') permitted = permitted.filter(function(action) {
      return action === 'approve' || action === 'deny' || action === 'cancel';
    });
    if (state === 'user_operating_sensitive') permitted = permitted.filter(function(action) {
      return ['hand_back', 'paste', 'upload', 'cancel', 'revoke_external'].includes(action);
    });
    if (state !== 'user_operating_sensitive') permitted = permitted.filter(function(action) {
      return action !== 'hand_back';
    });
    return permitted.map(function(action) { return {
      action: action, label: value.kind === 'approval' && action === 'approve' ? 'Approve action' : ACTION_LABELS[action],
      primary: action === 'approve' || action === 'take_control' || action === 'hand_back',
      danger: action === 'cancel' || action === 'deny',
    }; });
  }

  function hostName(origin) {
    try { return new URL(origin).hostname; } catch (_) { return ''; }
  }

  function openPasteEditor(root, options) {
    options = options || {};
    var doc = root && root.ownerDocument;
    if (!doc) return null;
    var existing = root.querySelector('.memda-external-interaction-fallback');
    if (existing) { existing.querySelector('textarea')?.focus(); return existing; }
    var form = doc.createElement('form');
    form.className = 'memda-external-interaction-fallback';
    var label = doc.createElement('label');
    label.textContent = 'Paste the requested source text';
    var input = doc.createElement('textarea');
    input.required = true; input.rows = 5; input.autocomplete = 'off';
    label.appendChild(input); form.appendChild(label);
    var privacy = doc.createElement('span');
    privacy.className = 'memda-external-interaction-privacy';
    privacy.id = 'memda-external-paste-' + String(root.dataset.interactionId || 'request').replace(/[^a-zA-Z0-9_-]/g, '-');
    privacy.textContent = 'Sent only to this waiting goal and stored with protected input encryption.';
    input.setAttribute('aria-describedby', privacy.id); form.appendChild(privacy);
    var submit = doc.createElement('button'); submit.type = 'submit'; submit.textContent = 'Use pasted text';
    var cancel = doc.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel';
    form.appendChild(submit); form.appendChild(cancel);
    function dismiss() { form.remove(); if (options.restoreControl?.isConnected) options.restoreControl.focus(); }
    cancel.addEventListener('click', dismiss);
    form.addEventListener('keydown', function(event) { if (event.key === 'Escape') { event.preventDefault(); dismiss(); } });
    var submitting = false;
    form.addEventListener('submit', async function(event) {
      event.preventDefault(); if (!input.value.trim()) return;
      if (submitting) return;
      submitting = true; form.setAttribute('aria-busy', 'true'); submit.disabled = true; cancel.disabled = true;
      var succeeded = false;
      try { succeeded = typeof options.onSubmit === 'function' && await options.onSubmit(input.value, submit) !== false; }
      catch (_) { succeeded = false; }
      if (!succeeded && form.isConnected) {
        submitting = false; form.setAttribute('aria-busy', 'false'); submit.disabled = false; cancel.disabled = false; input.focus();
      }
    });
    root.appendChild(form); input.focus(); return form;
  }

  function openCancelConfirmation(root, options) {
    options = options || {};
    var doc = root && root.ownerDocument;
    if (!doc) return null;
    var existing = root.querySelector('.memda-external-interaction-confirm');
    if (existing) { existing.querySelector('button')?.focus(); return existing; }
    var group = doc.createElement('div'); group.className = 'memda-external-interaction-confirm'; group.setAttribute('role', 'group');
    var label = doc.createElement('strong'); label.id = 'memda-cancel-confirm-' + String(root.dataset.interactionId || 'request').replace(/[^a-zA-Z0-9_-]/g, '-');
    label.textContent = 'Cancel this run? This stops the waiting goal.'; group.setAttribute('aria-labelledby', label.id); group.appendChild(label);
    var confirm = doc.createElement('button'); confirm.type = 'button'; confirm.className = 'memda-external-interaction-action danger'; confirm.textContent = 'Yes, cancel run';
    var keep = doc.createElement('button'); keep.type = 'button'; keep.className = 'memda-external-interaction-action'; keep.textContent = 'Keep waiting';
    function dismiss() { group.remove(); if (options.restoreControl?.isConnected) options.restoreControl.focus(); }
    keep.addEventListener('click', dismiss);
    group.addEventListener('keydown', function(event) { if (event.key === 'Escape') { event.preventDefault(); dismiss(); } });
    confirm.addEventListener('click', async function() {
      group.setAttribute('aria-busy', 'true'); confirm.disabled = true; keep.disabled = true; confirm.textContent = 'Cancelling…';
      var success = typeof options.onConfirm === 'function' ? await options.onConfirm(confirm) : false;
      if (!success && group.isConnected) {
        group.setAttribute('aria-busy', 'false'); confirm.disabled = false; keep.disabled = false;
        confirm.textContent = 'Yes, cancel run'; confirm.focus();
      }
    });
    group.appendChild(confirm); group.appendChild(keep); root.appendChild(group); confirm.focus(); return group;
  }

  function openTextFilePicker(root, options) {
    options = options || {};
    var doc = root && root.ownerDocument;
    if (!doc) return null;
    var input = doc.createElement('input'); input.type = 'file'; input.hidden = true;
    input.accept = options.accept || '.txt,.md,.html,.htm,.csv,.json,text/plain,text/markdown,text/html,text/csv,application/json';
    var cleaned = false;
    function cleanup() {
      if (cleaned) return; cleaned = true; input.remove();
      if (options.restoreControl?.isConnected) options.restoreControl.focus();
    }
    input.addEventListener('cancel', cleanup);
    input.addEventListener('change', async function() {
      var file = input.files && input.files[0];
      if (!file) { cleanup(); return; }
      try { if (typeof options.onFile === 'function') await options.onFile(file); }
      finally { cleanup(); }
    });
    root.appendChild(input); input.click(); return input;
  }

  function render(raw, options) {
    options = options || {};
    var value = normalize(raw);
    var view = presentation(value);
    var doc = options.document || (typeof document !== 'undefined' ? document : null);
    if (!value || !view || !doc) return null;
    var compact = options.compact === true;
    var root = doc.createElement(compact ? 'div' : 'section');
    root.className = 'memda-external-interaction ' + (compact ? 'is-compact ' : '') + 'tone-' + view.tone;
    root.dataset.interactionId = value.interactionId;
    root.dataset.interactionVersion = String(value.version);
    root.dataset.interactionState = value.state;
    root.tabIndex = -1;
    var safeId = value.interactionId.replace(/[^a-zA-Z0-9_-]/g, '-');
    var idPrefix = 'memda-interaction-' + safeId + (compact ? '-compact' : '-full');
    root.setAttribute('aria-labelledby', idPrefix + '-title');
    root.setAttribute('aria-describedby', idPrefix + '-description');

    var status = doc.createElement('div');
    status.className = 'memda-external-interaction-status';
    var title = doc.createElement(compact ? 'span' : 'h3');
    title.className = 'memda-external-interaction-title';
    title.id = idPrefix + '-title';
    title.textContent = compact ? view.label : view.title;
    status.appendChild(title);
    var badge = doc.createElement('span');
    badge.className = 'memda-external-interaction-badge';
    badge.textContent = view.sensitive ? 'Private control' : (view.label || 'Needs you');
    status.appendChild(badge);
    root.appendChild(status);

    if (!compact) {
      var detail = doc.createElement('p');
      detail.className = 'memda-external-interaction-detail';
      detail.id = idPrefix + '-description';
      detail.textContent = view.detail;
      detail.setAttribute('role', 'status');
      detail.setAttribute('aria-live', 'polite');
      detail.setAttribute('aria-atomic', 'true');
      root.appendChild(detail);
      var facts = doc.createElement('p');
      facts.className = 'memda-external-interaction-facts';
      var origin = hostName(value.origin);
      facts.textContent = (origin ? 'Approved site · ' + origin + '  ·  ' : '') + 'CTM secure browser';
      root.appendChild(facts);
      if (view.sensitive) {
        var shield = doc.createElement('div');
        shield.className = 'memda-external-interaction-shield';
        shield.setAttribute('role', 'note');
        shield.textContent = 'Capture is off. Memda cannot inspect or operate this page while you have control.';
        root.appendChild(shield);
      }
    } else {
      var compactDescription = doc.createElement('span');
      compactDescription.id = idPrefix + '-description';
      compactDescription.className = 'memda-visually-hidden';
      compactDescription.textContent = view.sensitive ? 'Private browser control is active.' : view.detail;
      root.appendChild(compactDescription);
    }

    var actions = actionModel(value);
    if (actions.length) {
      var actionRow = doc.createElement('div');
      actionRow.className = 'memda-external-interaction-actions';
      var primary = compact ? actions.find(function(item) { return item.primary; }) || actions[0] : null;
      var visibleActions = compact ? (primary ? [primary] : []) : actions;
      visibleActions.forEach(function(item) {
        var button = doc.createElement('button');
        button.type = 'button';
        button.className = 'memda-external-interaction-action' + (item.primary ? ' primary' : '')
          + (item.danger ? ' danger' : '');
        button.dataset.action = item.action;
        button.textContent = compact && item.action === 'take_control' ? 'Take control' : item.label;
        button.addEventListener('click', function() {
          if (typeof options.onAction === 'function') options.onAction(item.action, button, value, root);
        });
        actionRow.appendChild(button);
      });
      if (compact) {
        var secondary = actions.filter(function(item) { return !primary || item.action !== primary.action; });
        if (secondary.length) {
          var more = doc.createElement('details');
          more.className = 'memda-external-interaction-more';
          var summary = doc.createElement('summary');
          summary.textContent = 'More options';
          summary.setAttribute('aria-label', 'More external browser options');
          more.appendChild(summary);
          var menu = doc.createElement('div');
          menu.className = 'memda-external-interaction-more-menu';
          secondary.forEach(function(item) {
            var button = doc.createElement('button');
            button.type = 'button';
            button.className = 'memda-external-interaction-action' + (item.danger ? ' danger' : '');
            button.dataset.action = item.action;
            button.textContent = item.label;
            button.addEventListener('click', function() {
              more.open = false;
              if (typeof options.onAction === 'function') options.onAction(item.action, button, value, root);
            });
            menu.appendChild(button);
          });
          more.appendChild(menu);
          actionRow.appendChild(more);
        }
      }
      root.appendChild(actionRow);
    }
    return root;
  }

  function createClient(options) {
    options = options || {};
    var fetchImpl = options.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    var sessionId = String(options.sessionId || '');
    var token = String(options.token || '');
    var randomId = options.randomId || function() {
      return globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
        ? globalThis.crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);
    };
    var delays = Array.isArray(options.retryDelays) ? options.retryDelays : [0, 250];
    var wait = options.wait || function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };
    var listeners = [];
    var channel = options.channel || (typeof BroadcastChannel === 'function'
      ? new BroadcastChannel('ctm-external-interaction:' + sessionId) : null);

    function emit(value) { listeners.slice().forEach(function(listener) { listener(value); }); }
    function publish(raw) {
      var value = normalize(raw);
      if (!value) return false;
      if (channel) channel.postMessage({ type: 'interaction-projection', sessionId: sessionId, interaction: value });
      return true;
    }
    if (channel && typeof channel.addEventListener === 'function') channel.addEventListener('message', function(event) {
      var data = event && event.data;
      if (!data || data.type !== 'interaction-projection' || data.sessionId !== sessionId) return;
      var value = normalize(data.interaction);
      if (value) emit(value);
    });

    async function action(raw, name, payload) {
      var value = normalize(raw);
      if (!value || value.allowedActions.indexOf(name) < 0) throw new Error('This action is no longer available.');
      if (['paste', 'upload'].includes(name)) {
        var bytes = typeof TextEncoder === 'function'
          ? new TextEncoder().encode(String(payload && payload.text || '')).byteLength
          : unescape(encodeURIComponent(String(payload && payload.text || ''))).length;
        if (bytes > MAX_PROTECTED_CONTENT_BYTES) {
          throw new Error('Protected content must be 2 MiB or smaller. Choose a smaller file or paste less text.');
        }
      }
      var idempotencyKey = 'ui:' + name + ':' + value.interactionId + ':v' + value.version + ':' + randomId();
      var body = { action: name, expectedVersion: value.version, idempotencyKey: idempotencyKey, ...(payload || {}) };
      var lastError;
      for (var attempt = 0; attempt < delays.length; attempt += 1) {
        if (delays[attempt]) await wait(delays[attempt]);
        try {
          var response = await fetchImpl('/api/memda/coding/interactions/' + encodeURIComponent(value.interactionId) + '/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token,
              'X-CTM-Session-Id': sessionId },
            body: JSON.stringify(body),
          });
          var data = await response.json().catch(function() { return {}; });
          var current = normalize(data.interaction || (data.current && data.current.interaction));
          if (current) {
            publish(current);
            emit(current);
          }
          if (response.ok) return { interaction: current, conflict: false };
          if (response.status === 409 && current) return { interaction: current, conflict: true,
            message: 'This request changed in another tab. Showing the current state.' };
          var error = new Error(data.error || data.message || 'The action could not be completed.');
          error.status = response.status;
          throw error;
        } catch (error) {
          lastError = error;
          if (error && Number(error.status) < 500) throw error;
          if (attempt + 1 >= delays.length) throw error;
        }
      }
      throw lastError;
    }

    async function hydrate(interactionId) {
      var cleanId = safeText(interactionId, 200);
      if (!cleanId) throw new Error('This interaction is no longer available.');
      var response = await fetchImpl('/api/memda/coding/interactions/' + encodeURIComponent(cleanId), {
        headers: { 'Authorization': 'Bearer ' + token, 'X-CTM-Session-Id': sessionId },
      });
      var data = await response.json().catch(function() { return {}; });
      var current = normalize(data.interaction);
      if (!response.ok || !current) throw new Error(data.error || 'This interaction could not be refreshed.');
      publish(current); emit(current); return current;
    }

    return {
      action: action,
      hydrate: hydrate,
      publish: publish,
      subscribe: function(listener) { listeners.push(listener); return function() {
        listeners = listeners.filter(function(item) { return item !== listener; });
      }; },
      close: function() { if (channel && typeof channel.close === 'function') channel.close(); listeners = []; },
    };
  }

  return Object.freeze({ normalize: normalize, presentation: presentation, actionModel: actionModel,
    render: render, createClient: createClient, PRIVACY_COPY: PRIVACY_COPY,
    MAX_PROTECTED_CONTENT_BYTES: MAX_PROTECTED_CONTENT_BYTES, openPasteEditor: openPasteEditor,
    openCancelConfirmation: openCancelConfirmation, openTextFilePicker: openTextFilePicker });
}));
