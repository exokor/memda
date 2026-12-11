'use strict';
// Memda System view.
//
// System used to be three legacy tabs behind the adapter's `tabsView('system', ...)` —
// `MD.renderStatus` (a daemon/status card wall, plus `renderStatusContent`'s
// channels-settings and shadow-training panels), `MD.renderHealth` (the integrity
// repair buttons) and `MD.renderListening` — and, separately, `MD.renderEval`, the
// whole eval UI. They were deleted (Listening outright); what is
// left is ONE native view:
//
//   Daemon          who is running: pid, uptime, version, the responder verdict
//                   (mode + which rung decided it) and the code generation this
//                   process loaded vs. what is on disk (boot/head sha, build hash).
//   Scheduler jobs  the internal scheduler's jobs, one row each: pool, last run,
//                   last ok, next eligible, consecutive failures, last error.
//   Maintenance     the four maintenance operations as buttons. Each opens an
//                   inline confirm; confirming POSTs it and the result is rendered
//                   verbatim as preformatted text. Rebuild source index defaults to
//                   a DRY RUN — applying it for real is an explicit opt-out.
//   MCP tool usage  the last 30 days of Memda MCP tool calls, per tool.
//
// This is a NATIVE shell view (not a legacy view adapter): it takes its transport
// from `ctx.api`, threads `ctx.signal` into every read, and drops every stale write
// on `ctx.isCurrent()`, exactly like views/jobs.js and views/memory.js. Server
// strings — job names, error messages, maintenance output — reach the DOM through
// textContent only, so hostile markup stays inert text.
//
// UMD wrapper mirrors public/js/memda/shell.js: browser global
// (`window.MemdaSystemView`) and Node `require` for unit tests.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaSystemView = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  // The window the surface asks for. The route clamps to 1..90 and the store
  // is the single clamp authority, so the view sends the plain number.
  var USAGE_DAYS = 30;

  // The four actions the route owns (lib/maintenance-actions.js ACTION_NAMES).
  // `dryRun` marks the one that writes: its confirm step offers "Dry run" first and
  // defaults to it, because the tool itself tells the caller to dry-run before writing.
  var ACTIONS = [
    {
      id: 'rebuild-source-index',
      label: 'Rebuild source index',
      hint: 'Re-index every source document into the brain.',
      dryRun: true,
    },
    {
      id: 'repair-scan',
      label: 'Repair scan',
      hint: 'Scan the brain for integrity issues and report them.',
    },
    {
      id: 'dedup-scan',
      label: 'Dedup scan',
      hint: 'Report groups of near-duplicate memories. Never archives.',
    },
    {
      id: 'export-brain',
      label: 'Export brain',
      hint: 'Render the brain as markdown files.',
    },
  ];

  var SCHEDULER_HEADERS = ['Job', 'Pool', 'Last run', 'Last ok', 'Next eligible', 'Failures', 'Last error'];
  var USAGE_HEADERS = ['Tool', 'Calls', 'Errors', 'Total time', 'Average time'];

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // Absent is shown as a dash, never as "undefined"/"null": a status surface that
  // prints the string "null" reads like a value.
  function dash(value) {
    if (value === undefined || value === null) return '—';
    var text = String(value);
    return text === '' ? '—' : text;
  }

  function formatInt(value) {
    var n = Number(value);
    if (!isFinite(n)) return '—';
    return String(Math.round(n));
  }

  function formatMs(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 0) return '—';
    if (n < 1000) return Math.round(n) + ' ms';
    var seconds = n / 1000;
    if (seconds < 60) return Math.round(seconds * 10) / 10 + ' s';
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm ' + Math.round(seconds % 60) + 's';
    return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
  }

  // Process uptime is seconds; the surface says it in the units an owner reads.
  function formatSeconds(value) {
    var n = Number(value);
    if (!isFinite(n) || n < 0) return '—';
    var total = Math.floor(n);
    var days = Math.floor(total / 86400);
    var hours = Math.floor((total % 86400) / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    var seconds = total % 60;
    if (days > 0) return days + 'd ' + hours + 'h ' + minutes + 'm';
    if (hours > 0) return hours + 'h ' + minutes + 'm';
    if (minutes > 0) return minutes + 'm ' + seconds + 's';
    return seconds + 's';
  }

  function absoluteTime(ms) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    return new Date(n).toLocaleString();
  }

  function relativeTime(ms, nowMs) {
    var n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    var diff = n - (nowMs == null ? Date.now() : nowMs);
    var future = diff > 0;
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

  // "10/18/2026, 9:15:00 AM (3m ago)" — the local instant, then how long ago.
  function timeText(ms, nowMs) {
    var absolute = absoluteTime(ms);
    if (!absolute) return '—';
    var relative = relativeTime(ms, nowMs);
    return relative ? absolute + ' (' + relative + ')' : absolute;
  }

  function errorText(error) {
    if (!error) return 'unknown error';
    return String(error.message || error);
  }

  function defRow(parent, label, value) {
    var line = el('div', 'md-system-def');
    line.appendChild(el('span', 'md-system-label', label));
    line.appendChild(el('span', 'md-system-value', value));
    parent.appendChild(line);
    return line;
  }

  function table(headers, className) {
    var node = el('table', className);
    var thead = el('thead');
    var headRow = el('tr');
    headers.forEach(function(text) { headRow.appendChild(el('th', null, text)); });
    thead.appendChild(headRow);
    var tbody = el('tbody');
    node.appendChild(thead);
    node.appendChild(tbody);
    return { node: node, tbody: tbody };
  }

  function section(titleText, className) {
    var node = el('section', 'md-system-section ' + className);
    node.appendChild(el('h3', 'md-system-section-title', titleText));
    var body = el('div', 'md-system-section-body');
    node.appendChild(body);
    return { node: node, body: body };
  }

  function stateLine(text) {
    return el('div', 'md-system-state', text);
  }

  function mount(container, ctx) {
    var api = ctx.api;
    var unmounted = false;
    // One generation counter per section, so a slow scheduler read can never cancel
    // the usage read that started after it.
    var seq = { system: 0, usage: 0 };

    function guard() {
      if (unmounted) return false;
      if (typeof ctx.isCurrent !== 'function') return true;
      return ctx.isCurrent();
    }

    var root = el('div', 'md-system');

    // System is the ONE home of the service-health panel. The slot is
    // created here and nowhere else — the chat column no longer carries one — and
    // memda.js's service-alert layer fills it. It sits above the header so
    // "is the daemon healthy?" is the first thing the view answers.
    var healthSlot = el('div', 'md-system-health');
    healthSlot.id = 'memda-service-alerts-slot';
    root.appendChild(healthSlot);

    var header = el('div', 'md-system-header');
    header.appendChild(el('h2', 'md-system-title', 'System'));
    var refresh = el('button', 'md-system-refresh', 'Refresh');
    refresh.type = 'button';
    header.appendChild(refresh);
    root.appendChild(header);

    // ---- Daemon -----------------------------------------------------------
    var daemon = section('Daemon', 'md-system-daemon');
    var daemonState = stateLine('Loading…');
    daemon.body.appendChild(daemonState);
    root.appendChild(daemon.node);

    // ---- Scheduler jobs ---------------------------------------------------
    var scheduler = section('Scheduler jobs', 'md-system-scheduler');
    var schedulerState = stateLine('Loading…');
    scheduler.body.appendChild(schedulerState);
    var schedulerTable = table(SCHEDULER_HEADERS, 'md-system-scheduler-table');
    schedulerTable.node.hidden = true;
    scheduler.body.appendChild(schedulerTable.node);
    // The scheduler keeps "last success" in memory only (lib/scheduler.js persists
    // run/error state, not the success instant), so this column is empty until the
    // job completes once in the running process. Say so instead of letting a dash
    // read like a failed read.
    scheduler.body.appendChild(el(
      'p',
      'md-system-note',
      'Last ok is in-memory: it stays empty until the job succeeds in the running process.'
    ));
    root.appendChild(scheduler.node);

    // ---- Maintenance ------------------------------------------------------
    var maintenance = section('Maintenance', 'md-system-maintenance');
    ACTIONS.forEach(function(action) {
      var item = el('div', 'md-system-action');
      item.setAttribute('data-action', action.id);

      var head = el('div', 'md-system-action-head');
      head.appendChild(el('span', 'md-system-action-label', action.label));
      head.appendChild(el('span', 'md-system-action-hint', action.hint));
      var runButton = el('button', 'md-system-action-run', 'Run');
      runButton.type = 'button';
      head.appendChild(runButton);
      item.appendChild(head);

      var confirm = el('div', 'md-system-action-confirm');
      confirm.hidden = true;
      confirm.appendChild(el(
        'p',
        'md-system-confirm-question',
        action.dryRun ? 'Run ' + action.label + '? It writes Memda state.' : 'Run ' + action.label + '?'
      ));

      // Only the writing action has anything to opt out of; the other three report.
      var dryRunInput = null;
      if (action.dryRun) {
        var dryRunLabel = el('label', 'md-system-confirm-dryrun');
        dryRunInput = el('input', 'md-system-confirm-dryrun-input');
        dryRunInput.type = 'checkbox';
        dryRunInput.checked = true;
        dryRunLabel.appendChild(dryRunInput);
        dryRunLabel.appendChild(el('span', null, 'Dry run (report only)'));
        confirm.appendChild(dryRunLabel);
      }

      var goButton = el('button', 'md-system-confirm-go', action.dryRun ? 'Run dry run' : 'Run');
      goButton.type = 'button';
      var cancelButton = el('button', 'md-system-confirm-cancel', 'Cancel');
      cancelButton.type = 'button';
      confirm.appendChild(goButton);
      confirm.appendChild(cancelButton);
      item.appendChild(confirm);

      var result = el('pre', 'md-system-result');
      result.hidden = true;
      item.appendChild(result);

      var busy = false;

      runButton.onclick = function() { confirm.hidden = !confirm.hidden; };
      cancelButton.onclick = function() { confirm.hidden = true; };

      // The dry-run checkbox changes what the button promises, so "Run dry run" is
      // never shown while the request would write.
      if (dryRunInput) {
        dryRunInput.onchange = function() {
          goButton.textContent = dryRunInput.checked ? 'Run dry run' : 'Run for real';
        };
      }

      goButton.onclick = function() {
        if (busy) return;
        busy = true;
        goButton.disabled = true;
        result.hidden = false;
        result.textContent = 'Running…';

        var body = { confirm: true };
        if (action.dryRun) body.dry_run = dryRunInput ? !!dryRunInput.checked : true;

        api.post('/system/maintenance/' + action.id, body, { signal: ctx.signal })
          .then(function(payload) {
            if (!guard()) return;
            busy = false;
            goButton.disabled = false;
            var data = payload && Object.prototype.hasOwnProperty.call(payload, 'data') ? payload.data : payload;
            result.textContent = JSON.stringify(data === undefined ? null : data, null, 2);
          })
          .catch(function(error) {
            if (!guard()) return;
            busy = false;
            goButton.disabled = false;
            // REPORT: the action's own failure line, kept next to the button that ran it.
            result.textContent = 'Failed: ' + errorText(error);
          });
      };

      maintenance.body.appendChild(item);
    });
    root.appendChild(maintenance.node);

    // ---- MCP tool usage ---------------------------------------------------
    var usage = section('MCP tool usage', 'md-system-usage');
    var usageCaption = el('div', 'md-system-usage-caption');
    usage.body.appendChild(usageCaption);
    var usageState = stateLine('Loading…');
    usage.body.appendChild(usageState);
    var usageTable = table(USAGE_HEADERS, 'md-system-usage-table');
    usageTable.node.hidden = true;
    usage.body.appendChild(usageTable.node);
    root.appendChild(usage.node);

    container.appendChild(root);

    // After mount, ask the panel to paint the health panel into the slot it
    // just created. The layer lives in memda.js and is reached the way this module
    // reaches every panel-wide hook (`window.MD`, resolved lazily — memda.js loads
    // after the views, so the read must not happen at module scope). Absent (a
    // surface that does not load the panel, or a unit test) it is a no-op.
    function refreshServiceHealthPanel() {
      var panel = typeof window !== 'undefined' ? window.MD : null;
      if (!panel || typeof panel.refreshServiceAlerts !== 'function') return;
      try {
        panel.refreshServiceAlerts();
      } catch (error) {
        // REPORT: the health panel is an addition to the System view; a failure to
        // paint it must not take the daemon/scheduler/usage sections down with it.
        console.warn('[memda-system] health panel refresh failed:', error && error.message ? error.message : error);
      }
    }

    refreshServiceHealthPanel();

    function renderDaemon(payload) {
      clear(daemon.body);
      var info = payload && payload.daemon;
      if (!info) {
        daemon.body.appendChild(stateLine('The daemon did not report its status.'));
        return;
      }
      defRow(daemon.body, 'PID', dash(info.pid));
      defRow(daemon.body, 'Uptime', formatSeconds(info.uptime));
      defRow(daemon.body, 'Version', dash(info.version));
      defRow(
        daemon.body,
        'Responder',
        info.responder_mode
          ? String(info.responder_mode) + (info.responder_source ? ' (' + info.responder_source + ')' : '')
          : '—'
      );
      var code = info.code || {};
      defRow(daemon.body, 'Boot SHA', dash(code.boot_sha));
      defRow(daemon.body, 'Head SHA', dash(code.head_sha));
      defRow(daemon.body, 'Build hash', dash(code.build_hash));
      defRow(daemon.body, 'Disk build hash', dash(code.disk_build_hash));
      defRow(daemon.body, 'Code stale', code.stale ? 'yes' : 'no');
    }

    function renderScheduler(payload) {
      clear(schedulerTable.tbody);
      var rows = (payload && payload.scheduler) || [];
      schedulerTable.node.hidden = rows.length === 0;
      schedulerState.textContent = rows.length === 0
        ? 'No scheduler jobs are running in this process.'
        : '';
      schedulerState.hidden = rows.length > 0;
      var nowMs = Date.now();
      rows.forEach(function(job) {
        var tr = el('tr', 'md-system-scheduler-row');
        tr.appendChild(el('td', 'md-system-scheduler-name', dash(job && job.name)));
        tr.appendChild(el('td', null, dash(job && job.pool)));
        tr.appendChild(el('td', null, job && job.last_run_at ? timeText(job.last_run_at, nowMs) : '—'));
        tr.appendChild(el('td', null, job && job.last_ok_at ? timeText(job.last_ok_at, nowMs) : '—'));
        tr.appendChild(el('td', null, job && job.next_eligible_at ? timeText(job.next_eligible_at, nowMs) : '—'));
        tr.appendChild(el('td', null, formatInt((job && job.consecutive_failures) || 0)));
        tr.appendChild(el('td', 'md-system-scheduler-error', job && job.last_error ? String(job.last_error) : '—'));
        schedulerTable.tbody.appendChild(tr);
      });
    }

    function renderUsage(payload) {
      clear(usageTable.tbody);
      var rows = (payload && payload.rows) || [];
      usageCaption.textContent = payload && payload.since_day
        ? 'Since ' + payload.since_day + ' — the last ' + USAGE_DAYS + ' days.'
        : 'The last ' + USAGE_DAYS + ' days.';
      usageTable.node.hidden = rows.length === 0;
      usageState.hidden = rows.length > 0;
      usageState.textContent = 'No MCP tool calls in this window.';
      rows.forEach(function(entry) {
        var tr = el('tr', 'md-system-usage-row');
        tr.appendChild(el('td', 'md-system-usage-tool', dash(entry && entry.tool)));
        tr.appendChild(el('td', null, formatInt((entry && entry.calls) || 0)));
        tr.appendChild(el('td', null, formatInt((entry && entry.errors) || 0)));
        tr.appendChild(el('td', null, formatMs((entry && entry.total_ms) || 0)));
        tr.appendChild(el('td', null, formatMs((entry && entry.avg_ms) || 0)));
        usageTable.tbody.appendChild(tr);
      });
    }

    function loadSystem() {
      var mySeq = ++seq.system;
      return api.get('/system', { signal: ctx.signal })
        .then(function(payload) {
          if (!guard() || mySeq !== seq.system) return;
          renderDaemon(payload);
          renderScheduler(payload);
        })
        .catch(function(error) {
          if (!guard() || mySeq !== seq.system) return;
          // REPORT: a failed read names itself in place, so the other two sections
          // still show whatever they read.
          clear(daemon.body);
          daemon.body.appendChild(stateLine('Could not read the daemon status: ' + errorText(error)));
          clear(schedulerTable.tbody);
          schedulerTable.node.hidden = true;
          schedulerState.hidden = false;
          schedulerState.textContent = 'Scheduler jobs are unavailable: ' + errorText(error);
        });
    }

    function loadUsage() {
      var mySeq = ++seq.usage;
      return api.get('/mcp/usage?days=' + USAGE_DAYS, { signal: ctx.signal })
        .then(function(payload) {
          if (!guard() || mySeq !== seq.usage) return;
          renderUsage(payload);
        })
        .catch(function(error) {
          if (!guard() || mySeq !== seq.usage) return;
          clear(usageTable.tbody);
          usageTable.node.hidden = true;
          usageState.hidden = false;
          usageState.textContent = 'Could not read the MCP tool usage: ' + errorText(error);
        });
    }

    function reload() {
      // Both loaders report a failed read in place and resolve either way, so there
      // is nothing to swallow here: the reload is just the two reads running together.
      return Promise.all([loadSystem(), loadUsage()]);
    }

    refresh.onclick = function() { reload(); };

    reload();

    return {
      unmount: function() {
        unmounted = true;
        seq.system += 1;
        seq.usage += 1;
      },
    };
  }

  return {
    id: 'system',
    title: 'System',
    mount: mount,
  };
});
