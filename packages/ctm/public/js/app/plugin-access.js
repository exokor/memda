// public/js/app/plugin-access.js —
// the Access page draws one row per plugin-declared access method, from the `access` descriptors
// GET /api/setup/network returns (plugin-host api.access.registerMethod); core renders the row and
// calls the action routes the descriptor names.
//
// This is the renderer moved out of public/js/setup.js VERBATIM, because setup.js is
// size-frozen (packages/ctm/lint/file-size-freeze.json) and frozen files only shrink.
//
// setup.js is one IIFE, so the two things the moved code used to read from its closure arrive through
// `deps` instead — the module reads nothing else from the page:
//
//   window.PluginAccess.renderAccessMethods(d, {
//     onCardSummary: function(key, summaryEl) {...},   // the card's summary-click handler
//     formatBytes:   function(bytes) {...},            // setup.js's _formatTunnelBytes
//   })
//
// It is a plain classic script loaded right after js/app/phone-access.js in public/index.html and
// before /js/setup.js, so `window.PluginAccess` exists before setup.js's adapter calls it. Top-level
// statements are one IIFE; the single global it publishes is the frozen `window.PluginAccess`.
//
// Adds the action-descriptor contract the relay's Turn off / Turn on actions need:
// a fixed `body` of constants, `requiresRevision` (core merges the CURRENT integer revision last),
// and `visibleIf: { field: 'enabled', equals: <boolean> }` — one equality, never a predicate, never
// plugin JS. A revision-less row can be read but not mutated: the control asks for a fresh status
// instead of sending a write core would have to reject.

