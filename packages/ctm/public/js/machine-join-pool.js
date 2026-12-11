'use strict';
// Join a pool.
//
// ONE flow, both surfaces. "Join a pool" mints the offer, shows the 12-symbol join code the other
// machine types, and waits: while the dialog is open it polls GET /api/pool/status every 2 s and
// flips to "✓ Joined the pool" the moment this machine is in a pool WITH AT LEAST ONE OTHER MACHINE
// (see `machinesJoinIsPooled`). A machine that is already pooled never mints an offer at all — it
// says so and offers the existing Leave flow instead, so the operator never meets 409
// pool_member_exists.
//
// Classic script, loaded beside public/js/machine-access-shared.js by BOTH shells (public/index.html,
// public/m/index.html — and listed in public/m/sw.js) so the dialog markup, the code shape and the
// two refusal words cannot drift. The page's own seams (transport, mount, timers, close, leave) are
// injected, exactly like every other client script in this repo.

// The poll cadence.
var MACHINES_JOIN_POLL_MS = 2000;
// The format: 12 symbols in fours, from an alphabet with no look-alikes (I/1, O/0).
var MACHINES_JOIN_CODE_LENGTH = 12;

/**
 * The ONE pooled predicate this work uses: "this machine is in a pool with at least one other
 * machine". lib/pool-status.js's buildPoolStatus() already drops the self row from `members`
 * (`lib/pool-status.js:373-378` — "Self is not one of 'N other machines'"), so `hasPool` alone is not
 * enough: a pool of one renders no second machine to reach. `members.length >= 1` is that flip.
 */
function machinesJoinIsPooled(status) {
  var s = status || {};
  return s.hasPool === true && Array.isArray(s.members) && s.members.length > 0;
}

/** The other members' display names, in the roster's own order ('' entries dropped). */
function machinesJoinMemberNames(status) {
  var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null; // The ONE label ladder
  var members = (status && Array.isArray(status.members)) ? status.members : [];
  return members.map(function (row) {
    var m = row || {};
    var label = lib ? lib.nameOf(m, '') : String(m.displayName || m.name || m.hostname || '');
    return String(label).trim();
  }).filter(function (name) { return !!name; });
}

/** "✓ Joined the pool" plus the names it joined — what the dialog shows once the predicate flips. */
function machinesJoinJoinedText(status) {
  var names = machinesJoinMemberNames(status);
  return '✓ Joined the pool' + (names.length ? ' — ' + names.join(', ') : '');
}

/** The already-pooled sentence: the count is of the OTHER machines, never including self. */
function machinesJoinAlreadyText(count) {
  var n = Math.max(1, Number(count) || 1);
  return 'This machine is already in a pool with ' + n + ' other machine(s).';
}

/** True when the operator pasted a connection string into the code field instead of typing a code. */
function machinesJoinIsPairingString(value) {
  return /^\s*ctmpair1:/i.test(String(value == null ? '' : value));
}

/** Auto-dash: uppercase, group in fours, stop at 12 symbols — `bcdfghjklmnp` reads `BCDF-GHJK-LMNP`. */
function machinesJoinFormatTyped(value) {
  var raw = String(value == null ? '' : value).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, MACHINES_JOIN_CODE_LENGTH);
  var groups = [];
  for (var i = 0; i < raw.length; i += 4) groups.push(raw.slice(i, i + 4));
  return groups.join('-');
}

/** A typed join field is redeemable at 12 symbols — or immediately, when it is a pasted string. */
function machinesJoinCodeOk(value) {
  var typed = String(value == null ? '' : value);
  if (machinesJoinIsPairingString(typed)) return true;
  return machinesJoinFormatTyped(typed).split('-').join('').length === MACHINES_JOIN_CODE_LENGTH;
}

/**
 * The two refusal words, straight from the shared code set; '' for every other code. The
 * sentences themselves live ONCE in public/js/machine-access-shared.js's `MACHINES_PAIR_ERROR_TEXT`
 * (the shared map, keyed by the server's own error code — `machine_join_code_mismatch` is a 409 and
 * `join_code_invalid` a 400, so both belong there), and this reads them back; a realm that loaded only
 * this file answers '' rather than inventing a second copy.
 */
function machinesJoinErrorText(code) {
  var key = String(code == null ? '' : code).trim();
  if (!key) return '';
  var map = (typeof MACHINES_PAIR_ERROR_TEXT === 'object' && MACHINES_PAIR_ERROR_TEXT) ? MACHINES_PAIR_ERROR_TEXT : null;
  return map ? String(map[key] || '') : '';
}

/** Auto-dash the Add dialog's join-code field in place (never a pasted string). Returns its value. */
function machinesJoinSyncTyped(dialog) {
  var node = dialog && dialog.joinCodeInput;
  if (!node) return '';
  var value = String(node.value || '');
  if (!value || machinesJoinIsPairingString(value)) return value;
  var dashed = machinesJoinFormatTyped(value);
  if (dashed !== value) node.value = dashed;
  return dashed;
}

