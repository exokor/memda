//@provides: OWNER_ASK_PERMISSION_DECIDE_URL, OWNER_ASK_PERMISSION_PUSH_URL, ownerAskPermissionVncHost, ownerAskPermissionRowUrl, permissionAskActionsHtml, permissionAskNoteHtml, permissionAskGroupHtml, permissionAskRequest, permissionAskDecide, permissionAskPushRequest, permissionAskPush, permissionAskResultText, permissionAskPendingText, ownerAskPermissionApply, ownerAskPermissionHandleClick
// NO @needs line: every name this file reads from another module is a PARAMETER the caller passes (the
// escaper, the card class table, the merged ask rows) or a guarded page global resolved at call time
// (`machinesPageRowUrl`), so no load-order contract is declared — the same convention as
// public/js/core/owner-asks-cards.js's `_oacOutcome`.
//
// The CLIENT half of the `permission` owner-ask, in ONE leaf module.
//
// WHAT the owner is asked (item shape, produced by lib/owner-asks-permission.js): a REQUIRED macOS
// permission (Full Disk Access, Accessibility, …) is off for the app that runs the session. Nothing can
// switch it on remotely — a person has to do it in System Settings on THAT machine. So the card carries
// three actions and no "allow":
//   * "Open on <machine>"  — posts `{machine, id, decision:'open'}`; the box opens the exact pane.
//   * "Check again"        — posts `{machine, id, decision:'check'}`; the box re-probes and answers.
//   * "Screen Share"       — an `vnc://HOST` link (HOST = the machine row's url hostname) for the owner
//                            who is not in front of that machine. Omitted when no url is known.
// plus the shared Dismiss every other kind carries.
//
// ADDS a fourth action, but only when the hub annotated the item with its MDM
// state (`ask.mdm`; a hub that never mounted the annotator renders the card unchanged):
//   * "Grant automatically" — posts `{machine, fingerprint}` to `/api/mdm/pppc/push`; the hub pushes the
//                             PPPC profile to NanoMDM, so the card clears itself with no dismissal.
//                             It is the PRIMARY button for `ask.mdm.state === 'ready'`, and it
//                             stays for `'sent'` (the line above it says the profile is already granting).
//   * a static line + "Profile for IT admin" (a download of `ask.mdm.profileUrl`) for
//     `'managed_elsewhere'`, and a static line alone for `'identity_unstable'` — the two states where no
//     automatic grant is possible.
//
// WHY a leaf: public/js/core/owner-asks-inbox.js sits at its 1500-line cap, its style module is a leaf of
// its own, and public/index.html is line-frozen — so the permission card's renderer, its decide leg and its
// result copy live here, and the capped files gain only a one-line hook each.
//
// BOTH SHELLS LOAD THIS FILE. public/index.html loads it before owner-asks-cards.js; public/m/index.html
// loads it in the same position, so a `permission` card on the phone shows its "Open on <machine>" /
// "Check again" buttons too. Its ONE page-loaded "Mac" literal — the Machines card group title — was moved
// OUT of this file into the desktop-only caller that names it (public/js/app/machines-page.js), so the
// phone shell's copy scan (tests/phone-box-filter.test.js) stays green with no allow-list entry.
//
// The vnc HOST is derived from the machine row the page already holds (`/api/machines` → the Machines page
// state) and is NEVER logged, stored or sent anywhere: it exists only inside the `href` this module renders.
//
// The decide leg's deps: a page (the phone) that must carry its own auth/identity posts them on
// `globalThis.CTM_OWNER_ASK_PERMISSION_DEPS` (`{fetchImpl}`); a page with none (the desktop) reads `{}` and
// the leg uses the page's plain `fetch`. `public/m/owner-asks.js` publishes the phone's authenticated
// `request` there, so a phone permission decide travels the SAME path as every other phone owner-ask
// decision (the private lease and identity cache live inside app.js's `api()`, never a raw fetch).

