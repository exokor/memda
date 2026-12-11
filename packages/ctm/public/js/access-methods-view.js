// public/js/access-methods-view.js — the PURE half of the "Access methods" group.
//
// The PURE half of the "Access methods" group: string in, string out. It reads the `GET /api/access-methods`
// body and builds the markup the desktop Machines page and the phone both mount.
// It touches no DOM, no storage and no network, and it never reads a clock except the guarded `kit.now`
// fallback the shared presenters already use (public/js/machine-access-shared.js's `accessAgoText`).
//
// ONE notice emitter: every notice renders through `accessNoticeHtml`, which ALWAYS carries a
// dismiss button `[data-access-dismiss="<fingerprint>"]` with a non-empty fingerprint. `tests/
// access-methods-notices.test.js` renders every notice kind through it and scans this file, failing if any
// element carrying a notice class or a live-region role is emitted outside `accessNoticeHtml`
// (the two ACCESS_NOTICE_HTML_START/END markers bound that region).
//
// The group leads with the ONE choice of two modes, then a CLOSED "Advanced" disclosure with the
// per-method rows, then the "Recent changes" fold. Every interactive control is a `data-` attribute the
// mount step binds (no inline handlers). Mobile: switches are buttons at least 44 px tall via
// `ACCESS_METHODS_CSS`, which the mount step injects.