/**
 * The Add dialog's ONE redeem decision, shared by both surfaces: the code field wins when it
 * holds something (12 symbols, or a pasted ctmpair1: string); otherwise the dialog falls back to the
 * legacy Advanced trio through the shared preview, so an operator carrying an old code+address is not
 * stranded. Shaped like machinesAddPreview's own result so both callers paint the same way.
 *
 * The address is OPTIONAL. A valid code with none is redeemable as-is — the hub finds the
 * machine itself (mDNS browse, then a /24 tag sweep) — so `url` is simply '' and `nearby` says so; only
 * a pasted string or the legacy Advanced trio still needs an address.
 */
function machinesJoinAddRedeem(dialog) {
  var d = dialog || {};
  var typed = String((d.joinCodeInput && d.joinCodeInput.value) || '').trim();
  if (typed) {
    if (machinesJoinIsPairingString(typed)) return { ok: true, mode: 'string', pairingString: typed };
    if (!machinesJoinCodeOk(typed)) return { ok: false, message: 'join_code_invalid' };
    var url = String((d.joinUrlInput && d.joinUrlInput.value) || '').trim();
    return { ok: true, mode: 'join', joinCode: machinesJoinFormatTyped(typed), url: url, nearby: !url };
  }
  var preview = typeof machinesAddPreview === 'function' ? machinesAddPreview : null;
  if (!preview) return { ok: false, message: 'pairing_code_invalid' };
  return preview(
    d.pairInput ? d.pairInput.value : '',
    d.codeInput ? d.codeInput.value : '',
    d.urlInput ? d.urlInput.value : '',
  );
}

/** The POST body one redeem decision produces, or null when it is not redeemable. */
function machinesJoinAddBody(redeem, expectedInstanceId) {
  if (!redeem || !redeem.ok) return null;
  if (redeem.mode === 'string') return { pairingString: redeem.pairingString };
  // `url` is omitted — never sent empty — when the operator left the address blank.
  if (redeem.mode === 'join') return redeem.url ? { joinCode: redeem.joinCode, url: redeem.url } : { joinCode: redeem.joinCode };
  var body = { code: machinesFormatCode(redeem.code), url: redeem.url };
  var expected = String(expectedInstanceId || '').trim();
  if (expected) body.expectedInstanceId = expected;
  return body;
}

// ── the ONE Join flow ────────────────────────────────────────────────────────────────────────────
// `deps` (all optional except mount): { mount, doc, idPrefix, variant, wrapper, classes, esc,
// request(path, init), setTimer, clearTimer, close(), leave(), onDialog(dialog) }. The transport
// defaults to the page seams both shells install (`machinesPageJson` + `machinesPageUrl`), so a
// surface only has to inject what is genuinely its own: how a dialog is mounted and closed.

/** '' when `path` is not a function, else the page-callable transport both shells install. */
function machinesJoinRequest(path, init) {
  if (typeof machinesPageJson !== 'function') return Promise.resolve(null);
  var url = typeof machinesPageUrl === 'function' ? machinesPageUrl(path) : path;
  return machinesPageJson(url, init).then(function (result) {
    if (result && result.ok) return result.data;
    var code = result && result.data ? (result.data.error || result.data.code) : '';
    return Promise.reject({ error: code, status: (result && result.status) || 0 });
  }, function () { return Promise.reject(null); });
}

function machinesJoinNode(doc, prefix, suffix) {
  if (!doc || typeof doc.getElementById !== 'function') return null;
  return doc.getElementById(String(prefix) + '-' + suffix);
}

/** One offer payload painted into one open dialog (the code, the string, the reach note, address). */
function machinesJoinPaintOffer(dialog, data) {
  var payload = data || {};
  var joinCode = String(payload.joinCode || '');
  var pairingString = String(payload.pairingString || '');
  if (dialog.codeValue) dialog.codeValue.textContent = joinCode || String(payload.code || '');
  // With no join code (a machine that cannot be dialled on the LAN) the dialog falls back to
  // today's 8-character code, and the connection string opens instead of hiding under Advanced.
  if (dialog.advanced) dialog.advanced.open = dialog.advanced.open === true || !joinCode;
  if (dialog.pairString) {
    dialog.pairString.value = pairingString;
    dialog.pairString.hidden = !pairingString;
  }
  var notice = typeof machinesReachNotice === 'function' ? machinesReachNotice(payload.reach) : null;
  if (dialog.reach) {
    dialog.reach.hidden = !(notice && notice.setupRequired);
    dialog.reach.textContent = (notice && notice.setupRequired) ? notice.text + ' ' + notice.fix : '';
  }
  if (typeof machineShowCodeFillAddress === 'function') {
    machineShowCodeFillAddress({ address: dialog.address, firewall: dialog.firewall }, payload);
  }
  return dialog;
}

/**
 * Open the Join dialog and drive it. Resolves `true` once the dialog is up (minted, or already
 * pooled) and starts the 2 s pool poll; the poll stops on close, on the pooled flip and on leave.
 */