(function () {
  // The page's byte formatter, captured from the access-row render (see `_renderAccessMethods`).
  var _accessFormatBytes = null;

  // The row template's field slots are addressed by `data-field`, never by a class, so a
  // plugin-declared label can never collide with markup structure.
  function _accessField(root, name) {
    return root ? root.querySelector('[data-field="' + name + '"]') : null;
  }

  // The row's card as it lives on the page now (a re-render keeps the <details>, not its children).
  function _rowFor(row) {
    return document.querySelector('#setup-access-methods [data-row-key="'
      + String(row.pluginId || '') + ':' + String(row.id || '') + '"]');
  }

  // A revision is a safe NON-NEGATIVE integer or nothing — a float/fraction is never
  // rounded into one here, matching the host projector's contract.
  function _isInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  // Visibility is bounded to one equality on `enabled`. Anything else in the descriptor
  // (a predicate, a function, an unknown field) hides the action — the renderer never evaluates
  // plugin-supplied code. The pre-existing `visibleWhen` (a status state name) is unchanged.
  function _actionVisible(action, status) {
    if (!action) return false;
    if (action.visibleWhen && action.visibleWhen !== status.state) return false;
    var rule = action.visibleIf;
    if (!rule) return true;
    if (typeof rule !== 'object') return false;
    // EXACTLY the two bounded keys: an extra key (a predicate, a stray `fn`) is not a visibility rule
    // we understand, so the action is hidden rather than shown on a guess.
    var keys = Object.keys(rule);
    if (keys.length !== 2 || keys.indexOf('field') === -1 || keys.indexOf('equals') === -1) return false;
    if (rule.field !== 'enabled' || typeof rule.equals !== 'boolean') return false;
    return status.enabled === rule.equals;
  }

  // Merge the three layers in the declared order — fixed body constants, then the
  // editable fields, then the CURRENT integer revision when the action requires one. A name
  // claimed by two layers is a conflict and NOTHING is sent, so a descriptor can never quietly
  // overwrite the revision core is trying to serialize on. Returns { body } or { error }.
  function _mergeActionBody(action, values, status, opts) {
    var constants = (action && action.body && typeof action.body === 'object' && !Array.isArray(action.body)) ? action.body : {};
    var fields = (action && Array.isArray(action.fields)) ? action.fields : [];
    var body = {};
    Object.keys(constants).forEach(function (key) { body[key] = constants[key]; });
    var conflict = null;
    fields.forEach(function (field) {
      var name = String((field && field.name) || '');
      if (!name) return;
      if (Object.prototype.hasOwnProperty.call(constants, name)) conflict = conflict || ('field "' + name + '" is both a fixed value and editable');
      body[name] = (values && Object.prototype.hasOwnProperty.call(values, name)) ? values[name] : '';
    });
    if (action && action.requiresRevision) {
      if (Object.prototype.hasOwnProperty.call(constants, 'revision') || fields.some(function (f) { return String((f && f.name) || '') === 'revision'; })) {
        return { body: null, error: 'descriptor conflict: "revision" is supplied by the host' };
      }
      // A PREVIEW is a read: it carries the constants and the editable fields and nothing that could
      // mutate, so it neither needs nor claims the revision. The mutation path still requires it.
      var needsRevision = !(opts && opts.includeRevision === false);
      if (needsRevision && !_isInteger(status && status.revision)) {
        return { body: null, error: null, needsRevision: true };
      }
      if (needsRevision) body.revision = status.revision;
    }
    if (conflict) return { body: null, error: conflict };
    return { body: body, error: null };
  }

  var PREVIEW_METHODS = { POST: true, PUT: true, PATCH: true };

  // The action's preview route, as the host normalized it (`preview: { method, path }`).
  // The client re-checks the two things it can: the verb, and that the path is THIS origin's own
  // plugin mount — a descriptor can never make the page post somewhere else.
  function _actionPreview(action) {
    var preview = action && action.preview;
    if (!preview || typeof preview !== 'object') return null;
    var method = String(preview.method || '').toUpperCase();
    var path = String(preview.path || '');
    if (!PREVIEW_METHODS[method]) return null;
    if (path.indexOf('/api/plugins/') !== 0 || path.indexOf('//') === 0) return null;
    return { method: method, path: path };
  }

  /** Bounded, control-stripped display text: preview data is DATA, never markup. */
  function _boundedText(value, max) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    var text = String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
    return text.length > max ? text.slice(0, max) : text;
  }

  /**
   * The action+row facts a confirmation was based on. A poll may replace the element, the fields,
   * the routes, the constants or the revision, and a confirmation must not survive any of that: the
   * signature is compared before a preview is restored and again before a mutation is sent.
   */
  function _actionSignature(action, row) {
    var preview = _actionPreview(action);
    var fields = (action && Array.isArray(action.fields) ? action.fields : []).map(function(field) {
      return String((field && field.name) || '') + ':' + String((field && field.type) || 'text');
    });
    return JSON.stringify({
      id: String((action && action.id) || ''),
      method: String((action && action.method) || ''),
      path: String((action && action.path) || ''),
      preview: preview ? preview.method + ' ' + preview.path : '',
      body: (action && action.body) || {},
      requiresRevision: !!(action && action.requiresRevision),
      fields: fields,
      revision: _revisionOf(row),
    });
  }

  /** The form this card currently renders — a result for a replaced/disconnected form is discarded. */
  function _formIsCurrent(node, form) {
    return !!form && form.isConnected !== false && node.querySelector('[data-role="action-form"]') === form;
  }

  function _revisionOf(row) {
    return _isInteger(row && row.status && row.status.revision) ? row.status.revision : null;
  }

  function _inputValues(form) {
    var values = {};
    if (!form) return values;
    [].forEach.call(form.querySelectorAll('input'), function(input) { values[input.name] = input.value; });
    return values;
  }

  function _sameValues(a, b) {
    var keys = Object.keys(a || {});
    if (keys.length !== Object.keys(b || {}).length) return false;
    return keys.every(function(key) { return String(a[key]) === String(b[key]); });
  }

  /** Any edit invalidates what was previewed: the confirmation must never cover new input. */
  function _invalidatePreview(form, action) {
    if (!form || !form.__wp0Preview) return;
    form.__wp0Preview.confirmed = false;
    form.__wp0Preview.data = null;
    form.__wp0Preview.seq += 1; // an in-flight response for the old input is discarded
    var box = form.querySelector('[data-role="action-preview"]');
    if (box) { box.textContent = ''; box.hidden = true; }
    var submit = form.querySelector('[data-role="action-submit"]');
    if (submit && _actionPreview(action)) submit.textContent = 'Preview';
  }

  function _renderAccessMethods(d, deps) {
    var container = document.getElementById('setup-access-methods');
    var tpl = document.getElementById('setup-access-row-template');
    if (!container || !tpl) return;
    // The page's ONE byte formatter (setup.js's `_formatTunnelBytes`), remembered so the relay
    // cards below the rows print the same numbers as the rows themselves. Sticky: the rows render
    // from a poll that can start after the card mount, and the card module has no other way to reach
    // the formatter's closure.
    if (deps && typeof deps.formatBytes === 'function') _accessFormatBytes = deps.formatBytes;
    var order = function(row) { return row && isFinite(row.order) ? Number(row.order) : 100; };
    var rows = (d && Array.isArray(d.access)) ? d.access.slice() : [];
    rows.sort(function(a, b) { return order(a) - order(b) || String(a.id || '').localeCompare(String(b.id || '')); });
    // A re-render never opens or closes a card. A card already on the page is refreshed in
    // place (its content is swapped, the <details> element and its open state stay); new rows are
    // appended and rows no longer registered are removed.
    var existing = {};
    [].forEach.call(container.querySelectorAll('details[data-access-card]'), function(card) {
      existing[card.getAttribute('data-access-card')] = card;
    });
    container.style.display = rows.length ? '' : 'none'; // Nothing registered → no row
    var keep = {};
    rows.forEach(function(row) {
      var node = _renderAccessRow(tpl, row || {}, deps);
      var key = node.getAttribute('data-access-card');
      keep[key] = true;
      var card = existing[key];
      if (card) {
        // A poll-driven re-render must not throw away what the user is typing
        // in an action form, nor the focus inside it. The draft is captured from the card that is
        // on the page now and replayed into the freshly rendered one.
        var draft = _captureDraft(card, row);
        card.setAttribute('data-row-key', node.getAttribute('data-row-key') || '');
        card.replaceChildren.apply(card, [].slice.call(node.childNodes));
        // Move the card into its declared position FIRST: appendChild() on an existing child MOVES it,
        // and a DOM move blurs whatever was focused inside — restoring focus before the move left the
        // input blurred (the case-3 failure). The draft is replayed into the card that is already in
        // its final place.
        container.appendChild(card);
        _restoreDraft(card, row || {}, draft, deps);
      } else {
        container.appendChild(node);
      }
    });
    Object.keys(existing).forEach(function(key) {
      if (!keep[key]) existing[key].remove();
    });
  }

  function _renderAccessRow(tpl, row, deps) {
    var node = tpl.content.firstElementChild.cloneNode(true);
    var status = (row.status && typeof row.status === 'object') ? row.status : {};
    node.setAttribute('data-row-key', String(row.pluginId || '') + ':' + String(row.id || ''));
    // A plugin row is an Access card like the built-in ones — keyed by its id for the
    // deep link, and opening it selects that method for pairing. The template carries
    // no card class, so the markup's card inventory stays the built-in cards.
    var cardKey = String(row.id || '');
    node.classList.add('setup-access-card');
    node.setAttribute('data-access-card', cardKey);
    var summary = node.querySelector(':scope > summary');
    if (summary) summary.addEventListener('click', function() {
      // The open/close act itself stays setup.js's (the module only reports the click).
      if (deps && typeof deps.onCardSummary === 'function') deps.onCardSummary(cardKey, summary);
    });
    // Each field carries its own ' · ' separator, so an empty one takes it along.
    var shown = false;
    [['label', row.label || row.id || ''],
      ['state', status.state === 'not_enrolled' ? 'not enrolled' : (status.state || '')],
      ['host', status.host || ''],
      ['cert', status.cert ? _relayCertText(status.cert) : ''],
      ['usage', _relayUsageText(status.usage, deps)]].forEach(function(pair) {
      var el = _accessField(node, pair[0]);
      if (!el) return;
      var value = pair[1] ? String(pair[1]) : '';
      el.textContent = value ? (shown && el.hasAttribute('data-sep') ? ' · ' : '') + value : '';
      el.style.display = value ? '' : 'none';
      if (value) shown = true;
    });
    var message = _accessField(node, 'message');
    if (message) { message.textContent = status.message || ''; message.style.display = status.message ? '' : 'none'; }
    var actions = _accessField(node, 'actions');
    [].concat(row.actions || []).forEach(function(action) {
      // `visibleWhen` names the status state an action shows in (null = always).
      if (!action || !actions) return;
      if (_actionVisible(action, status)) actions.appendChild(_accessActionButton(node, row, action, deps, status));
    });
    return node;
  }

  function _accessActionButton(node, row, action, deps, status) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'setup-btn setup-btn-secondary';
    btn.setAttribute('data-action-id', String(action.id || ''));
    // An action that requires a revision cannot be MUTATED without a current integer one.
    // With a preview declared it still opens its form and reads locally (the preview needs no
    // revision); only the mutation is held back. An action with no preview has nothing to read here,
    // so its control becomes a REAL, available READ action ("Refresh status") — never a disabled
    // button, which a keyboard/screen-reader/automation user could not activate at all.
    var needsRevision = !!action.requiresRevision && !_isInteger(status && status.revision);
    var canPreviewWithoutRevision = needsRevision && !!_actionPreview(action);
    var label = action.label || action.id || 'Run';
    if (needsRevision) {
      btn.setAttribute('data-needs-revision', 'true');
      if (canPreviewWithoutRevision) {
        btn.title = 'You can preview this now; it needs a current revision before it can be applied';
      } else {
        label = 'Refresh status';
        btn.title = 'The current revision is unknown — click to refresh the status';
      }
    }
    btn.style.cssText = 'padding:6px 10px;font-size:12px;margin:0 6px 6px 0;';
    btn.textContent = label;
    btn.addEventListener('click', function() {
      // A re-render moves this button into the row's existing <details> and leaves the render-time
      // clone empty, so the row is resolved from the document at click time, not captured.
      var rowEl = _rowFor(row) || node;
      if (needsRevision && !canPreviewWithoutRevision) { void _refreshStatusOnly(rowEl, deps); return; }
      // Fields → the inline form; no fields → the declared route directly.
      if (Array.isArray(action.fields) && action.fields.length) _openAccessActionForm(rowEl, row, action, deps);
      else void _runAccessAction(rowEl, row, action, null, deps);
    });
    return btn;
  }

  // Missing revision: read the descriptors again and report nothing was sent. This is a read, so a
  // stale-status row can never be turned into a write by clicking its disabled mutation control.
  async function _refreshStatusOnly(node, deps) {
    var el = _accessField(node, 'message');
    if (el) { el.textContent = 'Refreshing status…'; el.style.display = ''; }
    var nr = await fetch('/api/setup/network').catch(function() { return null; });
    if (!nr || !nr.ok) {
      if (el) el.textContent = 'Could not refresh the status. Reload the page to try again.';
      return;
    }
    _renderAccessMethods(await nr.json(), deps);
  }

  function _openAccessActionForm(node, row, action, deps) {
    var form = node.querySelector('[data-role="action-form"]');
    var slot = form ? _accessField(form, 'fields') : null;
    if (!form || !slot) return;
    form.setAttribute('data-action-id', String(action.id || ''));
    slot.textContent = '';
    (Array.isArray(action.fields) ? action.fields : []).forEach(function(field) {
      var secret = field.type === 'secret';
      var input = document.createElement('input');
      input.name = String(field.name || '');
      input.type = secret ? 'password' : 'text';
      input.autocomplete = secret ? 'new-password' : 'off';
      input.style.cssText = 'width:100%;margin-top:3px;';
      var wrap = document.createElement('label');
      wrap.style.cssText = 'display:block;margin-bottom:6px;';
      wrap.textContent = field.label || field.name;
      wrap.appendChild(input);
      slot.appendChild(wrap);
    });
    var submit = form.querySelector('[data-role="action-submit"]');
    var preview = _actionPreview(action);
    var box = form.querySelector('[data-role="action-preview"]');
    if (!box) {
      box = document.createElement('div');
      box.setAttribute('data-role', 'action-preview');
      box.hidden = true;
      if (submit) form.insertBefore(box, submit); else form.appendChild(box);
    } else {
      box.textContent = '';
      box.hidden = true;
    }
    form.__wp0Preview = { seq: 0, values: {}, revision: _revisionOf(row), data: null, confirmed: false };
    if (submit) submit.textContent = preview ? 'Preview' : (action.label || 'Submit');
    // Editing ANY input drops a preview/confirmation — a confirmed preview never covers
    // input the user has since changed.
    [].forEach.call(slot.querySelectorAll('input'), function(input) {
      input.addEventListener('input', function() { _invalidatePreview(form, action); });
    });
    form.hidden = false;
    form.onsubmit = function(event) {
      event.preventDefault();
      var values = _inputValues(form);
      var state = form.__wp0Preview || {};
      // The confirmation only covers the exact values, action and revision it was made against.
      var confirmedNow = state.confirmed
        && state.signature === _actionSignature(action, row)
        && _sameValues(state.values || {}, values);
      if (state.confirmed && !confirmedNow) {
        // Something moved under the confirmation (a poll, a programmatic change): drop it and make
        // the user look again rather than mutating on a stale confirmation.
        _invalidatePreview(form, action);
        _reportRowMessage(node, row, 'The details changed — preview again before continuing.');
        return;
      }
      // First explicit click: preview only (no policy mutation). Second: the real action.
      if (preview && !state.confirmed) { void _runAccessPreview(node, row, action, values, deps); return; }
      // A submitted secret never outlives the request: cleared before the call.
      form.querySelectorAll('input').forEach(function(input) { input.value = ''; });
      form.hidden = true;
      void _runAccessAction(node, row, action, values, deps);
    };
  }

  // The draft of an open action form, as the page holds it right now: the action it belongs to,
  // every value typed so far, and where the caret/focus was. `null` when no form is open, so a
  // plain re-render is unchanged.
  function _captureDraft(card, row) {
    var form = card.querySelector('[data-role="action-form"]');
    if (!form || form.hidden) return null;
    var draft = { actionId: form.getAttribute('data-action-id') || '', values: {}, focused: null, preview: null };
    [].forEach.call(form.querySelectorAll('input'), function(input) {
      draft.values[input.name] = input.value;
      if (document.activeElement === input) {
        draft.focused = { name: input.name, start: input.selectionStart, end: input.selectionEnd };
      }
    });
    var state = form.__wp0Preview;
    if (state && state.confirmed && state.data) {
      draft.preview = { data: state.data, signature: state.signature, values: draft.values };
    }
    return draft.actionId ? draft : null;
  }

  function _restoreDraft(node, row, draft, deps) {
    if (!draft || !draft.actionId) return;
    var action = [].concat(row.actions || []).filter(function(a) { return a && String(a.id) === draft.actionId; })[0];
    if (!action) return;
    _openAccessActionForm(node, row, action, deps);
    var form = node.querySelector('[data-role="action-form"]');
    if (!form) return;
    var inputs = form.querySelectorAll('input');
    [].forEach.call(inputs, function(input) {
      if (Object.prototype.hasOwnProperty.call(draft.values, input.name)) input.value = draft.values[input.name];
      if (draft.focused && input.name === draft.focused.name) {
        input.focus();
        // Only text-like inputs accept a selection range; asking a number/email input would throw, so
        // the capability is checked rather than swallowing the error.
        if (_supportsSelection(input)) input.setSelectionRange(draft.focused.start, draft.focused.end);
      }
    });
    // A preview (and its confirmation) survives a poll only while the action, its
    // routes/constants/revision and the typed values are all still the same; otherwise the row is
    // back to "Preview" and the user decides again.
    if (draft.preview
        && draft.preview.signature === _actionSignature(action, row)
        && _sameValues(draft.values, draft.preview.values)) {
      _renderPreview(form, row, action, draft.preview.data, draft.values);
    }
  }

  /** Text-like inputs only: the types whose value supports a selection range. */
  function _supportsSelection(input) {
    var type = String((input && input.type) || 'text').toLowerCase();
    return type === 'text' || type === 'search' || type === 'password' || type === 'tel' || type === 'url';
  }

  // The action's declared LOCAL preview route, one explicit click, data only. The body is
  // the constants plus the editable fields (no revision, no mutation), the response is rendered
  // through textContent, and a response that arrives after the input changed — or out of order — is
  // dropped rather than confirming the wrong values.
  async function _runAccessPreview(node, row, action, values, deps) {
    var preview = _actionPreview(action);
    var form = node.querySelector('[data-role="action-form"]');
    if (!preview || !form) return;
    var merged = _mergeActionBody(action, values, row.status || {}, { includeRevision: false });
    if (!merged.body) {
      _reportRowMessage(node, row, merged.error || 'This action cannot be previewed.');
      return;
    }
    var snapshot = _inputValues(form);
    var state = form.__wp0Preview || { seq: 0 };
    var seq = state.seq + 1;
    form.__wp0Preview = { seq: seq, values: snapshot, revision: _revisionOf(row), data: null, confirmed: false };
    _reportRowMessage(node, row, 'Checking with the plugin…');
    var data = null;
    try {
      var r = await fetch(preview.path, {
        method: preview.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(merged.body),
      });
      data = await r.json().catch(function() { return null; });
      if (!r.ok || !data || data.ok !== true) {
        var why = (data && (data.error || data.code)) || ('Preview failed (' + r.status + ')');
        if (_formIsCurrent(node, form) && form.__wp0Preview && form.__wp0Preview.seq === seq) {
          _reportRowMessage(node, row, _boundedText(why, 200) || 'Preview failed');
        }
        return;
      }
    } catch (e) {
      if (_formIsCurrent(node, form) && form.__wp0Preview && form.__wp0Preview.seq === seq) {
        _reportRowMessage(node, row, _boundedText((e && e.message) || 'Preview failed', 200));
      }
      return;
    }
    // Superseded by a newer preview, the card re-rendered around a different form, or the input
    // moved on while this was in flight: discard rather than report/confirm against the wrong form.
    if (!_formIsCurrent(node, form)) return;
    if (!form.__wp0Preview || form.__wp0Preview.seq !== seq) return;
    if (!_sameValues(_inputValues(form), snapshot)) return;
    _renderPreview(form, row, action, data, snapshot);
  }

  function _renderPreview(form, row, action, data, snapshot) {
    var box = form.querySelector('[data-role="action-preview"]');
    if (!box) return;
    box.textContent = '';
    var summary = _boundedText(data.summary, 500);
    if (summary) {
      var head = document.createElement('div');
      head.style.cssText = 'margin:4px 0 2px;font-size:12px;';
      head.textContent = summary;
      box.appendChild(head);
    }
    var details = Array.isArray(data.details) ? data.details.slice(0, 8) : [];
    var rows = [];
    details.forEach(function(entry) {
      var label = _boundedText(entry && entry.label, 80);
      var value = _boundedText(entry && entry.value, 200);
      if (!label && !value) return;
      rows.push({ label: label, value: value });
      var line = document.createElement('div');
      line.style.cssText = 'font-size:12px;';
      line.textContent = (label ? label + ': ' : '') + value;
      box.appendChild(line);
    });
    box.hidden = false;
    // The PERSISTED payload is the sanitized rows themselves (never a count): a poll re-renders the
    // same provider/expiry detail lines instead of losing them.
    form.__wp0Preview = {
      seq: form.__wp0Preview.seq, values: snapshot, revision: _revisionOf(row),
      data: { summary: summary, details: rows }, signature: _actionSignature(action, row), confirmed: true,
    };
    var submit = form.querySelector('[data-role="action-submit"]');
    if (submit) submit.textContent = action.label || 'Confirm';
    _reportRowMessage(null, row, '');
  }

  // One action call, then a fresh descriptor read so the row shows the new state; a failed
  // call reports the response's own error/code in the row's message slot (never an alert).
  async function _runAccessAction(node, row, action, values, deps) {
    var problem = '';
    try {
      var merged = _mergeActionBody(action, values, row.status || {});
      if (!merged.body) {
        // Rejected descriptor (conflict) or a missing revision: nothing is sent. The revision case
        // asks for a fresh status first (a READ), then reports, so the message survives the
        // re-render the refresh performs.
        if (merged.needsRevision) await _refreshStatusOnly(node, deps);
        _reportRowMessage(null, row, merged.error || 'This action needs a current revision — the status was refreshed.');
        return;
      }
      var init = { method: String(action.method || 'POST').toUpperCase(), headers: { 'Content-Type': 'application/json' } };
      init.body = JSON.stringify(merged.body);
      var r = await fetch(action.path, init);
      var d = await r.json().catch(function() { return null; });
      if (!r.ok || (d && d.ok === false)) problem = (d && (d.error || d.code)) || ('Request failed (' + r.status + ')');
    } catch (e) {
      problem = (e && e.message) || 'Request failed';
    }
    var nr = await fetch('/api/setup/network').catch(function() { return null; });
    if (nr && nr.ok) _renderAccessMethods(await nr.json(), deps);
    if (problem) _reportRowMessage(_rowFor(row), row, problem); // a row that left the DOM shows nothing
  }

  function _reportRowMessage(rowEl, row, text) {
    var target = rowEl || _rowFor(row);
    if (!target || target.isConnected === false) return; // a row that left the DOM has nothing to say
    var el = _accessField(target, 'message');
    if (el) { el.textContent = text; el.style.display = ''; }
  }

  // The certificate's expiry, as a date plus the days remaining. Never a
  // raw epoch: a page reader should not have to do arithmetic.
  function _relayCertText(notAfter) {
    if (!notAfter) return 'unknown';
    var when = new Date(notAfter);
    if (isNaN(when.getTime())) return String(notAfter);
    var days = Math.round((when.getTime() - Date.now()) / 86400000);
    return when.toISOString().slice(0, 10) + ' (' + days + ' day' + (days === 1 ? '' : 's') + ' left)';
  }

  // "X of Y used, resets <date>" in human units (via formatTunnelBytes), from
  // the live relay usage the server reads; '' when there is no QUOTA frame yet. At or
  // over the quota it names the consequence, since the relay refuses new phone
  // connections until the reset. The byte format is setup.js's `_formatTunnelBytes`, which the
  // phone and this page must word byte-identically, so it comes in rather than being copied.
  function _relayUsageText(quota, deps) {
    if (!quota || typeof quota !== 'object') return '';
    var used = Number(quota.used_30d);
    var limit = Number(quota.bytes_30d);
    if (!isFinite(used) && !isFinite(limit)) return '';
    var formatBytes = (deps && typeof deps.formatBytes === 'function') ? deps.formatBytes : null;
    if (!formatBytes) return '';
    var resets = quota.reset_at ? new Date(quota.reset_at) : null;
    var text = (isFinite(used) ? formatBytes(used) : '0 MB') + ' of '
      + (isFinite(limit) ? formatBytes(limit) : 'unlimited') + ' used, resets '
      + (resets && !isNaN(resets.getTime()) ? resets.toISOString().slice(0, 10) : 'unknown');
    if (isFinite(used) && isFinite(limit) && limit > 0 && used >= limit) {
      text += ' — quota used up; new phone connections are refused until then';
    }
    return text;
  }

  // The sharp-rise / pre-cap alert cards belong to this same Access section,
  // but index.html is size-frozen, so the card module is pulled in from here instead of via a
  // `<script>` tag. The loader is idempotent, and a missing module (or a page with no Access section)
  // simply shows no card.
  // The card module's `deps`. `formatBytes` is LATE-BOUND: the card can mount on DOMContentLoaded,
  // before the access rows' first poll has handed over the page formatter, so it reads
  // `_accessFormatBytes` per call and answers '' until then (the card falls back to its own).
  function _relayCardDeps() {
    return {
      machineName: _relayPeerLabel,
      formatBytes: function (bytes) {
        return typeof _accessFormatBytes === 'function' ? _accessFormatBytes(bytes) : '';
      },
    };
  }

  function _mountRelayTrafficCards() {
    if (typeof window === 'undefined' || !window.document || !window.document.createElement) return;
    if (window.CTMRelayTrafficCard && typeof window.CTMRelayTrafficCard.mount === 'function') {
      window.CTMRelayTrafficCard.mount(_relayCardDeps());
      return;
    }
    if (document.getElementById('relay-traffic-card-script')) return;
    var script = document.createElement('script');
    script.id = 'relay-traffic-card-script';
    script.src = 'js/app/relay-traffic-card.js';
    script.onload = function() {
      if (window.CTMRelayTrafficCard && typeof window.CTMRelayTrafficCard.mount === 'function') {
        window.CTMRelayTrafficCard.mount(_relayCardDeps());
      }
    };
    (document.head || document.body).appendChild(script);
  }

  // The peer's owner-facing name, from the ONE label ladder (public/js/core/machine-owner-label.js):
  // the host parsed out of a `ctm-<host>-<port>` peer id, '' for anything else so the card falls back
  // to the raw peer id rather than inventing a name it does not have.
  function _relayPeerLabel(peerId) {
    var lib = (typeof window !== 'undefined' && window.CTMMachineLabel) ? window.CTMMachineLabel : null;
    if (lib && typeof lib.nameOf === 'function') {
      try {
        var named = lib.nameOf({ instanceId: peerId }, '');
        if (named) return named;
      } catch (error) { /* expected: an unlabelled peer keeps its id */ }
    }
    return '';
  }

  if (typeof document !== 'undefined' && document) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _mountRelayTrafficCards);
    else _mountRelayTrafficCards();
  }

  if (typeof window !== 'undefined' && window) {
    // The two pure descriptor helpers are exposed for the rendering spec (and for a future
    // non-DOM caller); they read only their arguments.
    window.PluginAccess = Object.freeze({
      renderAccessMethods: _renderAccessMethods,
      actionVisible: _actionVisible,
      mergeActionBody: _mergeActionBody,
    });
  }
})();