(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AccessMethodsView = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Fixed mode copy — the fallback when the descriptor has not yet carried `modeOptions`.
  var MODE_COPY = {
    lan: {
      label: 'On my home network (LAN): connect both ways',
      exposes: 'Other pool boxes on the same network can open this box, and this box can open them. '
        + 'If you turned them on, the tailnet address, relay and tunnels also work (see Advanced).',
    },
    away: {
      label: 'Away from home: outbound only (no tunnel)',
      exposes: 'This box opens no door to anyone. It only dials out to the pool, and the pool reaches it '
        + 'through those connections. The tailnet address, local network, announce, relay and tunnels are all off.',
    },
  };
  var MODE_ORDER = ['lan', 'away'];
  var RESTART_LINE = 'Switching needs a restart of CTM on this box';

  // State chips.
  var STATE_LABELS = { on: 'On', off: 'Off', blocked: 'Blocked by outbound-only', unknown: 'Unknown' };
  // `source.kind` in plain words.
  var SOURCE_KIND_WORDS = {
    env: 'Set in', env_flag: 'Set in', db: 'Set in', file: 'Set in', plugin: 'Set in',
    launchagent: 'Set in', external: 'Set in', derived: 'Derived from',
  };
  // Labels, for a change-ledger row or a row whose label is missing.
  var METHOD_LABELS = {
    outbound_only: 'Outbound-only', pool_links: 'Pool links', tailnet_bind: 'Tailnet address',
    lan_listener: 'Local network', mdns: 'Announce on local network', relay: 'Relay',
    dev_tunnel: 'Dev tunnel', tailscale_serve: 'Tailscale serve / funnel',
  };
  // Notice kinds — the meta-test iterates this list.
  var NOTICE_KINDS = Object.freeze([
    'restart', 'after_restart_path', 'revert_countdown', 'conflict', 'blocked', 'unreachable', 'off_home_lan',
  ]);
  var AUDIENCE_WORDS = {
    nobody: 'nothing', this_machine: 'this machine only', pool_links: 'connections it opens to pool members',
    lan: 'the local network', tailnet: 'your tailnet', internet: 'the internet',
  };

  function text(value) { return String(value == null ? '' : value); }
  function isRecord(value) { return !!value && typeof value === 'object' && !Array.isArray(value); }
  function lcFirst(value) { var s = text(value); return s ? s.charAt(0).toLowerCase() + s.slice(1) : s; }

  /** The local escaper — byte-identical to the pool module's map (never emits raw untrusted text). */
  function esc(value) {
    return text(value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }
  /** The caller's own escaper when it supplies one (`kit.esc`), else the local map. */
  function escFor(kit) { return kit && typeof kit.esc === 'function' ? kit.esc : esc; }

  function methodLabel(id) {
    var value = text(id);
    if (METHOD_LABELS[value]) return METHOD_LABELS[value];
    if (value.indexOf('ssh_forward:') === 0) return 'Forward ' + value.slice('ssh_forward:'.length);
    return value || 'Method';
  }
  function stateLabel(state) { return STATE_LABELS[text(state)] || STATE_LABELS.unknown; }
  function applyTag(apply) { return text(apply) === 'restart' ? 'After restart' : 'Now'; }
  function sourceWords(source) {
    var s = isRecord(source) ? source : {};
    var lead = SOURCE_KIND_WORDS[text(s.kind)] || 'Set in';
    var where = text(s.where);
    return where ? lead + ' ' + where : lead;
  }
  function audienceWords(audience) { return AUDIENCE_WORDS[text(audience)] || text(audience); }

  /** `kind + ':' + machineId + ':' + the facts the notice states`, facts sorted so it is stable. */
  function accessNoticeFingerprint(kind, machineId, facts) {
    var list = Array.isArray(facts) ? facts.slice() : (facts == null || facts === '' ? [] : [facts]);
    var fact = list.map(text).sort().join(',');
    return text(kind) + ':' + text(machineId) + ':' + fact;
  }

  /** m:ss for a revert deadline (120 s reads "2:00"); clamped at 0:00 once past. */
  function mmss(deadline, now) {
    var d = Number(deadline);
    if (!Number.isFinite(d)) return '0:00';
    var n = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    var total = Math.floor(Math.max(0, d - n) / 1000);
    var s = total % 60;
    return Math.floor(total / 60) + ':' + (s < 10 ? '0' + s : String(s));
  }

  /** The calendar day of `now`, for the "machine id + day" fingerprint; '' when no clock is supplied. */
  function dayKey(now) {
    var n = Number(now);
    if (!Number.isFinite(n)) return '';
    try { return new Date(n).toISOString().slice(0, 10); } catch (error) { return ''; /* expected: an out-of-range clock has no day */ }
  }

  // --- ACCESS_NOTICE_HTML_START -----------------------------------------------------------------
  // The ONE place notice markup is emitted. Any `class="…notice…"` or `role="status"|"alert"` in this
  // file must sit between these markers (the meta-test enforces it).
  /**
   * @param {{kind:string, text:string, fingerprint:string, actions?:{action:string,label:string,
   *   changeId?:string, mode?:string, method?:string}[]}} notice
   */
  function accessNoticeHtml(notice) {
    var n = isRecord(notice) ? notice : {};
    var kind = text(n.kind) || 'notice';
    // The fingerprint is ALWAYS non-empty, so the dismiss control is always addressable.
    var fingerprint = text(n.fingerprint) || (kind + ':unspecified');
    var actions = Array.isArray(n.actions) ? n.actions : [];
    // The countdown and the unreachable notice change what the owner can do next: they interrupt.
    var role = (kind === 'revert_countdown' || kind === 'unreachable') ? 'alert' : 'status';
    return '<div class="mpc-note access-notice" role="' + role + '" data-access-notice data-kind="' + esc(kind) + '"'
      + ' data-fingerprint="' + esc(fingerprint) + '">'
      + '<span class="access-notice-text">' + esc(n.text) + '</span>'
      + actions.map(noticeActionHtml).join('')
      + '<button type="button" class="mpc-btn access-notice-dismiss" data-access-dismiss="' + esc(fingerprint) + '"'
      + ' title="Dismiss" aria-label="Dismiss this notice">&times;</button>'
      + '</div>';
  }
  function noticeActionHtml(action) {
    var a = isRecord(action) ? action : {};
    var extra = '';
    if (a.changeId) extra += ' data-change-id="' + esc(a.changeId) + '"';
    if (a.mode) extra += ' data-mode="' + esc(a.mode) + '"';
    if (a.method) extra += ' data-method="' + esc(a.method) + '"';
    return '<button type="button" class="mpc-btn access-notice-action" data-access-action="' + esc(a.action) + '"' + extra + '>'
      + esc(a.label) + '</button>';
  }
  // --- ACCESS_NOTICE_HTML_END -------------------------------------------------------------------

  /**
   * Build the notice set from the descriptor and drop the ones the owner dismissed. Notice text
   * uses the fixed sentences; the box is named by `kit.machineLabel`/`kit.machineId`, never a
   * literal host.
   */
  function accessNoticesFor(view, kit) {
    var v = isRecord(view) ? view : {};
    var k = isRecord(kit) ? kit : {};
    var dismissed = isRecord(k.dismissed) ? k.dismissed : {};
    var machineId = text(k.machineId || v.instanceId);
    var boxName = text(k.machineLabel) || machineId || 'this box';
    var methods = Array.isArray(v.methods) ? v.methods : [];
    var mode = isRecord(v.mode) ? v.mode : {};
    var offHomeLan = isRecord(v.offHomeLan) ? v.offHomeLan : null;
    var preview = isRecord(k.preview) ? k.preview : null;
    var out = [];

    // unreachable: the GET failed with machine_unreachable.
    if (text(k.error || v.error) === 'machine_unreachable' || v.unreachable === true) {
      out.push({
        kind: 'unreachable',
        text: 'Can\'t reach ' + boxName + ' right now: its links are down. Settings show when it reconnects.',
        fingerprint: accessNoticeFingerprint('unreachable', machineId, [machineId, dayKey(k.now)]),
        actions: [],
      });
    }

    // restart: any row pendingRestart.
    var pendingRows = methods.filter(function (r) { return r && r.pendingRestart === true; });
    if (pendingRows.length) {
      out.push({
        kind: 'restart',
        text: 'Restart CTM on ' + boxName + ' to finish: '
          + pendingRows.map(function (r) { return text(r.label || methodLabel(r.id)); }).join(', ') + '.',
        fingerprint: accessNoticeFingerprint('restart', machineId, pendingRows.map(function (r) { return text(r.id); })),
        actions: [{ action: 'restart', label: 'Restart now' }],
      });
    }

    // blocked: outbound-only in force and at least one blocked row.
    var blockedRows = methods.filter(function (r) { return r && r.state === 'blocked'; });
    if (v.outboundOnly === true && blockedRows.length) {
      out.push({
        kind: 'blocked',
        text: 'Outbound-only is on, so ' + blockedRows.length + ' methods are off. Turn outbound-only off to use them.',
        fingerprint: accessNoticeFingerprint('blocked', machineId, blockedRows.map(function (r) { return text(r.id); })),
        actions: [],
      });
    }

    // conflict: each descriptor conflict, verbatim.
    (Array.isArray(v.conflicts) ? v.conflicts : []).forEach(function (c) {
      if (!isRecord(c)) return;
      var facts = [text(c.kind)].concat((Array.isArray(c.methods) ? c.methods : []).map(text));
      out.push({
        kind: 'conflict',
        text: text(c.text),
        fingerprint: accessNoticeFingerprint('conflict', machineId, facts),
        actions: [],
      });
    });

    // after-restart path: a pending change while the caller came in over the tailnet.
    if (preview && preview.restartNeeded === true && text(preview.callerPath) === 'tailnet') {
      var remaining = Array.isArray(preview.remainingAudiences)
        ? preview.remainingAudiences.map(audienceWords).join(', ')
        : text(preview.remaining);
      out.push({
        kind: 'after_restart_path',
        text: 'After the restart this page opens on ' + boxName + ' only through '
          + (remaining || 'the connections it opens') + '.',
        fingerprint: accessNoticeFingerprint('after_restart_path', machineId, [text(preview.changeId)]),
        actions: [],
      });
    }

    // Revert countdown: an unconfirmed server-side revert deadline.
    if (preview && preview.revertDeadline != null && Number.isFinite(Number(preview.revertDeadline))
      && preview.confirmedAt == null && preview.revertedAt == null) {
      out.push({
        kind: 'revert_countdown',
        text: 'This change cut off the way you are connected. It undoes itself in '
          + mmss(preview.revertDeadline, k.now) + ' unless you keep it.',
        fingerprint: accessNoticeFingerprint('revert_countdown', machineId, [text(preview.changeId)]),
        actions: [
          { action: 'keep', label: 'Keep this change', changeId: text(preview.changeId) },
          { action: 'undo', label: 'Undo now', changeId: text(preview.changeId) },
        ],
      });
    }

    // Off home LAN: the signal is set and the stored mode is still `lan`.
    if (offHomeLan && offHomeLan.signal && text(mode.stored || 'lan') === 'lan') {
      out.push({
        kind: 'off_home_lan',
        text: 'This box looks like it is away from your home network. Switch to outbound only (no tunnel)?',
        fingerprint: accessNoticeFingerprint('off_home_lan', machineId, [machineId, text(offHomeLan.signal)]),
        actions: [{ action: 'preview_mode', label: 'Preview the switch', mode: 'away' }],
      });
    }

    // The store is `{[fingerprint]: dismissedAtMs}` — PRESENCE is the dismissal, so a timestamp
    // (not a literal `true`) hides the notice.
    return out.filter(function (n) { return !Object.prototype.hasOwnProperty.call(dismissed, n.fingerprint); });
  }

  /** Preview → the inline summary with Apply and Cancel. */
  function accessPreviewHtml(preview) {
    var p = isRecord(preview) ? preview : {};
    var opens = Array.isArray(p.opens) ? p.opens : [];
    var closes = Array.isArray(p.closes) ? p.closes : [];
    var refused = Array.isArray(p.refused) ? p.refused : [];
    var lines = [];
    lines.push('<p class="access-methods-preview-line" data-preview-opens>Opens: '
      + esc(opens.length ? opens.map(methodLabel).join(', ') : 'nothing') + '</p>');
    lines.push('<p class="access-methods-preview-line" data-preview-closes>Closes: '
      + esc(closes.length ? closes.map(methodLabel).join(', ') : 'nothing') + '</p>');
    lines.push('<p class="access-methods-preview-line" data-preview-restart>Restart: '
      + esc(p.restartNeeded === true ? 'Needs a restart of CTM on this box' : 'Applies right away') + '</p>');
    if (p.cutsOffCaller === true) {
      lines.push('<p class="access-methods-preview-line" data-preview-cut-off>This change cuts off the way '
        + 'you are connected. It will undo itself unless you keep it.</p>');
    }
    if (refused.length) {
      lines.push('<p class="access-methods-preview-line" data-preview-refused>Refused: '
        + esc(refused.map(function (r) { return (isRecord(r) ? text(r.id) : text(r)) + (isRecord(r) && r.code ? ' (' + text(r.code) + ')' : ''); }).join(', '))
        + '</p>');
    }
    return '<div class="access-methods-preview" data-access-preview>'
      + lines.join('')
      + '<div class="access-methods-preview-actions">'
      + '<button type="button" class="mpc-btn access-methods-apply" data-access-action="apply">Apply</button>'
      + '<button type="button" class="mpc-btn access-methods-cancel" data-access-action="cancel">Cancel</button>'
      + '</div>'
      + '</div>';
  }

  /** The two modes in display order, from the descriptor's `modeOptions` or the fixed copy. */
  function modeOptionsOf(view) {
    var options = Array.isArray(view.modeOptions) && view.modeOptions.length ? view.modeOptions : null;
    if (options) {
      var byId = {};
      options.forEach(function (o) { if (isRecord(o)) byId[text(o.id)] = o; });
      return MODE_ORDER.filter(function (id) { return byId[id]; }).map(function (id) { return byId[id]; })
        .concat(options.filter(function (o) { return isRecord(o) && MODE_ORDER.indexOf(text(o.id)) < 0; }));
    }
    return MODE_ORDER.map(function (id) {
      return { id: id, label: MODE_COPY[id].label, exposes: MODE_COPY[id].exposes, current: false };
    });
  }
  function labelOfMode(id, options) {
    var want = text(id) || 'lan';
    for (var i = 0; i < options.length; i += 1) {
      if (text(options[i].id) === want) return text(options[i].label) || (MODE_COPY[want] && MODE_COPY[want].label) || want;
    }
    return (MODE_COPY[want] && MODE_COPY[want].label) || want;
  }
  function exposesOfMode(id, options) {
    var want = text(id) || 'lan';
    for (var i = 0; i < options.length; i += 1) {
      if (text(options[i].id) === want) return text(options[i].exposes) || (MODE_COPY[want] && MODE_COPY[want].exposes) || '';
    }
    return (MODE_COPY[want] && MODE_COPY[want].exposes) || '';
  }

  /** The two-mode choice, current marked, with the restart line and the pending pair. */
  function modeHtml(view, escFn) {
    var mode = isRecord(view.mode) ? view.mode : {};
    var options = modeOptionsOf(view);
    var stored = text(mode.stored || (currentId(options) || 'lan'));
    var applied = text(mode.applied || stored);
    var pending = mode.pending === true || (!!text(mode.stored) && !!text(mode.applied) && stored !== applied);
    var blocks = [];
    blocks.push('<h4 class="access-methods-mode-title">How this box can be reached</h4>');
    blocks.push('<div class="access-methods-mode-options">' + options.map(function (opt) {
      var id = text(opt.id);
      // stored = the mode the owner chose (button disabled: already chosen); applied = what the running process
      // is shaped as ("Current"). While pending, the chosen one reads "Applies at next restart".
      var isChosen = opt.current === true || id === stored;
      var isCurrent = id === applied;
      return '<div class="access-methods-mode-option" data-mode="' + escFn(id) + '" data-current="' + (isCurrent ? 'true' : 'false') + '">'
        + '<div class="access-methods-mode-option-head">'
        + '<span class="access-methods-mode-label">' + escFn(text(opt.label) || labelOfMode(id, options)) + '</span>'
        + (isCurrent ? '<span class="access-methods-current">Current</span>' : (isChosen && pending ? '<span class="access-methods-current">Applies at next restart</span>' : ''))
        + '</div>'
        + '<p class="access-methods-mode-exposes">' + escFn(text(opt.exposes) || exposesOfMode(id, options)) + '</p>'
        + '<button type="button" class="mpc-btn access-methods-switch" data-access-action="mode" data-mode="' + escFn(id) + '"'
        + (isChosen ? ' disabled aria-disabled="true"' : '') + '>Choose this mode</button>'
        + '</div>';
    }).join('') + '</div>');
    blocks.push('<p class="access-methods-mode-restart">' + escFn(RESTART_LINE) + '</p>');
    blocks.push('<p class="access-methods-mode-line" data-access-mode-now>Mode now: <b>' + escFn(labelOfMode(applied, options)) + '</b></p>');
    if (pending) {
      blocks.push('<p class="access-methods-mode-line" data-access-mode-pending>Mode after restart: <b>' + escFn(labelOfMode(stored, options)) + '</b></p>');
    }
    return '<div class="access-methods-mode" data-access-mode>' + blocks.join('') + '</div>';
  }
  function currentId(options) {
    for (var i = 0; i < options.length; i += 1) if (options[i] && options[i].current === true) return text(options[i].id);
    return '';
  }

  /** One per-method row: label, state chip, exposes sentence, apply tag, source in words. */
  function methodRowHtml(row, escFn) {
    var r = isRecord(row) ? row : {};
    var id = text(r.id);
    var state = text(r.state) || 'unknown';
    var exposes = isRecord(r.exposes) ? r.exposes : {};
    var source = isRecord(r.source) ? r.source : null;
    var parts = [];
    parts.push('<div class="access-methods-row" data-access-method="' + escFn(id) + '" data-access-state="' + escFn(state) + '">');
    parts.push('<div class="access-methods-row-head">'
      + '<span class="access-methods-label">' + escFn(text(r.label) || methodLabel(id)) + '</span>'
      + '<span class="access-methods-chip" data-chip-state="' + escFn(state) + '">' + escFn(stateLabel(state)) + '</span>'
      + '<span class="access-methods-apply" data-apply="' + escFn(text(r.apply) === 'restart' ? 'restart' : 'live') + '">'
      + escFn(applyTag(r.apply)) + '</span>'
      + '</div>');
    parts.push('<p class="access-methods-exposes">' + escFn(text(exposes.sentence)) + '</p>');
    if (source) parts.push('<p class="access-methods-source">' + escFn(sourceWords(source)) + '</p>');
    var controls = [];
    if (id === 'outbound_only') {
      // The mode control IS the outbound-only switch — this row only points at it.
      controls.push('<span class="access-methods-follows">Follows the mode above</span>');
    } else if (r.changeable === true && text(r.kind) !== 'info') {
      var on = state === 'on';
      controls.push('<button type="button" class="mpc-btn access-methods-switch" data-access-action="toggle" data-method="'
        + escFn(id) + '" data-enabled="' + (on ? 'false' : 'true') + '">' + (on ? 'Turn off' : 'Turn on') + '</button>');
    }
    if (isRecord(r.lastChange) && text(r.lastChange.changeId)) {
      controls.push('<button type="button" class="mpc-btn access-methods-undo" data-access-action="undo" data-change-id="'
        + escFn(r.lastChange.changeId) + '">Undo</button>');
    }
    if (controls.length) parts.push('<div class="access-methods-row-controls">' + controls.join(' ') + '</div>');
    parts.push('</div>');
    return parts.join('');
  }

  /** The per-method rows, under a CLOSED disclosure. */
  function advancedHtml(view, escFn) {
    var methods = Array.isArray(view.methods) ? view.methods : [];
    var rows = methods.map(function (row) { return methodRowHtml(row, escFn); }).join('');
    return '<details class="access-methods-advanced" data-access-advanced>'
      + '<summary>Advanced: each way in, one by one</summary>'
      + '<div class="access-methods-rows">' + (rows || '<p class="access-methods-empty">Nothing to show.</p>') + '</div>'
      + '</details>';
  }

  function changeText(change) {
    var c = isRecord(change) ? change : {};
    var from = isRecord(c.from) && c.from.enabled != null ? (c.from.enabled ? 'on' : 'off') : 'unknown';
    var to = isRecord(c.to) && c.to.enabled != null ? (c.to.enabled ? 'on' : 'off') : 'unknown';
    return methodLabel(c.method) + ': ' + from + ' → ' + to;
  }
  /** The last 20 ledger rows, each with Undo. */
  function changesHtml(view, escFn) {
    var changes = Array.isArray(view.changes) ? view.changes.slice(0, 20) : [];
    var rows = changes.map(function (c) {
      var cid = text(c && c.id);
      return '<div class="access-methods-change" data-change-id="' + escFn(cid) + '">'
        + '<span class="access-methods-change-text">' + escFn(changeText(c)) + '</span>'
        + (cid ? '<button type="button" class="mpc-btn access-methods-undo" data-access-action="undo" data-change-id="'
          + escFn(cid) + '">Undo</button>' : '')
        + '</div>';
    }).join('');
    return '<details class="access-methods-changes" data-access-changes>'
      + '<summary>Recent changes</summary>'
      + (rows || '<p class="access-methods-empty">No changes yet.</p>')
      + '</details>';
  }

  /**
   * The whole "Access methods" group, in order: notices, the two-mode choice, the CLOSED
   * Advanced disclosure, the Recent changes fold. The mount step places it as `data-access-group="methods"`.
   */
  function machinesCardAccessMethodsHtml(view, kit) {
    var v = isRecord(view) ? view : {};
    var k = isRecord(kit) ? kit : {};
    var escFn = escFor(k);
    var notices = accessNoticesFor(v, k);
    var parts = [];
    if (notices.length) {
      parts.push('<div class="access-methods-messages" data-access-messages>'
        + notices.map(accessNoticeHtml).join('') + '</div>');
    }
    parts.push(modeHtml(v, escFn));
    parts.push(advancedHtml(v, escFn));
    parts.push(changesHtml(v, escFn));
    return '<div class="access-methods-group" data-access-group="methods">' + parts.join('') + '</div>';
  }

  // The mount step injects this once. Switches are buttons at least 44 px tall by class name only,
  // and the group never scrolls sideways at 390 px.
  var ACCESS_METHODS_CSS = [
    '.access-methods-group{display:flex;flex-direction:column;gap:.6rem;}',
    '.access-methods-messages{display:flex;flex-direction:column;gap:.4rem;}',
    '.access-methods-mode,.access-methods-advanced,.access-methods-changes{border:1px solid var(--border,#3b3d52);border-radius:8px;padding:.6rem .8rem;}',
    '.access-methods-mode-title{margin:0 0 .5rem;font-size:1rem;}',
    '.access-methods-mode-options{display:flex;flex-direction:column;gap:.5rem;}',
    '.access-methods-mode-option{border:1px solid var(--border,#3b3d52);border-radius:8px;padding:.5rem .6rem;}',
    '.access-methods-mode-option[data-current="true"]{border-color:var(--accent,#7aa2f7);}',
    '.access-methods-mode-option-head{display:flex;gap:.5rem;align-items:baseline;flex-wrap:wrap;}',
    '.access-methods-current{font-size:.8rem;color:var(--accent,#7aa2f7);}',
    '.access-methods-mode-exposes,.access-methods-exposes{margin:.35rem 0;overflow-wrap:anywhere;}',
    '.access-methods-mode-restart,.access-methods-mode-line,.access-methods-source{font-size:.85rem;color:var(--fg-dim,#8b90b5);margin:.25rem 0;overflow-wrap:anywhere;}',
    '.access-methods-row{border-top:1px solid var(--border,#3b3d52);padding:.6rem 0;}',
    '.access-methods-row:first-child{border-top:0;}',
    '.access-methods-row-head{display:flex;gap:.5rem;align-items:baseline;flex-wrap:wrap;}',
    '.access-methods-label{font-weight:600;}',
    '.access-methods-chip{border-radius:999px;padding:.1rem .5rem;font-size:.8rem;border:1px solid currentColor;}',
    '.access-methods-chip[data-chip-state="on"]{color:var(--green,#9ece6a);}',
    '.access-methods-chip[data-chip-state="blocked"]{color:var(--red,#f7768e);}',
    '.access-methods-chip[data-chip-state="unknown"]{color:var(--yellow,#e0af68);}',
    '.access-methods-switch{min-height:44px;min-width:44px;padding:.5rem .9rem;}',
    '.access-methods-dismiss,.access-methods-undo,.access-methods-apply,.access-methods-cancel{min-height:44px;}',
    '.access-methods-preview-actions,.access-methods-row-controls{display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.4rem;}',
    '@media (max-width:420px){.access-methods-row-head{flex-direction:column;}.access-methods-switch{width:100%;}}',
  ].join('');

  return {
    machinesCardAccessMethodsHtml: machinesCardAccessMethodsHtml,
    accessNoticeHtml: accessNoticeHtml,
    accessNoticesFor: accessNoticesFor,
    accessPreviewHtml: accessPreviewHtml,
    accessNoticeFingerprint: accessNoticeFingerprint,
    ACCESS_METHODS_CSS: ACCESS_METHODS_CSS,
    // The fixed copy and the closed kind list, so a test never re-types either.
    MODE_COPY: MODE_COPY,
    NOTICE_KINDS: NOTICE_KINDS,
  };
}));