function machinesJoinDialogRun(deps) {
  var d = deps || {};
  var prefix = String(d.idPrefix || 'machine');
  var doc = d.doc || null;
  var mount = typeof d.mount === 'function' ? d.mount : null;
  var request = typeof d.request === 'function' ? d.request : machinesJoinRequest;
  var setTimer = typeof d.setTimer === 'function' ? d.setTimer : function () { return null; };
  var clearTimer = typeof d.clearTimer === 'function' ? d.clearTimer : function () {};
  var html = typeof machinesJoinDialogHtml === 'function' ? machinesJoinDialogHtml({
    idPrefix: prefix,
    variant: d.variant,
    wrapper: d.wrapper,
    classes: d.classes,
    esc: d.esc,
  }) : '';
  var dialog = {
    overlay: mount ? mount(html) : null,
    codeValue: machinesJoinNode(doc, prefix, 'code-value'),
    pairString: machinesJoinNode(doc, prefix, 'pair-string'),
    advanced: machinesJoinNode(doc, prefix, 'advanced'),
    reach: machinesJoinNode(doc, prefix, 'code-reach'),
    address: machinesJoinNode(doc, prefix, 'code-address'),
    firewall: machinesJoinNode(doc, prefix, 'code-firewall'),
    joined: machinesJoinNode(doc, prefix, 'code-joined'),
    leave: machinesJoinNode(doc, prefix, 'code-leave'),
    error: machinesJoinNode(doc, prefix, 'code-error'),
    close: machinesJoinNode(doc, prefix, 'code-close'),
  };
  var timer = null;
  if (typeof d.onDialog === 'function') d.onDialog(dialog);

  function stopPoll() {
    if (timer != null) { clearTimer(timer); timer = null; }
  }
  function say(node, text) { if (node) node.textContent = String(text == null ? '' : text); }
  function shut() { stopPoll(); if (typeof d.close === 'function') d.close(); }
  if (dialog.close && typeof dialog.close.addEventListener === 'function') dialog.close.addEventListener('click', shut);
  if (dialog.leave && typeof dialog.leave.addEventListener === 'function') {
    dialog.leave.addEventListener('click', function () { stopPoll(); if (typeof d.leave === 'function') d.leave(); });
  }
  /** The flip: the code is replaced by the joined line, and the poll never asks again. */
  function paintJoined(status) {
    say(dialog.codeValue, machinesJoinJoinedText(status));
    if (dialog.joined) { dialog.joined.hidden = false; dialog.joined.textContent = machinesJoinJoinedText(status); }
    if (dialog.leave) dialog.leave.hidden = false;
    stopPoll();
  }
  function poll() {
    timer = null;
    return request('/api/pool/status', { method: 'GET' }).then(function (status) {
      if (machinesJoinIsPooled(status)) return paintJoined(status);
      timer = setTimer(poll, MACHINES_JOIN_POLL_MS);
      return false;
    }, function () {
      // HANDLE: a refused or dead poll is not a reason to stop waiting — the next tick asks again.
      timer = setTimer(poll, MACHINES_JOIN_POLL_MS);
      return false;
    });
  }
  function mint() {
    return request('/api/machine-pairing/offers', { method: 'POST', body: {} }).then(function (data) {
      machinesJoinPaintOffer(dialog, data);
      timer = setTimer(poll, MACHINES_JOIN_POLL_MS);
      return true;
    }, function (error) {
      var code = error && error.error;
      var text = (typeof machinesPairErrorText === 'function' ? machinesPairErrorText(code) : '')
        || (typeof machinesPagePlain === 'function' ? machinesPagePlain(code, "Couldn't make a code — try again") : "Couldn't make a code — try again");
      say(dialog.error, text);
      return false;
    });
  }
  // A machine that is ALREADY pooled never mints — it explains and offers the existing Leave.
  return request('/api/pool/status', { method: 'GET' }).then(function (status) {
    if (!machinesJoinIsPooled(status)) return mint();
    var count = machinesJoinMemberNames(status).length;
    say(dialog.codeValue, machinesJoinAlreadyText(count));
    if (dialog.leave) dialog.leave.hidden = false;
    return true;
  }, function () { return mint(); });
}

/**
 * The desktop header's own opener: the Join dialog IS public/js/app/machines-page.js's
 * Show-a-code dialog, so this is a named alias over it — one implementation, no second flow.
 */
function openJoinPoolDialog() {
  return typeof openShowCodeDialog === 'function' ? openShowCodeDialog() : false;
}

// ── The nearby hint ─────────────────────────────────────────
// "LAN discovery easy and automatic." The dialog reads GET /api/machines/nearby once on open and once
// every 3 s while it is open with the code field EMPTY, and renders what this hub can hear. Every field
// is the server's; every entry is a HINT — clicking one only focuses the code field, because the code
// is what proves the machine. Any failure is silent: a hint never blocks adding.

/** The hint's own cadence — slower than the 2 s pool poll, because nothing depends on it. */
var MACHINES_NEARBY_POLL_MS = 3000;

/** The `discovery` states. `on` says nothing (the entries speak for themselves). */
var MACHINES_NEARBY_STATE_TEXT = {
  off: 'Automatic discovery is off.',
  unavailable: 'No discovery service on this machine; it will scan this network instead.',
  on: '',
};

/** The cloud refusals that need a sentence of their own; every other code reads through the shared map. */
var MACHINES_CLOUD_ERROR_TEXT = {
  ssh_target_invalid: 'Type the machine as user@host, or user@host:port.',
  ssh_add_invitation_required: 'Paste the relay invitation the hub printed (ctmrelay1:…).',
  ssh_host_key_unreachable: 'That host did not answer on SSH. Check the address, and that sshd is running on it.',
  installer_version_unpublished: 'This hub’s own version is not on npm yet, so the box cannot install it. Update the hub, or run the installer on the box by hand.',
  ssh_add_failed: 'The box was reached but the install did not finish. Check what it printed, then try again.',
  pairing_string_missing: 'The install finished but the box printed no pairing string. Run it again on the box.',
  ssh_add_pair_failed: 'The box installed but could not pair with this hub. Try again.',
  ssh_launch_failed: 'SSH could not be started on this machine. Check that the ssh client is installed.',
};