const OWNER_ASK_PERMISSION_DECIDE_URL = '/api/owner-asks/decide';
/** The "Grant automatically" leg — the hub pushes the Mac's PPPC profile to NanoMDM. */
const OWNER_ASK_PERMISSION_PUSH_URL = '/api/mdm/pppc/push';

/** The click leg's page-level deps, or `{}` — see the file header. Read at CLICK time, so a page that
 *  publishes them after this script evaluates (the phone publishes them in /m/owner-asks.js's `install()`)
 *  is still honoured. */
function _opcPageDeps() {
  const g = typeof globalThis === 'object' && globalThis ? globalThis : null;
  const deps = g ? g.CTM_OWNER_ASK_PERMISSION_DEPS : null;
  return deps && typeof deps === 'object' ? deps : {};
}

function _opcText(value, max = 400) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

// The Automation rows, keyed by the
// ask's `ref.rowId`, and the target app each one automates — the client mirror of
// lib/owner-asks-permission.js's AUTOMATION_ROWS, so the result sentence names the same app the server's
// copy does. (`permissionAskResultText` runs only after a `request` decision, whose button the card
// renders only when `ask.actions` carries `request`, so a row absent here is unreachable in practice.)
const OPC_AUTOMATION_APPS = Object.freeze({
  automation_messages: 'Messages',
  automation_calendar: 'Calendar',
  automation_reminders: 'Reminders',
});

/** The app an ask automates ("Messages"); 'the app' when the row id is unknown (never reached). */
function _opcAutomationApp(ask) {
  const rowId = _opcText(ask && ask.ref && ask.ref.rowId, 120);
  return OPC_AUTOMATION_APPS[rowId] || 'the app';
}

/** The app name the sentence names — 'Memda' for a bundle identity, else the path basename
 *  (mirrors lib/owner-asks-permission.js's `_appName`); 'Memda' when the ask names no identity. */
function _opcAppName(ask) {
  const ref = ask && ask.ref && typeof ask.ref === 'object' ? ask.ref : {};
  if (_opcText(ref.identityKind, 40) === 'bundle') return 'Memda';
  const p = _opcText(ref.identityPath, 400);
  const base = p.split('/').filter(Boolean).pop() || '';
  return base || 'Memda';
}

