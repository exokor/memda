// public/js/plugin-parity-notice.js
//
// The dismissable plugin-drift warning on the dashboard. One banner,
// fed by GET /api/pool/plugins (the PoolDrift report), listing every drifted box and offering
// the owner's one fix path (`POST /api/pool/plugins/fix { machineId }`).
//
// It is a classic <script> (like js/global-banner-details.js): `window` in the browser and the
// context global under a bare vm context (Node tests); `module.exports` is the same frozen object,
// so the pure formatter and the dismissal policy are unit-tested directly. index.html mounts it with
// ONE call — `CTMPluginParityNotice.mount({ root: document.getElementById('plugin-parity-banner') })`.
//
// All user-visible text is written with textContent (never innerHTML), so a box name or plugin id
// that somehow carried markup can never inject it. The banner reuses the routing notice's inline
// styling (public/index.html:7541-7603) and emits no notice class of its own: a new notice class
// would have to be pinned in tests/notice-css-contract.test.js and defined once in BOTH
// public/css/app.css and public/m/session-chrome.css, and none of those files is ours to extend.
'use strict';

(function () {
  var DISMISS_KEY = 'ctm.pluginParityDismissed';
  var DEFAULT_POLL_MS = 60000;
  var POOL_URL = '/api/pool/plugins';
  var FIX_URL = '/api/pool/plugins/fix';
  // The fix-path guide this banner links to. The dashboard has no docs-site link
  // pattern (no dashboard file names the docs site or its repo), so the guide's absolute URL is
  // written inline.
  var HOW_TO_FIX_HREF = 'https://memda.sh/guides/plugin-parity/';
  var MISSING_SOURCE = 'no install source in the expected set';
  var FIX_FAILED = 'Fix failed.';
  var FIX_REQUESTED = 'Fix requested.';
  // The owner-channel refusal codes get a short plain line of their own, so
  // the owner sees WHY a Fix for a peer did not run instead of the generic "Fix failed.".
  var FIX_CODE_TEXT = {
    owner_required: 'Only the owner can fix plugins.',
    owner_channel_required: 'No owner channel to that box — Fix it from its own dashboard.',
    machine_unreachable: 'That box could not be reached.',
  };
  // Only these three statuses earn a line (parity and no_expectation are silent).
  var ATTENTION = { drift: true, unreported: true, unreachable: true };
  // The two inline styles the routing notice's action buttons carry, reused verbatim so this banner
  // reads as the same strip.
  var BTN_CSS = 'background:transparent;color:#e0af68;border:1px solid currentColor;padding:3px 10px;border-radius:4px;font-size:11px;cursor:pointer;font-weight:600;';
  var DISMISS_CSS = 'background:none;border:none;color:var(--fg-dim,#565f89);cursor:pointer;margin-left:auto;opacity:0.6;font-size:14px;';

  function shortHash(value) {
    var text = value == null ? '' : String(value);
    return text.length > 7 ? text.slice(0, 7) : text;
  }

  function boxName(box) {
    return (box && (box.displayName || box.machineId)) || 'box';
  }

  // A Memda-host row is folded into the same clause as its CTM twin, marked with a
  // `(memda)` suffix so the owner can tell which host the row is about.
  function idLabel(id, hostName) {
    return hostName === 'memda' ? id + ' (memda)' : id;
  }

  function hasAttention(box) {
    return Boolean(box) && ATTENTION[box.status] === true;
  }

  function anyAttention(poolDrift) {
    var boxes = poolDrift && Array.isArray(poolDrift.boxes) ? poolDrift.boxes : [];
    for (var i = 0; i < boxes.length; i += 1) {
      if (hasAttention(boxes[i])) return true;
    }
    return false;
  }

  function hostFixable(host) {
    if (!host || !Array.isArray(host.missing)) return false;
    for (var i = 0; i < host.missing.length; i += 1) {
      if (host.missing[i] && host.missing[i].fixable === true) return true;
    }
    return false;
  }

  // A box offers Fix only when some missing row is installable (an entry with a `spec`). An
  // `extra`-only drift, a `needs_source` row, an `unreported` or an `unreachable` box has no Fix.
  function boxFixable(box) {
    if (!box || !box.hosts) return false;
    return hostFixable(box.hosts.ctm) || hostFixable(box.hosts.memda);
  }

  // One mismatch row -> its clause. A dirty checkout on the expected commit reads
  // "<id> has local changes"; otherwise the expected/has pair shows a 7-char commit, or the version
  // when there is no commit on either side.
  function mismatchClause(row, hostName) {
    var expected = (row && row.expected) || {};
    var actual = (row && row.actual) || {};
    if (actual.dirty === true) return idLabel(row.id, hostName) + ' has local changes';
    var hasCommit = Boolean(expected.commit) || Boolean(actual.commit);
    var shownExpected = hasCommit ? shortHash(expected.commit) : (expected.version == null ? '' : String(expected.version));
    var shownActual = hasCommit ? shortHash(actual.commit) : (actual.version == null ? '' : String(actual.version));
    return 'different version ' + idLabel(row.id, hostName) + ' (expected ' + shownExpected + ', has ' + shownActual + ')';
  }

  // The line for one box, or null when the box is silent (parity / no_expectation).
  function driftLine(box) {
    if (!box) return null;
    var name = boxName(box);
    if (box.status === 'unreported') {
      return { machineId: box.machineId, fixable: false, text: 'update CTM on ' + name + ' to report plugins' };
    }
    if (box.status === 'unreachable') {
      return { machineId: box.machineId, fixable: false, text: name + ': not reachable' };
    }
    if (box.status !== 'drift') return null;

    var hosts = box.hosts || {};
    var missingIds = [];
    var extraIds = [];
    var mismatches = [];
    var needsSource = false;
    var order = ['ctm', 'memda'];
    for (var h = 0; h < order.length; h += 1) {
      var hostName = order[h];
      var host = hosts[hostName];
      if (!host) continue;
      var missingRows = Array.isArray(host.missing) ? host.missing : [];
      for (var i = 0; i < missingRows.length; i += 1) {
        if (!missingRows[i]) continue;
        missingIds.push(idLabel(missingRows[i].id, hostName));
        if (missingRows[i].fixable !== true) needsSource = true;
      }
      var extraRows = Array.isArray(host.extra) ? host.extra : [];
      for (var j = 0; j < extraRows.length; j += 1) {
        if (extraRows[j]) extraIds.push(idLabel(extraRows[j].id, hostName));
      }
      var mismatchRows = Array.isArray(host.mismatch) ? host.mismatch : [];
      for (var k = 0; k < mismatchRows.length; k += 1) {
        if (mismatchRows[k]) mismatches.push(mismatchClause(mismatchRows[k], hostName));
      }
    }

    var clauses = [];
    if (missingIds.length) clauses.push('missing ' + missingIds.join(', '));
    if (extraIds.length) clauses.push('extra ' + extraIds.join(', '));
    for (var m = 0; m < mismatches.length; m += 1) clauses.push(mismatches[m]);
    if (needsSource) clauses.push(MISSING_SOURCE);
    if (box.pendingRestart === true) clauses.push('restart pending');
    if (!clauses.length) return null;

    return { machineId: box.machineId, fixable: boxFixable(box), text: name + ': ' + clauses.join('; ') };
  }

  // One row per drifted/unreported/unreachable box, in the report's own order (already sorted by
  // displayName in drift.js). The richer row shape carries the machineId and fixability the mount
  // needs; noticeLines() is the plain-text view the acceptance tests name.
  function noticeRows(poolDrift) {
    var boxes = poolDrift && Array.isArray(poolDrift.boxes) ? poolDrift.boxes : [];
    var rows = [];
    for (var i = 0; i < boxes.length; i += 1) {
      var row = driftLine(boxes[i]);
      if (row) rows.push(row);
    }
    return rows;
  }

  function noticeLines(poolDrift) {
    return noticeRows(poolDrift).map(function (row) { return row.text; });
  }

  // The dismissal policy. All storage access is wrapped so a throwing localStorage
  // (Safari private mode, a sandboxed frame) never breaks the render.
  function storageOf(storage) {
    if (storage) return storage;
    if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
    return null;
  }

  function readDismissed(storage) {
    try {
      var store = storageOf(storage);
      return store ? store.getItem(DISMISS_KEY) : null;
    } catch (error) {
      /* expected: a storage that throws on read (private mode, a disabled localStorage) only means
         one cannot tell whether this episode was dismissed -- the banner then shows, which is the
         safe default for a warning the owner may never have seen. */
      return null;
    }
  }

  function writeDismissed(storage, value) {
    try {
      var store = storageOf(storage);
      if (!store) return;
      if (value == null) store.removeItem(DISMISS_KEY);
      else store.setItem(DISMISS_KEY, value);
    } catch (error) {
      /* expected: a storage that throws on write (quota, private mode) only means the dismissal
         does not survive a reload; the caller still hides the banner for this session. */
    }
  }

  // With attention, hidden only while the stored key equals this episode's key; a changed
  // key shows again. With no attention, the stored key is cleared so the NEXT episode shows.
  function shouldShow(poolDrift, storage) {
    if (!anyAttention(poolDrift)) {
      writeDismissed(storage, null);
      return false;
    }
    return readDismissed(storage) !== (poolDrift && poolDrift.key);
  }

  function dismiss(poolDrift, storage) {
    if (!poolDrift || !anyAttention(poolDrift)) return false;
    writeDismissed(storage, poolDrift.key);
    return true;
  }

  // The Fix result text the banner shows. Prefer the server's own sentence; otherwise
  // summarise a ReconcileSummary. A string payload is used as-is.
  function fixResultText(payload) {
    if (typeof payload === 'string') return payload;
    if (!payload || typeof payload !== 'object') return '';
    if (typeof payload.result === 'string' && payload.result) return payload.result;
    if (typeof payload.message === 'string' && payload.message) return payload.message;
    // A named refusal (a Fix for a peer with no owner channel, an unreachable box, a
    // non-owner caller) reads as its short plain line — never the generic failure.
    if (typeof payload.code === 'string' && FIX_CODE_TEXT[payload.code]) return FIX_CODE_TEXT[payload.code];
    // A self Fix and a FORWARDED Fix carry the same `summary` (the peer's own ReconcileSummary); the
    // older `reconcile` spelling is kept. Reading either is "render a forwarded success as for self".
    var summary = payload.reconcile && typeof payload.reconcile === 'object' ? payload.reconcile
      : (payload.summary && typeof payload.summary === 'object' ? payload.summary : payload);
    var parts = [];
    if (Array.isArray(summary.installed) && summary.installed.length) parts.push('installed ' + summary.installed.length);
    if (Array.isArray(summary.needsSource) && summary.needsSource.length) parts.push('needs source: ' + summary.needsSource.join(', '));
    if (Array.isArray(summary.failed) && summary.failed.length) {
      parts.push('failed: ' + summary.failed.map(function (row) {
        if (row && row.id) return row.id + ' (' + (row.code || 'install_failed') + ')';
        return (row && row.code) || 'install_failed';
      }).join(', '));
    }
    if (summary.pendingRestart === true) parts.push('restart pending');
    return parts.join('; ');
  }

  function defaultFetchJson(url, options) {
    return fetch(url, options).then(function (res) {
      if (!res.ok) throw new Error('http ' + res.status);
      return res.json();
    });
  }

  function defaultPostJson(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () {
        /* expected: a non-JSON error body (an empty 502 page) is not fatal -- the caller reads
           ok/status and reports the failure without the server's detail rather than throwing here. */
        return {};
      }).then(function (json) {
        return { ok: res.ok, status: res.status, json: json };
      });
    });
  }

  function mount(options) {
    var opts = options || {};
    var root = opts.root;
    if (!root) return null;
    var doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return null;
    var storage = opts.storage;
    var pollMs = opts.pollMs == null ? DEFAULT_POLL_MS : opts.pollMs;
    var fetchJson = opts.fetchJson || defaultFetchJson;
    var postJson = opts.postJson || defaultPostJson;
    var timer = null;
    var current = null;
    var resultEl = null;

    function el(tag, css, text) {
      var node = doc.createElement(tag);
      if (css) node.style.cssText = css;
      if (text != null) node.textContent = text;
      return node;
    }

    function clear() {
      while (root.firstChild) root.removeChild(root.firstChild);
      root.style.display = 'none';
      resultEl = null;
    }

    function showResult(text) {
      if (!resultEl) return;
      resultEl.textContent = text || '';
    }

    function runFix(machineId, button) {
      if (button) button.disabled = true;
      postJson(FIX_URL, { machineId: machineId }).then(function (res) {
        var payload = res && Object.prototype.hasOwnProperty.call(res, 'json') ? res.json : res;
        var ok = !(res && res.ok === false);
        var text = fixResultText(payload) || (ok ? FIX_REQUESTED : FIX_FAILED);
        showResult(text);
      }).catch(function (error) {
        /* expected: a fix request that never reaches the server (offline, a thrown fetch) is
           reported to the owner as text in the banner -- never a silent no-op and never an
           unhandled rejection; the poll re-reads the drift on its next tick either way. */
        showResult(error && error.message ? FIX_FAILED + ' ' + error.message : FIX_FAILED);
      });
    }

    function render(data) {
      current = data;
      clear();
      // A failed read renders NOTHING ("never block"): no error banner, no stale text.
      if (!data || data.ok === false || !Array.isArray(data.boxes)) return;
      if (!shouldShow(data, storage)) return;
      var rows = noticeRows(data);
      if (!rows.length) return;

      root.style.display = 'flex';
      for (var i = 0; i < rows.length; i += 1) {
        var row = rows[i];
        var rowEl = el('div', 'display:flex;align-items:center;gap:8px;');
        rowEl.appendChild(el('span', 'flex:1 1 auto;min-width:0;overflow-wrap:anywhere;', row.text));
        if (row.fixable) {
          var fix = el('button', BTN_CSS, 'Fix');
          fix.type = 'button';
          fix.setAttribute('data-fix-machine', String(row.machineId == null ? '' : row.machineId));
          fix.addEventListener('click', (function (machineId, button) {
            return function () { runFix(machineId, button); };
          })(row.machineId, fix));
          rowEl.appendChild(fix);
        }
        root.appendChild(rowEl);
      }

      var footer = el('div', 'display:flex;align-items:center;gap:8px;');
      var howTo = el('a', 'text-decoration:underline;color:inherit;cursor:pointer;', 'How to fix');
      howTo.href = HOW_TO_FIX_HREF;
      howTo.setAttribute('data-plugin-parity-howto', '1');
      footer.appendChild(howTo);
      resultEl = el('span', 'flex:1 1 auto;min-width:0;overflow-wrap:anywhere;', '');
      resultEl.setAttribute('data-plugin-parity-result', '1');
      footer.appendChild(resultEl);
      var dismissBtn = el('button', DISMISS_CSS, '✕');
      dismissBtn.type = 'button';
      dismissBtn.setAttribute('aria-label', 'Dismiss');
      dismissBtn.setAttribute('data-plugin-parity-dismiss', '1');
      dismissBtn.addEventListener('click', function () {
        dismiss(current, storage);
        clear();
      });
      footer.appendChild(dismissBtn);
      root.appendChild(footer);
    }

    function refresh() {
      return Promise.resolve()
        .then(function () { return fetchJson(POOL_URL); })
        .then(function (data) { render(data); })
        .catch(function () {
          /* expected: a failed drift read renders nothing -- no error banner, no stale text;
             the next poll simply tries again, and the routing notice already owns the
             "can't reach the server" message. */
          clear();
        });
    }

    refresh();
    if (pollMs > 0 && typeof setInterval === 'function') timer = setInterval(refresh, pollMs);
    return {
      refresh: refresh,
      stop: function () { if (timer) clearInterval(timer); timer = null; },
    };
  }

  var api = Object.freeze({
    noticeLines: noticeLines,
    noticeRows: noticeRows,
    shouldShow: shouldShow,
    dismiss: dismiss,
    mount: mount,
    fixResultText: fixResultText,
  });
  var root = typeof window !== 'undefined' ? window : globalThis;
  root.CTMPluginParityNotice = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