/** The sentence for a cloud refusal; '' only when there is no code at all. */
function machinesCloudErrorText(code) {
  var key = String(code == null ? '' : code).trim();
  if (!key) return '';
  return MACHINES_CLOUD_ERROR_TEXT[key] || machinesJoinErrorText(key) || '';
}

/** The escaper this file renders with: the caller's, else the shared one, else a plain pass-through. */
function machinesJoinEscFor(opts) {
  var o = opts || {};
  if (typeof o.esc === 'function') return o.esc;
  var shared = typeof accessEscFor === 'function' ? accessEscFor({}) : null;
  return typeof shared === 'function' ? shared : function (value) { return String(value == null ? '' : value); };
}

/** Write one node's text (never its markup) and, with `on`, show or hide it. */
function machinesJoinSay(node, text) { if (node) node.textContent = String(text == null ? '' : text); }
function machinesJoinShow(node, on) { if (node) node.hidden = !on; }

/** The host the owner typed — `user@host[:port]`, `[v6]:port` included. Never the invitation. */
function machinesCloudHostOf(target) {
  var raw = String(target == null ? '' : target).trim();
  var at = raw.lastIndexOf('@');
  var host = at >= 0 ? raw.slice(at + 1) : raw;
  var bracketed = /^\[([^\]]+)\]/.exec(host);
  if (bracketed) return bracketed[1];
  return host.split(':')[0];
}

// The explicit ssh-agent socket the
// ssh-add route prefers over discovery. The `ssh_agent_unavailable` refusal is where the owner MEETS
// it — name the socket once, and the next attempt uses it — so the field lives in this ONE builder
// (public/js/app/machines-page.js and public/m/machines.js are size-frozen shells).
var MACHINES_SSH_AGENT_SOCKET_KEY = 'machines.sshAgentSocket';
/** The refusal's own sentence when the settings write fails and the server sent none. */
var MACHINES_SSH_AGENT_SAVE_FAILED = 'That setting could not be saved.';

/**
 * The dialog's raw `{ ok, status, data }` transport: the `json` seam both shells inject. A caller
 * that injected only the unwrapping `request` seam is normalised into the same shape, so the two
 * seams are interchangeable here and neither realm needs a second transport.
 */
function machinesCloudJson(deps) {
  var d = deps || {};
  if (typeof d.json === 'function') return d.json;
  if (typeof d.request !== 'function') return null;
  return function (path, init) {
    return Promise.resolve(d.request(path, init)).then(function (data) {
      return { ok: true, status: 200, data: data };
    }, function (error) {
      return { ok: false, status: (error && error.status) || 0, data: error || {} };
    });
  };
}

/**
 * Prefill the refusal's socket field from the saved setting. A read that fails, or a
 * response without a string value, leaves the field exactly as it was — the setting is an
 * operator-provided convenience, never a reason to block the refusal it belongs to.
 */
function machinesCloudLoadAgentSocket(dialog, deps) {
  var d = dialog || {};
  var json = machinesCloudJson(deps);
  if (!json || !d.sshAgentSocket) return Promise.resolve(null);
  var url = '/api/settings?key=' + encodeURIComponent(MACHINES_SSH_AGENT_SOCKET_KEY);
  return Promise.resolve(json(url, { method: 'GET' })).then(function (result) {
    if (!result || !result.ok) return null;
    var value = (result.data && typeof result.data.value === 'string') ? result.data.value : '';
    d.sshAgentSocket.value = value;
    return value;
  }, function () {
    // HANDLE: an unreadable setting is not a refusal — the field keeps what it already had.
    return null;
  });
}

/**
 * The refusal's ONE write: PUT `machines.sshAgentSocket` (the trimmed value, or `null` when the field
 * is empty), and ONLY on success re-run the submit button's own path — so a "Save and retry" click is
 * still exactly one `POST /api/machines/ssh-add`. A refused write says so in the dialog's status area
 * and retries nothing.
 */
function machinesCloudSaveAgentSocket(dialog, deps) {
  var d = dialog || {};
  var json = machinesCloudJson(deps);
  var raw = d.sshAgentSocket ? String(d.sshAgentSocket.value || '').trim() : '';
  var body = {};
  body[MACHINES_SSH_AGENT_SOCKET_KEY] = raw || null;   // empty = clear it: discovery finds the agent
  if (!json) return Promise.resolve(false);
  return Promise.resolve(json('/api/settings', { method: 'PUT', body: body })).then(function (result) {
    if (!result || !result.ok) {
      var data = (result && result.data) || {};
      var text = String(data.message || data.error || MACHINES_SSH_AGENT_SAVE_FAILED);
      if (d.error) d.error.textContent = text;   // textContent: this sentence is the server's
      return false;
    }
    return machinesCloudAddRun(d, deps).then(function () { return true; });
  }, function () {
    // HANDLE: a dead transport is reported in the same status area, and nothing is retried.
    if (d.error) d.error.textContent = MACHINES_SSH_AGENT_SAVE_FAILED;
    return false;
  });
}