function _opcEsc(value) {
  return _opcText(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** The `vnc://` host of a machine row's `url`, or '' — the whole of the HOST = hostname rule. A url
 *  the URL parser refuses (or a realm with no URL) yields '' rather than a broken link. */
function ownerAskPermissionVncHost(url) {
  const raw = _opcText(url, 2000);
  if (!raw || typeof URL !== 'function') return '';
  try {
    return _opcText(new URL(raw).hostname, 400);
  } catch {
    // HANDLE: an unparseable url simply offers no Screen Share button — never a thrown click.
    return '';
  }
}

/**
 * The `url` this page holds for machine `machineId`, or ''. Resolution order: an injected `deps.rowUrl`
 * (the tests' seam), then the Machines page's own reader (`machinesPageRowUrl`, a top-level function of a
 * plain classic script, so it is on `globalThis`), then the same page's raw roster. Read-only and never
 * logged: the value is used for the `href` of one link and dropped.
 */
function ownerAskPermissionRowUrl(machineId, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const id = _opcText(machineId, 200);
  if (!id) return '';
  if (typeof d.rowUrl === 'function') return _opcText(d.rowUrl(id), 2000);
  const g = typeof globalThis === 'object' && globalThis ? globalThis : null;
  if (!g) return '';
  if (typeof g.machinesPageRowUrl === 'function') {
    try {
      const url = _opcText(g.machinesPageRowUrl(id), 2000);
      if (url) return url;
    } catch {
      /* expected: a page whose Machines reader throws mid-load falls through to the raw roster below */
    }
  }
  const state = g._machinesPageState;
  const rows = state && Array.isArray(state.machines) ? state.machines : [];
  for (const row of rows) {
    if (row && _opcText(row.instanceId, 200) === id) return _opcText(row.url, 2000);
  }
  return '';
}

/**
 * The permission card's action row, as an array of HTML strings.
 *
 * With no `ask.mdm` (a hub that never mounted an annotator) this is EXACTLY the row
 * "Open on <machine>", "Check again", then "Screen Share" when a vnc host is known.
 *
 * With `ask.mdm.state` the row gains the automatic-grant shape:
 *   * `ready`             — the FIRST button is "Grant automatically" (`data-owner-ask-permission="grant"`);
 *                           "Open on <machine>" drops to the secondary slot.
 *   * `sent`              — the same primary, plus the line that says the profile is already granting it.
 *   * `managed_elsewhere` — the line that names the other organization's MDM, a "Profile for IT admin"
 *                           download link to `ask.mdm.profileUrl`, and the normal "Open on <machine>".
 *   * `identity_unstable` — the line that says no profile can target this build yet.
 *   * anything else (`unconfigured`, `not_grantable`, …) — the row, unchanged.
 *
 * `opts.buttonClass` / `opts.primaryButtonClass` let each surface dress the buttons with its own class
 * table (the popover's `.owner-ask-action`, the Machines card's `.mpc-btn`); the `data-owner-ask-permission`
 * hook is what the ONE click leg (below) reads on both. The anchors/buttons carry machine+id+fingerprint,
 * never the vnc host alone. NO copy here may contain the word "Mac" — this file loads on the phone
 * (tests/phone-box-filter.test.js scans it), and the copy below is machine-neutral on purpose.
 */
function permissionAskActionsHtml(ask, esc, opts) {
  const escape = typeof esc === 'function' ? esc : _opcEsc;
  const o = opts && typeof opts === 'object' ? opts : {};
  const buttonClass = _opcText(o.buttonClass, 200) || 'owner-ask-action';
  const primaryButtonClass = _opcText(o.primaryButtonClass, 200) || buttonClass + ' owner-ask-action-primary';
  const machine = _opcText(ask && ask.machine, 200);
  const id = _opcText(ask && ask.id, 300);
  const name = _opcText(ask && ask.machineName, 200) || machine || 'that machine';
  const fingerprint = _opcText(ask && ask.ref && ask.ref.fingerprint, 200);
  // The permission row's own id (`automation_messages`, `fda`, …). Carried
  // on the button so the click leg can name the app an Automation request result line is about.
  const rowId = _opcText(ask && ask.ref && ask.ref.rowId, 120);
  const mdm = ask && ask.mdm && typeof ask.mdm === 'object' ? ask.mdm : null;
  const state = _opcText(mdm && mdm.state, 40);
  const profileUrl = _opcText(mdm && mdm.profileUrl, 2000);
  const attrs = ' data-owner-ask-machine="' + escape(machine) + '" data-owner-ask-id="' + escape(id) + '"'
    + ' data-owner-ask-name="' + escape(name) + '" data-owner-ask-fingerprint="' + escape(fingerprint) + '"'
    + ' data-owner-ask-row="' + escape(rowId) + '"';
  const button = (action, label, primary) => '<button type="button" class="'
    + escape(primary ? primaryButtonClass : buttonClass) + '"'
    + ' data-owner-ask-permission="' + escape(action) + '"' + attrs + '>' + escape(label) + '</button>';
  // The MDM state line reuses the row's own `.owner-ask-detail` class (styled in public/m/app.css and in
  // owner-asks-inbox-style.js), so no surface needs a new class nor a new CSS rule.
  const line = (text) => '<div class="owner-ask-detail" data-owner-ask-permission-mdm="'
    + escape(state) + '">' + escape(text) + '</div>';

  // The Open action is offered only when the ask itself says so (`actions`
  // carries `open`), or for a LEGACY item that carries no actions array at all. The server already omits
  // `open` for a `not_determined` Automation row, so "Ask macOS" stands alone rather than opening a pane
  // with no switch to flip. `canRequest` also suppresses the unusable identity_unstable line.
  const actions = Array.isArray(ask && ask.actions) ? ask.actions : null;
  const canRequest = actions !== null && actions.indexOf('request') !== -1;
  const openAllowed = actions === null || actions.indexOf('open') !== -1;

  const out = [];
  if (state === 'sent') {
    out.push(line('Your MDM profile is granting this on ' + name + '; this clears by itself within a few minutes.'));
  } else if (state === 'managed_elsewhere') {
    out.push(line(name + " is managed by another organization's MDM. Give your IT admin the profile."));
    if (profileUrl) {
      out.push('<a class="' + escape(buttonClass) + '" href="' + escape(profileUrl) + '"'
        + ' data-owner-ask-permission="it-admin" download>Profile for IT admin</a>');
    }
  } else if (state === 'identity_unstable' && !canRequest) {
    out.push(line('This Memda build has no stable signature, so a profile cannot target it yet.'));
  }

  // An ask whose actions carry `request` is an Automation row macOS
  // has not asked about yet — its main action raises the consent dialog on the owning box. Everything
  // else keeps the shape.
  if (state === 'ready' || state === 'sent') {
    out.push(button('grant', 'Grant automatically', true));
    if (openAllowed) out.push(button('open', 'Open on ' + name, false));
  } else if (canRequest) {
    out.push(button('request', 'Ask macOS on ' + name, true));
    if (openAllowed) out.push(button('open', 'Open on ' + name, false));
  } else if (openAllowed) {
    out.push(button('open', 'Open on ' + name, true));
  }
  out.push(button('check', 'Check again', false));
  // The permission card's OWN Dismiss — it posts `decision:'decline'` to the owning box
  // (a per-Mac refusal recorded in that machine's ledger), NOT the per-browser hide every other card's
  // Dismiss uses. Machine-neutral copy (this file loads on the phone).
  out.push(button('decline', 'Don\'t ask again', false));
  const host = ownerAskPermissionVncHost(ownerAskPermissionRowUrl(machine, o));
  if (host) {
    out.push('<a class="' + escape(buttonClass) + '" href="' + escape('vnc://' + host) + '"'
      + ' data-owner-ask-permission="screen"' + attrs + '>Screen Share</a>');
  }
  return out;
}

/** The result line's own node, empty until a decision lands (the click leg fills it IN PLACE, so a
 *  popover repaint is never needed to show the answer). '' for a non-permission ask. */
function permissionAskNoteHtml(ask, esc) {
  if (!ask || _opcText(ask.kind, 40) !== 'permission') return '';
  const escape = typeof esc === 'function' ? esc : _opcEsc;
  const cls = _opcText(ask.noteClass, 200) || 'owner-ask-detail';
  // The note is a live region, so a screen reader announces the pending line
  // and then the result sentence the click leg writes into it in place.
  return '<div class="' + escape(cls) + '" data-owner-ask-permission-note="1" aria-live="polite"></div>';
}

/** The body `POST /api/owner-asks/decide` receives for a permission action — exactly
 *  `{machine, id, decision}`, the three fields the route's permission branch reads. */
function permissionAskRequest(ask, decision) {
  return {
    machine: _opcText(ask && ask.machine, 200),
    id: _opcText(ask && ask.id, 300),
    decision: _opcText(decision, 40),
  };
}

/**
 * Post one permission decision and normalize the answer to `{ok, status, body}` (never a throw) —
 * the same shape public/js/core/owner-asks-inbox.js's `decideOwnerAsk` answers with. `deps.fetchImpl` is
 * the test seam; `deps.url` overrides the route (the tests point it at a stub).
 */
function permissionAskDecide(ask, decision, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const request = permissionAskRequest(ask, decision);
  const fetchImpl = typeof d.fetchImpl === 'function' ? d.fetchImpl : (typeof fetch === 'function' ? fetch : null);
  const valid = request.machine && request.id
    && (request.decision === 'open' || request.decision === 'check' || request.decision === 'decline' || request.decision === 'request');
  if (!valid || typeof fetchImpl !== 'function') {
    return Promise.resolve({ ok: false, status: 0, body: { error: 'invalid_request' } });
  }
  const url = _opcText(d.url, 300) || OWNER_ASK_PERMISSION_DECIDE_URL;
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(request),
  };
  return Promise.resolve(fetchImpl(url, init)).then(async (response) => {
    const status = Number(response && response.status) || 0;
    let body = {};
    if (response && typeof response.json === 'function') {
      try {
        const parsed = await response.json();
        body = parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        // HANDLE: a non-JSON body carries no state — the status still decides the copy below.
        body = {};
      }
    }
    return { ok: status >= 200 && status < 300 && body.ok !== false, status: status, body: body };
  }, (error) => ({ ok: false, status: 0, body: { error: _opcText(error && error.message, 200) || 'network' } }));
}

/**
 * The body `POST /api/mdm/pppc/push` receives — exactly `{machine, fingerprint}`, the two
 * fields the route's handler reads. The fingerprint comes from the ask's `ref`, not the DOM.
 */
function permissionAskPushRequest(ask) {
  return {
    machine: _opcText(ask && ask.machine, 200),
    fingerprint: _opcText(ask && ask.ref && ask.ref.fingerprint, 200),
  };
}

/**
 * Post one "grant automatically" push and normalize the answer to `{ok, status, body}` (never
 * a throw) — the same shape `permissionAskDecide` answers with, through the SAME `deps.fetchImpl` seam and
 * `deps.pushUrl` override. The route's `state` (`sent`, `managed_elsewhere`, `unconfigured`, …) rides in
 * `body.state`; the result line shows it verbatim.
 */
function permissionAskPush(ask, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const request = permissionAskPushRequest(ask);
  const fetchImpl = typeof d.fetchImpl === 'function' ? d.fetchImpl : (typeof fetch === 'function' ? fetch : null);
  const valid = request.machine && request.fingerprint;
  if (!valid || typeof fetchImpl !== 'function') {
    return Promise.resolve({ ok: false, status: 0, body: { error: 'invalid_request' } });
  }
  const url = _opcText(d.pushUrl, 300) || OWNER_ASK_PERMISSION_PUSH_URL;
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(request),
  };
  return Promise.resolve(fetchImpl(url, init)).then(async (response) => {
    const status = Number(response && response.status) || 0;
    let body = {};
    if (response && typeof response.json === 'function') {
      try {
        const parsed = await response.json();
        body = parsed && typeof parsed === 'object' ? parsed : {};
      } catch {
        // HANDLE: a non-JSON body carries no state — the status still decides the copy below.
        body = {};
      }
    }
    return { ok: status >= 200 && status < 300 && body.ok !== false, status: status, body: body };
  }, (error) => ({ ok: false, status: 0, body: { error: _opcText(error && error.message, 200) || 'network' } }));
}

