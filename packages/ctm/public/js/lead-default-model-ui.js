'use strict';

// One
// module for the CTM-owned "which model do new Claude sessions start on" surface, extracted out of
// two hosts that may not grow the code inline:
//
//   * Settings › Models — the "New Claude sessions start with" card, rendered BESIDE the delegated
//     workers group (public/js/app/models-tab/parts/05.js appends `groupMarkup()`), and its
//     popover choice;
//   * New Session — the read-only "Starts on …" line under the agent cards, shown while the Claude
//     card is selected (public/js/new-session-agent-grid.js calls `syncLine` / `loadStatus` /
//     `reloadLine`). The grid keeps only those call sites because its factory must stay inside its
//     own-lines budget (lint/file-size.config.json: 200 own-lines) and because three shipped test
//     files evaluate that file alone — this module is reached through the global object (the repo's
//     hoist-safe client-globals contract), never a load-time dependency.
//
// The contract (server: lib/api/models.js, GET/PUT /api/models/lead-default):
//   * GET answers `{ ok, agent, default, cli_default, options }` — `default` is the stored CTM
// default (`null` = none), `cli_default` is Claude Code's OWN configured default
//     (displayed, never read as a decision, never written), `options` are the Claude rows;
//   * PUT `{ model }` stores one row's value, or `null` to clear the CTM default so Claude Code's
//     own default decides again. A refusal is a 400 with a `code` (model_not_offered / invalid_model
//     / invalid_body / body_too_large) — shown to the owner in the owner's own words.
//
// The choice is the ONE model widget (no `<select>` lists models). `CtmModelPicker.field`
// cannot be fed these rows — it always walks /api/models/coding-catalog through fetchAllModelPages()
// and shapes the answer with CtmModelChoiceRows (public/js/model-picker-field.js), so a row here
// would have no `identity_id` and its `onChoose` would hand back a catalog identity rather than the
// lead-model `value` the PUT stores. This surface therefore drives the SAME widget one layer down —
// `CtmModelPicker.open` — and feeds it the rows the endpoint already returned (the popover's own
// "loaded on open" contract is satisfied by the endpoint payload itself). The popover, its
// search and its APG keyboard behaviour all stay CtmModelPicker's; this module owns only the card
// markup, the rows and the click.
//
// Two rules kept next to the code that owes them:
//   * Unknown != Dead — an unreadable GET (non-2xx, unparseable, or a rejection) is unknown,
//     never a guess: the Settings button reads "Unavailable" and the modal line simply does not
//     appear; the server's own default still decides the launch.
//   * The modal line is DISPLAY ONLY — the create frame is unchanged and the server applies the
//     default. No model choice is added to the modal.
//
// The Settings card emits only id/type/aria-label/style/role — never a new `data-*` attribute — so
// the models tab's DOMPurify.sanitize ADD_ATTR list (parts/06.js) cannot strip it.
//
//@provides: LeadDefaultModelUi

