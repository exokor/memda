'use strict';

// public/js/app/relay-traffic-card.js — the desktop
// Access-page cards for the sharp-rise alert and the pre-cap pace warning.
//
// ONE dismissable card per non-null verdict in the connection-health `relay_traffic` section:
//
//   * RISE  — names the peer (its machine display name when known, else the id), the direction, the
//             top stream, and the bytes/ratio this hour;
//   * PACE  — used %, the trailing rate/day and the projected exhaustion, formatted in the VIEWER's
//             local time.
//
// Dismissing POSTs `/api/traffic/alert-dismiss {fingerprint}` (server-side store, so every tab and a
// reload agree) and then hides the card.
//
// Loaded by public/js/app/plugin-access.js (index.html is size-frozen and not edited): the loader is
// idempotent, and a missing module leaves the page exactly as it was. Pure view-model helpers are
// exported for the unit test and attached to `window.CTMRelayTrafficCard` in the browser.

(function () {
  var CARD_ID = 'relay-traffic-alerts';

  function _text(value) {
    return value === undefined || value === null ? '' : String(value);
  }

  function _formatBytes(bytes, deps) {
    var n = Number(bytes);
    if (!isFinite(n) || n < 0) return '0 B';
    var format = deps && typeof deps.formatBytes === 'function' ? deps.formatBytes : null;
    if (format) {
      // The page's own formatter (setup.js's `_formatTunnelBytes`, injected by plugin-access.js) is
      // late-bound: it is '' until the access rows have rendered once, and a blank must fall back
      // rather than print "undefined".
      var text = format(n);
      if (typeof text === 'string' && text) return text;
    }
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    var v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    return (i === 0 ? String(Math.round(v)) : v.toFixed(i === 1 ? 0 : 1)) + ' ' + units[i];
  }

  // The peer label: a machine display name when the page can resolve one, else the raw id.
  function _peerLabel(peerId, deps) {
    var id = _text(peerId);
    if (!id) return 'this machine';
    if (deps && typeof deps.machineName === 'function') {
      var name = _text(deps.machineName(id));
      if (name) return name;
    }
    return id;
  }

  function _directionWord(direction) {
    return direction === 'in' ? 'inbound' : 'outbound';
  }

  function _localTime(iso, deps) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return _text(iso) || 'unknown';
    if (deps && typeof deps.formatTime === 'function') return _text(deps.formatTime(d));
    return d.toLocaleString();
  }

  /**
   * riseCardModel(rise, deps) -> { fingerprint, title, severity, lines: [...], peer, topStream }
   * Pure: it reads only its arguments. Names the peer and the top stream.
   */
  function riseCardModel(rise, deps) {
    if (!rise || typeof rise !== 'object') return null;
    var peer = rise.scope === 'peer' ? _peerLabel(rise.peerId, deps) : 'this machine';
    var topStream = _text(rise.topStreams && rise.topStreams[0] && rise.topStreams[0].stream) || _text(rise.topStream);
    var ratioText = rise.ratio === null || rise.ratio === undefined ? 'much' : (rise.ratio + '×');
    var lines = [
      'Direction: ' + _directionWord(rise.direction),
      'Top stream: ' + (topStream || 'unknown'),
      'This hour: ' + _formatBytes(rise.bytes, deps) + ' (' + ratioText + ' the usual)',
    ];
    return {
      fingerprint: _text(rise.fingerprint),
      peer: peer,
      topStream: topStream,
      title: rise.scope === 'peer' ? ('Traffic from ' + peer + ' rose sharply') : 'Traffic rose sharply',
      severity: 'warning',
      lines: lines,
    };
  }

  /** paceCardModel(pace, deps) -> { fingerprint, title, severity, lines, usedPct }. Pure. */
  function paceCardModel(pace, deps) {
    if (!pace || typeof pace !== 'object') return null;
    var lines = [];
    if (isFinite(Number(pace.usedPct))) lines.push('Used ' + Number(pace.usedPct) + '% of the 30-day cap');
    if (isFinite(Number(pace.ratePerDay)) && Number(pace.ratePerDay) > 0) {
      lines.push('Rate: ' + _formatBytes(pace.ratePerDay, deps) + '/day');
    }
    if (pace.projectedExhaustAt) lines.push('Projected to run out ' + _localTime(pace.projectedExhaustAt, deps));
    return {
      fingerprint: _text(pace.fingerprint),
      usedPct: isFinite(Number(pace.usedPct)) ? Number(pace.usedPct) : null,
      title: 'Relay traffic is close to its cap',
      severity: 'warning',
      lines: lines,
    };
  }

  /**
   * renderCards(health, container, deps) -> number of visible cards. Rebuilds the container from the
   * connection-health payload, skipping any verdict flagged `dismissed`.
   */
  function renderCards(health, container, deps) {
    if (!container) return 0;
    var doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);
    if (!doc) return 0;
    var section = health && health.relay_traffic ? health.relay_traffic : {};
    var models = [];
    var rise = section.rise && !section.rise.dismissed ? riseCardModel(section.rise, deps) : null;
    var pace = section.pace && !section.pace.dismissed ? paceCardModel(section.pace, deps) : null;
    if (rise) models.push(rise);
    if (pace) models.push(pace);

    container.textContent = '';
    models.forEach(function (model) {
      var card = doc.createElement('div');
      card.className = 'setup-access-card relay-traffic-card';
      card.setAttribute('data-relay-traffic-fingerprint', model.fingerprint);
      var title = doc.createElement('div');
      title.className = 'relay-traffic-card-title';
      title.textContent = model.title;
      card.appendChild(title);
      model.lines.forEach(function (line) {
        var el = doc.createElement('div');
        el.className = 'relay-traffic-card-line';
        el.textContent = line;
        card.appendChild(el);
      });
      var btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'setup-btn setup-btn-secondary relay-traffic-dismiss';
      btn.textContent = 'Dismiss';
      btn.addEventListener('click', function () {
        // Dismissing always HIDES the card: a failing POST (offline dashboard, a 500, a throwing
        // test seam) must not leave the card the user just dismissed sitting on screen.
        try {
          if (deps && typeof deps.dismiss === 'function') deps.dismiss(model.fingerprint);
        } catch { /* expected: a failed dismissal still hides the card */ }
        card.remove();
      });
      card.appendChild(btn);
      container.appendChild(card);
    });
    return models.length;
  }

  /**
   * mount(deps) -> the container element (or null). Fetches /api/setup/connection-health on the page's
   * own cadence, renders the cards into a container it creates in the Access section, and posts a
   * dismissal. No timer of its own beyond a bounded re-poll.
   */
  function mount(deps) {
    deps = deps || {};
    var win = deps.window || (typeof window !== 'undefined' ? window : null);
    var doc = deps.document || (typeof document !== 'undefined' ? document : null);
    if (!win || !doc) return null;
    var fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchImpl) return null;

    // The cards sit directly under the plugin-declared access rows (its own panel on the Access page);
    // as a SIBLING of that container, a re-render of the rows never rebuilds them away.
    var anchor = doc.getElementById('setup-access-methods');
    var container = doc.getElementById(CARD_ID);
    if (!container) {
      container = doc.createElement('div');
      container.id = CARD_ID;
      container.className = 'relay-traffic-alerts';
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(container, anchor.nextSibling);
      else (doc.body || anchor).appendChild(container);
    }

    var dismiss = deps.dismiss || function (fingerprint) {
      try {
        fetchImpl('/api/traffic/alert-dismiss', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fingerprint: fingerprint }),
        });
      } catch (error) { /* expected: a failed dismissal just leaves the card up */ }
    };
    var renderDeps = {
      document: doc,
      formatBytes: deps.formatBytes,
      machineName: deps.machineName,
      formatTime: deps.formatTime,
      dismiss: dismiss,
    };

    function poll() {
      return Promise.resolve(fetchImpl('/api/setup/connection-health'))
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (health) { if (health) renderCards(health, container, renderDeps); })
        .catch(function () { /* expected: an offline page keeps the last cards */ });
    }

    void poll();
    if (typeof win.setInterval === 'function') {
      var timer = win.setInterval(function () { void poll(); }, 60000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
    return container;
  }

  var api = {
    CARD_ID: CARD_ID,
    riseCardModel: riseCardModel,
    paceCardModel: paceCardModel,
    renderCards: renderCards,
    mount: mount,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined' && window) window.CTMRelayTrafficCard = api;
})();