/** The sentence the card shows for a settled decision — "Opened on <machine>'s screen …" for
 *  `open`, "Granted" / "Still off" for `check` (the `state`), the server's own `state` for `grant`
 *  (`sent`, or the skip reason the route returned), and an honest retry line for a failure. */
function permissionAskResultText(ask, decision, result) {
  const name = _opcText(ask && ask.machineName, 200) || _opcText(ask && ask.machine, 200) || 'that machine';
  const body = result && result.body && typeof result.body === 'object' ? result.body : {};
  const state = _opcText(body.state, 40);
  const ok = !!(result && result.ok === true);
  if (decision === 'open') {
    return ok
      ? "Opened on " + name + "'s screen — use Screen Sharing if you are not there"
      : 'Could not open it on ' + name + ' — try again';
  }
  if (decision === 'check') {
    if (!ok) return 'Could not check ' + name + ' — try again';
    return state === 'granted' ? 'Granted' : 'Still off';
  }
  // The "Ask macOS" result — one plain sentence per exact server state, each
  // naming the next step. A failed POST is its own honest line; every state the server can send has one.
  if (decision === 'request') {
    const app = _opcAutomationApp(ask);
    const appName = _opcAppName(ask);
    if (!ok) return 'Could not reach ' + name + ' — try again.';
    if (state === 'granted') return appName + ' can now control ' + app + ' on ' + name + '.';
    if (state === 'denied') {
      return "You chose Don't Allow. In System Settings › Automation › " + appName + ' on ' + name
        + ', switch ' + app + ' on — Open on ' + name + ' is now offered.';
    }
    if (state === 'app_not_running') return 'Open ' + app + ' on ' + name + ', then Ask macOS again.';
    if (state === 'no_answer') return 'No one answered the dialog on ' + name + ' within 2 minutes. Ask again when you are at ' + name + '.';
    if (state === 'no_prompt') {
      return 'macOS on ' + name + ' would not show its dialog for this ' + appName
        + ' build, so this cannot be turned on from here. Use Don\'t ask again to stop this card.';
    }
    if (state === 'unavailable') return 'This ' + appName + ' build on ' + name + ' has no permission helper; Ask macOS cannot run there.';
    return 'macOS recorded no answer on ' + name + '. Check again after answering the dialog.';
  }
  if (decision === 'grant') {
    if (ok && state === 'sent') return 'Sending the profile to ' + name + ' — it clears by itself within a few minutes';
    return state ? 'Could not grant automatically on ' + name + ' — ' + state : 'Could not grant automatically on ' + name + ' — try again';
  }
  // The Dismiss is a per-Mac decline. The box records it in that machine's ledger, so the
  // ask stops coming back on THIS machine until the evidence changes.
  if (decision === 'decline') {
    return ok ? 'Won\'t ask again on ' + name + '.' : 'Could not save that on ' + name + ' — try again';
  }
  return '';
}