/**
 * The cloud-over-SSH body, in the surface's own class set (ids are `{p}-ssh-*`). Mounted into
 * `{p}-cloud-mount` by machinesAddDialogWire; the servers' own strings are painted into the nodes by
 * machinesCloudPaintRefusal / machinesCloudPaintSuccess, never interpolated into markup.
 */
function machinesCloudAddFormHtml(opts) {
  var o = opts || {};
  var esc = machinesJoinEscFor(o);
  var c = typeof machinesAddFormClasses === 'function' ? machinesAddFormClasses(o.classes) : {};
  var p = String(o.idPrefix || 'machine');
  var id = function (suffix) { return p + '-' + suffix; };
  return '<label class="' + esc(c.label || '') + '" for="' + esc(id('ssh-target')) + '">SSH target</label>'
    + '<input id="' + esc(id('ssh-target')) + '" class="' + esc(c.input || '') + '" type="text" autocomplete="off" spellcheck="false" placeholder="user@host" />'
    + '<label class="' + esc(c.label || '') + '" for="' + esc(id('ssh-invitation')) + '">Relay invitation</label>'
    + '<input id="' + esc(id('ssh-invitation')) + '" class="' + esc(c.input || '') + '" type="password" autocomplete="off" spellcheck="false" placeholder="ctmrelay1:…" />'
    + '<div class="' + esc(c.actions || '') + '">'
    + '<button type="button" class="' + esc(c.btnPrimary || c.btn || '') + '" id="' + esc(id('ssh-submit')) + '">Add over SSH</button>'
    + '</div>'
    // The box's own install output, live. A `<pre>`: the lines are painted with
    // textContent (they come from a REMOTE box), so nothing here is ever markup. Hidden until the first
    // line arrives; `aria-live="polite"` announces progress without stealing focus.
    + '<p id="' + esc(id('ssh-log-label')) + '" class="' + esc(c.sub || '') + '" hidden>Install progress</p>'
    + '<pre id="' + esc(id('ssh-log')) + '" class="' + esc(c.sub || '') + '" aria-live="polite" hidden></pre>'
    + '<p id="' + esc(id('ssh-hostkey')) + '" class="' + esc(c.sub || '') + '" hidden></p>'
    + '<code id="' + esc(id('ssh-fingerprint')) + '" hidden></code>'
    + '<div id="' + esc(id('ssh-trust-row')) + '" hidden>'
    + '<button type="button" class="' + esc(c.btn || '') + '" id="' + esc(id('ssh-trust')) + '">Trust and continue</button></div>'
    + '<p id="' + esc(id('ssh-agent')) + '" class="' + esc(c.sub || '') + '" hidden></p>'
    + '<code id="' + esc(id('ssh-agent-fallback')) + '" hidden></code>'
    + '<div id="' + esc(id('ssh-agent-socket-row')) + '" hidden>'
    + '<label class="' + esc(c.label || '') + '" for="' + esc(id('ssh-agent-socket')) + '">SSH agent socket</label>'
    + '<input id="' + esc(id('ssh-agent-socket')) + '" class="' + esc(c.input || '') + '" type="text" autocomplete="off" spellcheck="false" placeholder="/run/user/1000/ssh-agent.socket" />'
    + '<div class="' + esc(c.actions || '') + '">'
    + '<button type="button" class="' + esc(c.btn || '') + '" id="' + esc(id('ssh-agent-save')) + '">Save and retry</button>'
    + '</div>'
    + '<p class="' + esc(c.sub || '') + '">Leave empty to find the agent automatically.</p>'
    + '</div>'
    + '<p id="' + esc(id('ssh-caa')) + '" class="' + esc(c.sub || '') + '" hidden></p>'
    + '<code id="' + esc(id('ssh-caa-line')) + '" hidden></code>';
}

/** Every cloud-only line back to its initial silence (used before each attempt and on success). */
function machinesCloudQuietCloudLines(dialog) {
  var d = dialog || {};
  machinesJoinSay(d.sshHostKey, ''); machinesJoinShow(d.sshHostKey, false);
  machinesJoinSay(d.sshFingerprint, ''); machinesJoinShow(d.sshFingerprint, false);
  machinesJoinShow(d.sshTrustRow, false);
  machinesJoinSay(d.sshAgent, ''); machinesJoinShow(d.sshAgent, false);
  machinesJoinSay(d.sshAgentFallback, ''); machinesJoinShow(d.sshAgentFallback, false);
  machinesJoinShow(d.sshAgentSocketRow, false);
  machinesJoinSay(d.sshCaa, ''); machinesJoinShow(d.sshCaa, false);
  machinesJoinSay(d.sshCaaLine, ''); machinesJoinShow(d.sshCaaLine, false);
}

// The install log shows at most the last N lines (the registry keeps the same ring, so
// the client can never show more than the producer stored).
var MACHINES_CLOUD_LOG_LINES = 40;

/** Clear the install log (used at the START of each attempt, so a re-run never mixes output). */
function machinesCloudQuietLog(dialog) {
  var d = dialog || {};
  machinesJoinSay(d.sshLog, '');
  machinesJoinShow(d.sshLog, false);
  machinesJoinShow(d.sshLogLabel, false);
}

