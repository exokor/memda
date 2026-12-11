'use strict';
// The desktop Setup → Access
// page's per-device access editor — "the Mac can change an existing paired phone's access".
//
// Extracted from public/js/setup.js because that file is at its file-size freeze (7187
// lines) and a frozen file may only shrink: the editor plus the device-row presentation helpers that
// only the device list used MOVED here (a move, not a compaction; setup.js keeps the call sites).
// Loaded immediately before /js/setup.js, so `window.DeviceScopeEditor` exists by the time setup.js
// renders the list.
//
// The server is the only writer: every checkbox's tick comes from `device.scopes` on each render,
// never from client-side persistence. The row carries its own `data-device-row-scope` attribute (NOT
// the pairing card's `data-device-scope`) because `#setup-device-list` sits inside
// `#setup-device-card`, and the pairing card selects its own boxes by that shared attribute.
(function() {
  var SCOPES = ['read', 'respond', 'create', 'admin'];
  var LABELS = { read: 'Read', respond: 'Respond', create: 'Create', admin: 'Admin' };
  var ATTR = 'data-device-row-scope';
  // Mirrors setup.js's _escHtml — the label is user data, so it is escaped the same way.
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // setup.js's _normalizeDeviceScopes: keep known scopes in canonical order, and admin ⇒ all
  // (the pairing card's rule). An empty result falls back to the low-risk pair the server defaults to.
  function normalize(scopes) {
    var raw = Array.isArray(scopes) ? scopes : String(scopes || '').split(',');
    var seen = {};
    raw.forEach(function(item) {
      var scope = String(item || '').trim().toLowerCase();
      if (SCOPES.indexOf(scope) !== -1) seen[scope] = true;
    });
    if (seen.admin) SCOPES.forEach(function(scope) { seen[scope] = true; });
    var out = SCOPES.filter(function(scope) { return !!seen[scope]; });
    return out.length ? out : ['read', 'respond'];
  }

  function label(scope) { return LABELS[scope] || scope; }

  function boxes(row) { return row ? row.querySelectorAll('[' + ATTR + ']') : []; }

  // Pure builder for one active paired phone row's checkbox group. Same shape the pairing card uses
  // (`_scopeLabel`, admin ⇒ all), so a row with scopes read+respond renders Read+Respond ticked.
  function rowHtml(device) {
    var scopes = normalize(device && device.scopes);
    var name = device && device.label ? device.label : 'Phone';
    return '<div class="setup-device-scopes" role="group" aria-label="Phone access for ' + esc(name) + '">'
      + SCOPES.map(function(scope) {
        return '<label class="setup-device-scope"><input type="checkbox" ' + ATTR + '="' + scope + '"'
          + (scopes.indexOf(scope) !== -1 ? ' checked' : '') + '> ' + esc(label(scope)) + '</label>';
      }).join('')
      + '</div>';
  }

  // The pairing card's rule (setup.js _normalizeDeviceScopeCheckboxes): turning Admin on ticks every
  // scope; turning Admin off keeps the lower-risk read+respond selected rather than clearing them all.
  function applyAdminRule(row, changed) {
    if (!row) return;
    var admin = row.querySelector('[' + ATTR + '="admin"]');
    if (admin && admin.checked) {
      boxes(row).forEach(function(cb) { cb.checked = true; });
    } else if (changed && changed.getAttribute(ATTR) === 'admin' && !changed.checked) {
      ['read', 'respond'].forEach(function(scope) {
        var cb = row.querySelector('[' + ATTR + '="' + scope + '"]');
        if (cb) cb.checked = true;
      });
    }
  }

  function selected(row) {
    var raw = [];
    boxes(row).forEach(function(cb) { if (cb.checked) raw.push(cb.getAttribute(ATTR)); });
    return normalize(raw);
  }

  // Delegated `change` handler for the device list. One listener on the persistent container, bound
  // once: a re-render replaces the rows' innerHTML but never the container, so per-checkbox listeners
  // would pile up and fire the same write twice.
  //
  //   patch(id, scopes)  performs the write; it REJECTS when the server refuses it
  //   reload()           re-reads the list from the server (the truth) and re-renders
  //   showError(msg)     writes the page's device error line
  //
  // A refused write must not leave the row showing what the server rejected, so the failure path
  // reloads FIRST and shows the refusal after — reload() clears the error line, so the order matters.
  function bind(container, opts) {
    if (!container || container.__deviceScopeEditorBound) return;
    container.__deviceScopeEditorBound = true;
    var handlers = opts || {};
    container.addEventListener('change', function(ev) {
      var target = ev.target;
      var cb = target && target.closest ? target.closest('[' + ATTR + ']') : null;
      if (!cb || !container.contains(cb)) return;
      var row = cb.closest('.setup-device-row');
      if (!row) return;
      applyAdminRule(row, cb);
      var id = row.getAttribute('data-device-id');
      var scopes = selected(row);
      Promise.resolve()
        .then(function() { return handlers.patch ? handlers.patch(id, scopes) : undefined; })
        .then(function() { return handlers.reload ? handlers.reload() : undefined; })
        .catch(function(e) {
          return Promise.resolve(handlers.reload ? handlers.reload() : undefined)
            .then(function() {}, function() { /* expected: the re-sync also failed; the refusal is still the message to show */ })
            .then(function() { if (handlers.showError) handlers.showError((e && e.message) || 'Phone access update failed'); });
        });
    });
  }

  // --- device-row presentation helpers, moved verbatim from public/js/setup.js ---
  function statusLabel(device) {
    var status = device && (device.connection_status || device.authorization_status);
    if (status === 'connected') return 'Connected now';
    if (status === 'recent') return 'Recently active';
    if (status === 'revoked') return 'Revoked';
    if (status === 'expired') return 'Expired';
    return 'Offline';
  }

  function statusClass(device) {
    var status = device && (device.connection_status || device.authorization_status);
    if (status === 'connected') return 'connected';
    if (status === 'recent') return 'recent';
    if (status === 'revoked' || status === 'expired') return 'revoked';
    return 'offline';
  }

  // The row's meta line. It no longer prints the raw scope list — the row's own checkboxes are the
  // scopes now, so repeating them as text would be a second, editable-looking copy.
  function detailText(device) {
    var details = [];
    if (device && device.device_hint) details.push(device.device_hint);
    if (device && Array.isArray(device.credential_origins) && device.credential_origins.length) {
      try { details.push(new URL(device.credential_origins[0]).host); }
      catch { /* expected: an unparseable stored origin falls back to its raw text below */ details.push(device.credential_origins[0]); }
    }
    return details.join(' · ');
  }

  function duplicateText(device) {
    if (!device || Number(device.duplicate_count || 0) <= 1) return '';
    if (device.duplicate_of) return 'Likely duplicate of a newer pairing';
    return String(device.duplicate_count) + ' similar pairings';
  }

  function duplicateActionText(device) {
    if (!device || Number(device.duplicate_count || 0) <= 1) return '';
    return device.duplicate_of ? 'Keep this phone' : 'Keep newest';
  }

  window.DeviceScopeEditor = {
    SCOPES: SCOPES,
    normalize: normalize,
    label: label,
    rowHtml: rowHtml,
    selected: selected,
    applyAdminRule: applyAdminRule,
    bind: bind,
    statusLabel: statusLabel,
    statusClass: statusClass,
    detailText: detailText,
    duplicateText: duplicateText,
    duplicateActionText: duplicateActionText,
  };
})();