/** The result node a click writes into: the nearest permission row/item that holds one, so two rows of the
 *  same machine can never write into each other's line. */
function _opcNoteNode(button) {
  if (!button || typeof button.closest !== 'function') return null;
  const scope = button.closest('[data-owner-ask-permission-item]') || button.closest('[data-owner-ask-item]');
  if (!scope || typeof scope.querySelector !== 'function') return null;
  return scope.querySelector('[data-owner-ask-permission-note]');
}

/**
 * The sentence the note shows the MOMENT a permission action starts, before
 * the POST settles — "Ask macOS" blocks for up to 120 s with no other visible sign. A `request` names the
 * exact dialog and machine; every other action is the plain "Working…".
 */
function permissionAskPendingText(ask, decision) {
  if (decision !== 'request') return 'Working…';
  const name = _opcText(ask && ask.machineName, 200) || _opcText(ask && ask.machine, 200) || 'that machine';
  const app = _opcAutomationApp(ask);
  const appName = _opcAppName(ask);
  return 'Asking macOS on ' + name + '… A "' + appName + ' wants to control ' + app + '" dialog should appear on '
    + name + "'s screen — choose OK. This waits up to 2 minutes.";
}

/**
 * Run one permission action — post it, then write the answer into the row's own note node and clear
 * the in-flight `aria-disabled`. Resolves `{ok, status, body}`; a caller that only wants the copy reads
 * `permissionAskResultText`. `deps.note`/`deps.button` are the test seams; either may be absent (a realm
 * with no DOM still posts). The pending line is written BEFORE the await, so a 120 s request shows
 * something the whole time.
 */