/**
 * Paint one polled attempt snapshot's install lines. `snapshot.lines` is the box's output,
 * already redacted at the PRODUCER (lib/cloud-add.js) — but it still comes from a remote box, so it is
 * written with `textContent` and NEVER innerHTML: a line containing `<b>` shows the literal characters.
 * The panel stays hidden until the first line arrives, and is scrolled to its bottom on each update.
 */
function machinesCloudPaintLog(dialog, snapshot) {
  var d = dialog || {};
  var node = d.sshLog;
  if (!node) return;
  var all = (snapshot && Array.isArray(snapshot.lines)) ? snapshot.lines : [];
  var tail = all.slice(-MACHINES_CLOUD_LOG_LINES).map(function (line) { return String(line == null ? '' : line); });
  node.textContent = tail.join('\n');
  machinesJoinShow(node, tail.length > 0);
  machinesJoinShow(d.sshLogLabel, tail.length > 0);
  if (tail.length && typeof node.scrollHeight === 'number') node.scrollTop = node.scrollHeight;
  return node;
}

/**
 * One refusal painted. A host key this hub has never seen and a missing ssh-agent get their own
 * dedicated lines (the owner acts on them); every other code is ONE human sentence in the shared error
 * node, with the raw code under the existing Details — and the relay invitation is NEVER part of any of
 * this, because it is a credential.
 */
function machinesCloudPaintRefusal(dialog, data, code, deps) {
  var d = dialog || {};
  var payload = (data && typeof data === 'object') ? data : {};
  var key = String(code == null ? '' : code).trim();
  machinesCloudQuietCloudLines(d);
  if (d.details) d.details.hidden = !key;
  if (d.rawCode) d.rawCode.textContent = key;
  if (key === 'ssh_host_key_unknown') {
    var keyType = String(payload.keyType || 'host');
    var host = machinesCloudHostOf(d.sshTarget && d.sshTarget.value);
    d.hostKeyFingerprint = String(payload.fingerprint || '');
    machinesJoinSay(d.sshHostKey, 'First connection to ' + host + '. Check this ' + keyType + ' key fingerprint matches the machine:');
    machinesJoinShow(d.sshHostKey, true);
    machinesJoinSay(d.sshFingerprint, d.hostKeyFingerprint);
    machinesJoinShow(d.sshFingerprint, !!d.hostKeyFingerprint);
    machinesJoinShow(d.sshTrustRow, !!d.hostKeyFingerprint);
    if (d.error) d.error.textContent = '';
    return key;
  }
  if (key === 'ssh_agent_unavailable') {
    machinesJoinSay(d.sshAgent, 'No SSH agent found.');
    machinesJoinShow(d.sshAgent, true);
    machinesJoinSay(d.sshAgentFallback, String(payload.fallback || ''));
    machinesJoinShow(d.sshAgentFallback, !!payload.fallback);
    // This refusal is the owner's one fix — name the socket here and the next attempt uses it.
    // The promise rides on the dialog so a caller (and the tests) can await the prefill.
    machinesJoinShow(d.sshAgentSocketRow, true);
    d.sshAgentSocketLoad = machinesCloudLoadAgentSocket(d, deps);
    if (d.error) d.error.textContent = '';
    return key;
  }
  var text = machinesCloudErrorText(key);
  if (d.error) d.error.textContent = text || String((deps && deps.fallbackText) || 'That connection could not be completed.');
  return key;
}

/** The 201 — `caa.line` is the owner's next step, `caa.error` is quiet, `applied` says nothing more. */
function machinesCloudPaintSuccess(dialog, data, deps) {
  var d = dialog || {};
  var payload = (data && typeof data === 'object') ? data : {};
  var caa = payload.caa;
  machinesCloudQuietCloudLines(d);
  machinesJoinShow(d.sshCaaLine, false);
  if (caa && typeof caa === 'object' && caa.line) {
    machinesJoinSay(d.sshCaa, 'Add this DNS record so the machine gets its certificate:');
    machinesJoinSay(d.sshCaaLine, String(caa.line));
    machinesJoinShow(d.sshCaaLine, true);
  } else if (caa && typeof caa === 'object' && caa.error) {
    // The add SUCCEEDED; the certificate step is the offer to unblock, and it is not an error dialog.
    machinesJoinSay(d.sshCaa, 'Machine added. The relay certificate still needs a hand: ' + String(caa.error));
  } else {
    machinesJoinSay(d.sshCaa, 'Machine added.');
  }
  machinesJoinShow(d.sshCaa, true);
  if (typeof deps.onAdded === 'function') deps.onAdded(payload);
  return payload;
}

/**
 * One `/api/machines/ssh-add` attempt, driven by the SAME attempt-step list and poll the code
 * path uses (machinesPairRun): the run adds the `attemptId` to the body, paints `read/reach/join/save`
 * from GET /api/machines/pair/attempt, and settles on the POST. `hostKeyConfirm` rides only the
 * re-POST the "Trust and continue" button makes.
 */