(function (root) {
  var ENDPOINT = '/api/models/lead-default';
  var TAB_ID = 'lead-default';
  var OPEN_BUTTON_ID = 'models-lead-default-open';
  var ERROR_ID = 'models-lead-default-error';
  var LINE_ID = 'ns-lead-default-line';
  var CLAUDE_AGENT = 'claude';

  var _status = null;       // the Settings card's GET payload, or null while unknown / unreadable
  var _loading = null;      // the in-flight Settings read, so a re-render never starts a second one
  var _lineStatus = null;   // the modal line's GET payload for the picked machine, or null
  var _lineLoading = null;  // the in-flight modal read

  function _doc() {
    return (root && root.document) || null;
  }

  function _el(id) {
    var doc = _doc();
    return doc ? doc.getElementById(id) : null;
  }

  function _esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // The models tab's own token-bearing URL helper, mirrored here so this module needs no global of
  // its own beyond `state` (the same guarded read the tab does).
  function _apiUrl(pathname) {
    var token = (root.state && root.state.token) || '';
    return pathname + (pathname.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
  }

  function _machineParam() {
    var hidden = _el('ns-machine');
    var id = hidden ? String(hidden.value || '').trim() : '';
    return id ? '&machine=' + encodeURIComponent(id) : '';
  }

  // ── payload shaping ────────────────────────────────────────────────────────────────────────────

  function cliLabel(status) {
    var cli = status && status.cli_default;
    return (cli && cli.value) ? String(cli.value) : 'unknown';
  }

  // The popover's rows: the clear row first — "Claude Code default (<cli_default>)" — then every
  // Claude row the endpoint offered, in the endpoint's own order.
  function rows(status) {
    var list = [{ value: null, key: '__cli_default__', label: 'Claude Code default (' + cliLabel(status) + ')' }];
    var options = (status && Array.isArray(status.options)) ? status.options : [];
    options.forEach(function(option) {
      if (!option || option.value === undefined || option.value === null) return;
      list.push({ value: String(option.value), key: String(option.value), label: String(option.label || option.value) });
    });
    return list;
  }

  function storedValue(status) {
    return status && status.default && status.default.model ? String(status.default.model) : null;
  }

  function rowIsCurrent(row, current) {
    return row.value === null ? current === null : String(row.value) === String(current);
  }

  // The control's own text: the label of the stored row, or the clear row's label when unset.
  function label(status) {
    var list = rows(status);
    var current = storedValue(status);
    for (var i = 0; i < list.length; i += 1) {
      if (rowIsCurrent(list[i], current)) return list[i].label;
    }
    return current || list[0].label;
  }

  function rowFor(status, model) {
    var list = rows(status);
    for (var i = 0; i < list.length; i += 1) {
      if (rowIsCurrent(list[i], model)) return list[i];
    }
    return model === null || model === undefined ? list[0] : { value: String(model), key: String(model), label: String(model) };
  }

  // The 400 codes PUT answers with (lib/api/models.js).
  function refusalText(code) {
    switch (String(code || '')) {
      case 'model_not_offered': return 'That model is not offered on this machine (model_not_offered)';
      case 'invalid_model': return 'That is not a valid Claude model id (invalid_model)';
      case 'invalid_body': return 'That request could not be read (invalid_body)';
      case 'body_too_large': return 'That request was too large (body_too_large)';
      default: return code ? ('Could not save the default model (' + code + ')') : 'Could not save the default model';
    }
  }

  // ── read / write (Settings card) ───────────────────────────────────────────────────────────────

  function read(force) {
    if (!force && _status) return Promise.resolve(_status);
    if (!force && _loading) return _loading;
    if (typeof fetch !== 'function') return Promise.resolve(_status);
    _loading = fetch(_apiUrl(ENDPOINT))
      .then(function(r) { return r && r.ok ? r.json() : null; })
      .then(function(body) {
        _status = (body && body.ok !== false && Array.isArray(body.options)) ? body : null;
        paintControl();
        return _status;
      })
      .catch(function() {
        // REPORT: an unreadable answer is unknown, never a guess — the control shows "Unavailable"
        // and the server's own default still decides the launch.
        _status = null;
        paintControl();
        return null;
      })
      .finally(function() { _loading = null; });
    return _loading;
  }

  // The write. `null` clears the CTM default (Claude Code's own default decides again); a failure
  // carries the server's phrase + code for the card's alert line.
  function save(model) {
    var body = { model: (model === undefined || model === null || model === '') ? null : String(model) };
    if (typeof fetch !== 'function') return Promise.resolve({ ok: false, code: '', status: 0, message: 'Could not save the default model' });
    return fetch(_apiUrl(ENDPOINT), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
      .then(function(r) {
        return r.json()
          .catch(function() { return {}; })
          .then(function(data) { return { ok: r.ok && !(data && data.ok === false), status: r.status, data: data || {} }; });
      })
      .then(function(result) {
        if (result.ok) {
          if (_status) {
            _status = Object.assign({}, _status, {
              default: result.data.default === undefined ? null : result.data.default,
            });
          }
          return { ok: true };
        }
        var code = String((result.data && result.data.code) || '');
        return { ok: false, code: code, status: result.status, message: refusalText(code) };
      })
      .catch(function() {
        return { ok: false, code: '', status: 0, message: 'Could not save the default model' };
      });
  }

  // The popover tab: the endpoint's own rows (no catalog walk), the stored row marked current, and
  // onApply writing the chosen value (null for the clear row).
  function tab(status) {
    var list = rows(status);
    var current = storedValue(status);
    return {
      id: TAB_ID,
      label: 'New Claude sessions start with',
      searchPlaceholder: 'Search models',
      value: function() { return label(status); },
      loadRows: function() {
        return Promise.resolve({
          groups: [{
            id: TAB_ID,
            label: 'New Claude sessions start with',
            rows: list.map(function(row) {
              return {
                key: row.key,
                label: row.label,
                current: rowIsCurrent(row, current),
                data: { value: row.value },
              };
            }),
          }],
          emptyMessage: 'No Claude models are offered here',
          noMatchMessage: 'No matching models',
        });
      },
      detail: function(row) {
        var doc = _doc();
        if (!doc || typeof doc.createElement !== 'function') return null;
        var node = doc.createElement('div');
        node.className = 'ctm-model-choice-hint';
        node.textContent = row && row.data && row.data.value === null
          ? 'No CTM default — a fresh Claude session launches on whatever Claude Code itself is configured to use.'
          : 'A fresh Claude session on this machine launches with --model ' + String(row && row.data ? row.data.value : '') + '.';
        return node;
      },
      actions: [{ id: 'use', label: 'Use', primary: true }],
      onApply: function(row) {
        var value = row && row.data ? row.data.value : null;
        return save(value).then(function(result) {
          if (result.ok) {
            paintControl();
            return { ok: true };
          }
          showError(result.message);
          return { ok: false, message: result.message };
        });
      },
    };
  }

  function showError(message) {
    var el = _el(ERROR_ID);
    if (!el) return;
    el.textContent = String(message || '');
    el.style.display = message ? '' : 'none';
  }

  // Repaint the control's own text in place (the card is not re-rendered: the popover owns the open
  // widget, and rebuilding the section under an open popover would drop its anchor).
  function paintControl() {
    showError('');
    var button = _el(OPEN_BUTTON_ID);
    if (!button) return;
    button.textContent = (_status ? label(_status) : 'Unavailable') + ' ▾';
    button.disabled = !_status;
  }

  function openPicker(anchor) {
    var picker = (root && typeof root.CtmModelPicker !== 'undefined' && root.CtmModelPicker) ? root.CtmModelPicker : null;
    if (!picker || typeof picker.open !== 'function' || !_status || !anchor) return;
    picker.open({
      anchor: anchor,
      title: 'New Claude sessions start with',
      tabs: [tab(_status)],
      initialTab: TAB_ID,
    });
  }

  // The control's card, appended BESIDE the delegated workers group. Only ids/type/aria-label/style/
  // role — never a new data-* attribute, so the tab's DOMPurify.sanitize call cannot strip it.
  function groupMarkup() {
    var status = _status;
    var text = status ? label(status) : 'Unavailable';
    // Let the module do its own read: a re-render of the tab is not a hook we need to grow.
    read(false);
    return '<div style="margin-top:12px;border:1px solid var(--border,#414868);border-radius:8px;background:var(--bg-card,#24283b);padding:12px;">' +
      '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;">' +
        '<div style="min-width:0;">' +
          '<h2 style="margin:0;font-size:1em;color:var(--fg,#c0caf5);">New Claude sessions start with</h2>' +
          '<div style="font-size:11px;color:var(--fg-dim,#565f89);margin-top:2px;">Claude Code&#39;s own default decides when no CTM default is set. This machine only.</div>' +
        '</div>' +
        '<button type="button" id="' + OPEN_BUTTON_ID + '"' + (status ? '' : ' disabled') +
          ' aria-label="Choose the model new Claude sessions start with" ' +
          'style="padding:7px 10px;border-radius:6px;border:1px solid var(--border,#414868);background:var(--bg,#1a1b26);color:var(--fg,#c0caf5);font-size:12px;cursor:pointer;">' +
          _esc(text) + ' ▾</button>' +
      '</div>' +
      '<div id="' + ERROR_ID + '" role="alert" style="display:none;font-size:11px;color:#f7768e;margin-top:6px;"></div>' +
    '</div>';
  }

  // One delegated listener, installed once (this module owns the markup AND the click; the tab's own
  // binding loop is not ours to grow).
  function onDocumentClick(ev) {
    var target = ev && ev.target;
    if (!target || target.id !== OPEN_BUTTON_ID || target.disabled) return;
    openPicker(target);
  }

  // ── New Session modal line (display only) ──────────────────────────────────────────────────────

  function selectedAgentId() {
    var hidden = _el('ns-agent');
    var value = (hidden && hidden.value) || 'claude:';
    return String(value).replace(/:$/, '');
  }

  function lineLabelFor(status, model) {
    return rowFor(status, model).label;
  }

  // The modal line's text, or '' when it must not show: a non-Claude card is selected, or the read
  // has not landed / failed.
  function lineText() {
    if (selectedAgentId() !== CLAUDE_AGENT) return '';
    var status = _lineStatus;
    if (!status) return '';
    var def = status.default;
    if (def && def.model) return 'Starts on ' + lineLabelFor(status, def.model) + ' — your CTM default';
    return 'Starts on Claude Code\'s default (' + cliLabel(status) + ') — set one in Settings › Models';
  }

  // The line is a SIBLING of the card board, never a child: the board is exactly one node per agent
  // (tests/new-session-agent-grid-remote-dsh.test.js counts them), and the line is not a card.
  function lineEl() {
    var doc = _doc();
    if (!doc) return null;
    var existing = _el(LINE_ID);
    if (existing) return existing;
    var grid = _el('ns-agent-grid');
    var parent = grid && grid.parentNode;
    if (!parent || typeof parent.insertBefore !== 'function' || typeof doc.createElement !== 'function') return null;
    var line = doc.createElement('div');
    line.id = LINE_ID;
    line.setAttribute('role', 'note');
    line.style.cssText = 'font-size:11px;color:var(--fg-dim,#565f89);margin-top:6px;display:none;';
    parent.insertBefore(line, grid.nextSibling || null);
    return line;
  }

  function syncLine() {
    var line = lineEl();
    if (!line) return;
    var text = lineText();
    line.textContent = text;
    line.style.display = text ? '' : 'none';
  }

  // One read per modal open / machine change. A non-2xx or unparseable answer leaves `_lineStatus`
  // null, which renders no line at all.
  function loadStatus() {
    if (typeof fetch !== 'function') { _lineStatus = null; syncLine(); return Promise.resolve(null); }
    _lineLoading = fetch(ENDPOINT + '?token=' + encodeURIComponent((root.state && root.state.token) || '') + _machineParam())
      .then(function(r) { return r && r.ok ? r.json() : null; })
      .then(function(body) {
        _lineStatus = (body && body.ok !== false && Array.isArray(body.options)) ? body : null;
        syncLine();
        return _lineStatus;
      })
      .catch(function() {
        // REPORT: the line simply does not appear; the server's own default still decides the launch.
        _lineStatus = null;
        syncLine();
        return null;
      });
    return _lineLoading;
  }

  // A machine switch re-reads for the newly picked box — one machine's default is never shown for
  // another.
  function reloadLine() {
    _lineStatus = null;
    syncLine();
    return loadStatus();
  }

  root.LeadDefaultModelUi = {
    // Settings › Models card
    groupMarkup: groupMarkup,
    tab: tab,
    read: read,
    save: save,
    refusalText: refusalText,
    rows: rows,
    label: label,
    showError: showError,
    // New Session modal line
    loadStatus: loadStatus,
    reloadLine: reloadLine,
    syncLine: syncLine,
    // Test seams: the parity exports the tab's own helpers carry (`_agentAvailability` in the grid).
    _setStatus: function(status) { _status = status; },
    _statusValue: function() { return _status; },
    _setLineStatus: function(status) { _lineStatus = status; },
    _lineStatusValue: function() { return _lineStatus; },
    _lineText: lineText,
  };

  var doc = _doc();
  if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('click', onDocumentClick);
})(typeof window !== 'undefined' ? window : globalThis);