async function ownerAskPermissionApply(ask, decision, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const button = d.button && typeof d.button === 'object' ? d.button : null;
  if (button && typeof button.setAttribute === 'function') button.setAttribute('aria-disabled', 'true');
  const note = d.note || _opcNoteNode(button);
  if (note && typeof note === 'object') note.textContent = permissionAskPendingText(ask, decision);
  const result = decision === 'grant' ? await permissionAskPush(ask, d) : await permissionAskDecide(ask, decision, d);
  const text = permissionAskResultText(ask, decision, result);
  if (note && typeof note === 'object') note.textContent = text;
  if (button && typeof button.removeAttribute === 'function') button.removeAttribute('aria-disabled');
  if (typeof d.onSettled === 'function') d.onSettled(result);
  return result;
}

/**
 * The ONE delegated click leg, bound to `document` in the capture phase by this module (so
 * neither capped file needs a line). Returns false for anything that is not one of THIS card's decision
 * buttons (`open`, `check`, the `grant`, the `decline`) — the "Screen Share" anchor carries
 * `data-owner-ask-permission="screen"`, and the "Profile for IT admin" carries `"it-admin"`; both are
 * left alone, so their own navigation/download happens unchanged. True means "this module owns the click".
 */
function ownerAskPermissionHandleClick(event, deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const target = event && event.target;
  if (!target || typeof target.closest !== 'function') return false;
  const button = target.closest('[data-owner-ask-permission]');
  if (!button || typeof button.getAttribute !== 'function') return false;
  const decision = _opcText(button.getAttribute('data-owner-ask-permission'), 40);
  if (decision !== 'open' && decision !== 'check' && decision !== 'grant' && decision !== 'decline' && decision !== 'request') return false;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  const ask = {
    kind: 'permission',
    machine: _opcText(button.getAttribute('data-owner-ask-machine'), 200),
    id: _opcText(button.getAttribute('data-owner-ask-id'), 300),
    machineName: _opcText(button.getAttribute('data-owner-ask-name'), 200),
    ref: { fingerprint: _opcText(button.getAttribute('data-owner-ask-fingerprint'), 200), rowId: _opcText(button.getAttribute('data-owner-ask-row'), 120) },
  };
  ownerAskPermissionApply(ask, decision, Object.assign({}, d, { button: button })).catch(() => {
    /* expected: permissionAskDecide already turns every failure into its own retry line and the note
       write is DOM-only, so this tail can only fire on a hostile DOM — never as a real error. */
  });
  return true;
}