function machinesCloudAddRun(dialog, deps) {
  var d = deps || {};
  var dlg = dialog || {};
  var json = typeof d.json === 'function' ? d.json : null;
  if (!json) return Promise.resolve(false);
  var last = null;
  var body = {
    target: String((dlg.sshTarget && dlg.sshTarget.value) || '').trim(),
    invitation: String((dlg.sshInvitation && dlg.sshInvitation.value) || '').trim(),
  };
  if (d.hostKeyConfirm) body.hostKeyConfirm = String(d.hostKeyConfirm);
  machinesCloudQuietCloudLines(dlg);
  machinesCloudQuietLog(dlg);
  machinesJoinShow(dlg.sshTrustRow, false);
  // ONE run object per dialog, so the flow's own double-submit guard holds across clicks.
  dlg.cloudRunHost = dlg.cloudRunHost || {
    progress: dlg.progress, confirm: dlg.sshSubmit, cancel: dlg.cancel,
    pairInput: dlg.sshTarget, codeInput: dlg.sshInvitation, error: dlg.error, details: dlg.details,
  };
  return machinesPairRun(dlg.cloudRunHost, {
    body: body,
    // The transport is the surface's own JSON seam: `{ ok, status, data }` — the raw body is what the
    // 409 host-key and agent refusals carry their fingerprint/fallback in.
    post: function (payload, signal) {
      return json('/api/machines/ssh-add', { method: 'POST', body: payload, signal: signal }).then(function (result) {
        last = result;
        return result;
      }, function (error) {
        last = null;   // RETHROW: the flow's own transport-failure path decides the sentence
        throw error;
      });
    },
    get: function (attemptId, signal) {
      return json('/api/machines/pair/attempt?id=' + encodeURIComponent(String(attemptId)), { signal: signal });
    },
    now: d.now, setTimer: d.setTimer, clearTimer: d.clearTimer,
    // Every polled attempt snapshot carries the box's install `lines`; paint them live.
    onSnapshot: function (snapshot) { machinesCloudPaintLog(dlg, snapshot); },
    onSuccess: function (data) { machinesCloudPaintSuccess(dlg, data, d); },
    onError: function (code) { machinesCloudPaintRefusal(dlg, last && last.data, code, d); },
    onStopWaiting: function () { if (typeof d.close === 'function') d.close(); },
  });
}

/** One paint of the hint: the discovery-state line, then one escaped "Nearby: <name>" button per entry. */
function machinesNearbyPaint(node, data, deps) {
  if (!node) return null;
  var d = deps || {};
  var payload = data || {};
  var state = String(payload.discovery || '');
  var entries = Array.isArray(payload.nearby) ? payload.nearby : [];
  if (typeof node.setAttribute === 'function') node.setAttribute('data-discovery', state || 'unknown');
  if (node.children && typeof node.removeChild === 'function') {
    // DOM `children` is an HTMLCollection (array-like, no Array methods); snapshot it before removing,
    // because the collection is live.
    Array.prototype.slice.call(node.children).forEach(function (child) { node.removeChild(child); });
  }
  var make = d.doc && typeof d.doc.createElement === 'function' ? function (tag) { return d.doc.createElement(tag); } : null;
  var line = String(MACHINES_NEARBY_STATE_TEXT[state] || '');
  if (line) {
    var note = make ? make('p') : null;
    if (note) { note.textContent = line; node.appendChild(note); }
  }
  if (make && entries.length) {
    entries.forEach(function (row) {
      var entry = row || {};
      var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null; // Never an id in the hint
      var name = lib ? String(lib.nameOf(entry, '')).trim() : String(entry.displayName || '').trim();
      if (!name) return;
      var hint = make('button');
      if (!hint) return;
      if (typeof hint.setAttribute === 'function') hint.setAttribute('type', 'button');
      // Escaped with the surface's own escaper: a hostile display name can only ever be text here.
      hint.innerHTML = d.esc('Nearby: ' + name);
      if (typeof hint.addEventListener === 'function') hint.addEventListener('click', function () {
        // The code is still the proof — a hint click only puts the caret there.
        if (typeof d.focusCode === 'function') d.focusCode();
      });
      node.appendChild(hint);
    });
  }
  return node;
}

/** The 3 s hint read: once now, then on a timer, only while the code field is empty. Stops on demand. */
function machinesAddNearbyStart(deps) {
  var d = deps || {};
  var timer = null;
  var stopped = false;
  function stop() { stopped = true; if (timer != null) { d.clearTimer(timer); timer = null; } }
  function read() {
    if (stopped || typeof d.request !== 'function') return null;
    return Promise.resolve(d.request('/api/machines/nearby', { method: 'GET' })).then(function (data) {
      if (!stopped) machinesNearbyPaint(d.node, data, d);
      return data;
    }, function () {
      // HANDLE: a refused or dead hint read is silent — the hint is a convenience, never a blocker.
      return null;
    });
  }
  function tick() {
    timer = null;
    if (stopped) return;
    var typed = d.codeInput ? String(d.codeInput.value || '').trim() : '';
    if (!typed) read();       // The read happens only while the code field is empty
    timer = d.setTimer(tick, MACHINES_NEARBY_POLL_MS);
  }
  read();
  timer = d.setTimer(tick, MACHINES_NEARBY_POLL_MS);
  return { stop: stop, read: read };
}