/**
 * The machine's own permission asks as a card group — its title, then one row per item
 * naming the machine that owns it. '' when the machine owns none, so a card with nothing to ask for looks
 * exactly as it did before. `machineRow` is the Machines page row (`instanceId`/`displayName`), `classes`
 * the surface's card class table, `rows` the merged owner-ask items. `deps.groupTitle` is the group's own
 * title, supplied by the DESKTOP-only caller (public/js/app/machines-page.js) — a surface that names no
 * title (the phone Machines page) renders no group, so no "Mac" copy lives in a phone-loaded file.
 */
function permissionAskGroupHtml(machineRow, classes, esc, rows, deps) {
  const escape = typeof esc === 'function' ? esc : _opcEsc;
  const c = classes && typeof classes === 'object' ? classes : {};
  const d = deps && typeof deps === 'object' ? deps : {};
  const machineId = _opcText(machineRow && machineRow.instanceId, 200);
  if (!machineId) return '';
  const groupTitle = _opcText(d.groupTitle, 200);
  if (!groupTitle) return '';
  const items = (Array.isArray(rows) ? rows : []).filter((item) => item
    && _opcText(item.kind, 40) === 'permission'
    && _opcText(item.machine, 200) === machineId);
  // The quiet lines the hub carries for this machine (a declined permission). They render
  // as ONE muted line each, with NO button and NO ask — so the group can exist with no item at all.
  const notes = (Array.isArray(d.permissionNotes) ? d.permissionNotes : [])
    .map((entry) => _opcText(entry && entry.text, 400)).filter(Boolean);
  if (!items.length && !notes.length) return '';
  const classToken = (name, fallback) => _opcText(c[name], 200) || fallback;
  const title = classToken('accessGroupTitle', 'mpc-access-group-title');
  const facts = classToken('accessFacts', 'mpc-facts mpc-access-facts');
  const fact = classToken('fact', 'mpc-fact');
  const note = classToken('note', 'mpc-note');
  const actions = classToken('actions', 'mpc-actions');
  const buttonClass = classToken('btn', 'mpc-btn');
  const primaryButtonClass = classToken('primary', 'mpc-btn mpc-primary');
  const body = items.map((item) => {
    const rowId = _opcText(item && item.id, 300);
    const rowTitle = _opcText(item && item.title, 400);
    const detail = _opcText(item && item.detail, 600);
    const buttons = permissionAskActionsHtml(item, escape, {
      buttonClass: buttonClass,
      primaryButtonClass: primaryButtonClass,
      rowUrl: d.rowUrl,
    });
    return '<div class="' + escape(fact) + '" data-access-row="mac-permission"'
      + ' data-owner-ask-permission-item="' + escape(_opcText(item && item.machine, 200) + '/' + rowId) + '">'
      + '<dt>Permission</dt>'
      + '<dd><div>' + escape(rowTitle) + '</div>'
      + (detail ? '<div class="' + escape(note) + '">' + escape(detail) + '</div>' : '')
      + '<div class="' + escape(actions) + '">' + buttons.join('') + '</div>'
      + permissionAskNoteHtml({ kind: 'permission', noteClass: note }, escape)
      + '</dd></div>';
  }).join('');
  const notesHtml = notes.map((text) => '<div class="' + escape(note) + '" data-access-row="mac-permission-note">'
    + escape(text) + '</div>').join('');
  return '<div class="' + escape(title) + '">' + escape(groupTitle) + '</div>'
    + '<dl class="' + escape(facts) + '" data-access-group="mac-permissions">' + body + notesHtml + '</dl>';
}