/** The cloud form's ONE visibility switch: the code+address half, or the SSH half. */
function machinesAddCloudMode(dialog, on) {
  var d = dialog || {};
  var cloud = !!on;
  d.cloudOn = cloud;
  machinesJoinShow(d.codeMode, !cloud);
  machinesJoinShow(d.cloudMount, cloud);
  machinesJoinShow(d.addConfirm, !cloud);
  if (d.addCloudToggle) {
    machinesJoinSay(d.addCloudToggle, cloud ? 'Back to the code' : 'Add a cloud machine over SSH');
    if (typeof d.addCloudToggle.setAttribute === 'function') d.addCloudToggle.setAttribute('aria-pressed', cloud ? 'true' : 'false');
  }
  return cloud;
}

/**
 * UI: the ONE piece of wiring both shells hand their freshly mounted Add dialog to. It
 * fills the cloud mount once, resolves the cloud nodes, binds the mode toggle / "Add over SSH" /
 * "Trust and continue", and starts the nearby hint. Returns the stop function, and also hangs it on the
 * dialog as `addStop`, so a shell's own Cancel/Close path can end the hint poll.
 *
 * `deps` = { dialog, doc, idPrefix, classes, esc, request, json, setTimer, clearTimer, now, close }.
 * `request(path, init)` resolves the response BODY (rejects with `{ error, status }`); `json(path, init)`
 * resolves `{ ok, status, data }` — the raw seam the cloud refusals are read from.
 */
function machinesAddDialogWire(deps) {
  var d = deps || {};
  var doc = d.doc || null;
  var prefix = String(d.idPrefix || 'machine');
  var esc = machinesJoinEscFor(d);
  var dialog = d.dialog || {};
  var node = function (suffix) { return machinesJoinNode(doc, prefix, suffix); };
  dialog.codeMode = dialog.codeMode || node('code-mode');
  dialog.nearby = dialog.nearby || node('nearby');
  dialog.cloudMount = dialog.cloudMount || node('cloud-mount');
  dialog.addCloudToggle = dialog.addCloudToggle || node('add-cloud');
  dialog.addConfirm = dialog.addConfirm || node('add-confirm');
  dialog.joinCodeInput = dialog.joinCodeInput || node('join-code');
  dialog.cancel = dialog.cancel || node('add-cancel');
  var mount = dialog.cloudMount;
  if (mount && !mount.__cloudFilled) {
    mount.innerHTML = machinesCloudAddFormHtml({ idPrefix: prefix, classes: d.classes, esc: esc });
    mount.__cloudFilled = true;
  }
  dialog.sshTarget = dialog.sshTarget || node('ssh-target');
  dialog.sshInvitation = dialog.sshInvitation || node('ssh-invitation');
  dialog.sshSubmit = dialog.sshSubmit || node('ssh-submit');
  dialog.sshHostKey = dialog.sshHostKey || node('ssh-hostkey');
  dialog.sshFingerprint = dialog.sshFingerprint || node('ssh-fingerprint');
  dialog.sshTrustRow = dialog.sshTrustRow || node('ssh-trust-row');
  dialog.sshTrust = dialog.sshTrust || node('ssh-trust');
  dialog.sshAgent = dialog.sshAgent || node('ssh-agent');
  dialog.sshAgentFallback = dialog.sshAgentFallback || node('ssh-agent-fallback');
  dialog.sshAgentSocketRow = dialog.sshAgentSocketRow || node('ssh-agent-socket-row');
  dialog.sshAgentSocket = dialog.sshAgentSocket || node('ssh-agent-socket');
  dialog.sshAgentSave = dialog.sshAgentSave || node('ssh-agent-save');
  dialog.sshCaa = dialog.sshCaa || node('ssh-caa');
  dialog.sshCaaLine = dialog.sshCaaLine || node('ssh-caa-line');
  dialog.sshLogLabel = dialog.sshLogLabel || node('ssh-log-label');
  dialog.sshLog = dialog.sshLog || node('ssh-log');
  var bind = function (target, event, fn, flag) {
    if (!target || target[flag] || typeof target.addEventListener !== 'function') return;
    target[flag] = true;
    target.addEventListener(event, fn);
  };
  bind(dialog.addCloudToggle, 'click', function () { machinesAddCloudMode(dialog, !dialog.cloudOn); }, '__addCloudBound');
  bind(dialog.sshSubmit, 'click', function () { machinesCloudAddRun(dialog, d); }, '__sshAddBound');
  bind(dialog.sshTrust, 'click', function () {
    machinesCloudAddRun(dialog, Object.assign({}, d, { hostKeyConfirm: String(dialog.hostKeyFingerprint || '') }));
  }, '__sshTrustBound');
  // "Save and retry" writes the socket the refusal asked for, then re-runs the submit path.
  bind(dialog.sshAgentSave, 'click', function () { machinesCloudSaveAgentSocket(dialog, d); }, '__sshAgentSaveBound');
  machinesAddCloudMode(dialog, false);
  var nearby = machinesAddNearbyStart({
    node: dialog.nearby, esc: esc, doc: doc, codeInput: dialog.joinCodeInput,
    focusCode: function () { if (dialog.joinCodeInput && typeof dialog.joinCodeInput.focus === 'function') dialog.joinCodeInput.focus(); },
    request: d.request, setTimer: d.setTimer, clearTimer: d.clearTimer,
  });
  var stop = function () { nearby.stop(); if (dialog.addStop === stop) dialog.addStop = null; };
  dialog.addStop = stop;
  [dialog.cancel, node('add-close')].forEach(function (btn) { bind(btn, 'click', stop, '__addStopBound'); });
  return stop;
}