/* The page-level binding: ONE capture-phase click listener, so both surfaces this module renders for (the
 * owner-ask popover and the Machines card) work without either capped page file gaining a line. Guarded for
 * node, and idempotent across a re-load. */
if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function'
  && typeof globalThis === 'object' && globalThis && globalThis.__ctmOwnerAskPermissionBound !== true) {
  globalThis.__ctmOwnerAskPermissionBound = true;
  document.addEventListener('click', (event) => { ownerAskPermissionHandleClick(event, _opcPageDeps()); }, true);
}

if (typeof globalThis === 'object' && globalThis) {
  // The desktop page's own handle for this module (public/js/machines-card-html.js reads it): a phone
  // realm that never loads this file renders no group, rather than a broken card.
  globalThis.CtmOwnerAskPermission = {
    permissionAskGroupHtml: permissionAskGroupHtml,
    permissionAskActionsHtml: permissionAskActionsHtml,
    permissionAskNoteHtml: permissionAskNoteHtml,
    ownerAskPermissionVncHost: ownerAskPermissionVncHost,
    ownerAskPermissionRowUrl: ownerAskPermissionRowUrl,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    OWNER_ASK_PERMISSION_DECIDE_URL, OWNER_ASK_PERMISSION_PUSH_URL,
    ownerAskPermissionVncHost, ownerAskPermissionRowUrl,
    permissionAskActionsHtml, permissionAskNoteHtml, permissionAskGroupHtml,
    permissionAskRequest, permissionAskDecide, permissionAskPushRequest, permissionAskPush,
    permissionAskResultText, permissionAskPendingText,
    ownerAskPermissionApply, ownerAskPermissionHandleClick,
  };
}
