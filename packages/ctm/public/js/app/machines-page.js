// public/js/app/machines-page.js — the desktop Machines page.
//
// The Machines page replaces Settings → Machines in place: nav target `machines`, hash
// `#machines`, and index.html's hash router aliases `#setup&tab=machines` onto it. This Mac is the
// first card; every registry member follows.
//
//   * Every setting on a card is MACHINE-OWNED: rename / favorite / hide POST
//     /api/machine-self on the machine they describe (`?machine=<id>` for a member), never a local
//     pref — so two primaries and a phone agree. The ONE local write is the viewer's own
//     open/closed section state (MACHINES_PAGE_SECTIONS_KEY): a machine setting is never
//     mirrored into it, and a phone's copy of that state is that phone's own.
//   * Live numbers come from the box's own host samples: one `GET /api/host/stats?since=…`
//     per reachable row (the response carries `latest` AND the retained history) and one for This
//     Mac. Each metric is ONE `<path>` whose gaps are `M` moves.
//   * ONE poll timer (60 s) runs only while the panel is visible. It is cleared when the panel hides
//     and when document.hidden turns true. `_machinesPageTimers` is the seam a test injects.
//
// Plain classic script, like public/js/app/worktrees-panel.js: the top-level statements are function
// declarations and literal `var`s, and it is deliberately NOT strict mode.

var MACHINES_PAGE_POLL_MS = 60000;
var MACHINES_PAGE_HISTORY_MS = 24 * 60 * 60 * 1000;
// The viewer's own open/closed section state (`<machineId>:<section>` → true). A VIEW
// preference, never a machine setting; every read and write is guarded.
var MACHINES_PAGE_SECTIONS_KEY = 'ctm.machines.sections';
// The hub re-reads a box's sample at most once per 60 s, so a sample older than three
// refreshes is LABELLED, never shown as the box's current number. The window itself is the
// shared MACHINE_STATS_STALE_MS (public/js/machine-pool-shared.js) — one number, every reader.
// The agent labels ("Claude"/"Codex") are the shared MACHINE_AGENT_LABELS in the same file.

var _machinesPageState = {
  machines: [],
  hubNetworkSuspect: false,
  pool: null, selfHub: null, // The fleet bar's facts — the raw /api/pool/status body + the /api/machines selfHub, already fetched
  // The raw /api/owner-presence body, read on this page's own poll and handed to
  // machinesFleetFacts as `ownerPresence`; null = unknown, and the unknown-presence sentence keeps today's rule.
  ownerPresence: null, replicas: null, // The raw /api/pool/replicas rows handed to machinesFleetFacts; null = no read ⇒ no card copy block

  self: null,               // /api/host/stats for This Mac: { latest, samples }
  selfSettings: null,       // /api/machine-self: { displayName, favorite, hidden }
  selfInstanceId: '',
  histories: Object.create(null),
  origins: [],              // the dial cache (ctm.pool.origins) — which members this device reached
  loading: false,
  loaded: false,
  error: '',
  // The hub-bridge access
  // surface. `access.trust` is the trust policy (GET /api/hub-bridge/trust), `access.grants`
  // every live grant and `access.pending` every open ask (GET /api/hub-bridge/grants), and
  // `accessAudit` the last 20 audit rows per machine (GET /api/hub-bridge/audit). `accessPendingIndex`
  // is pending-id -> row, so a grant-button click knows the caller session, tier and choice.
  access: null,
  accessAudit: Object.create(null),
  accessAuditSummary: Object.create(null),   // The same read's summary, per machine
  accessPendingIndex: Object.create(null),
  // THIS machine's own access status — GET /api/access/status, read ONCE per poll
  // (No per-card request, exactly one producer window per minute on the server). A remote card
  // never reads this: its summary rides the /api/machines row the same poll already fetched.
  accessStatus: null,
};

// pendingId -> the open ask. Rendered as a banner on the session toolbar the ask names.
var _machinesPageBanners = Object.create(null);

// The seam: the panel's timer and clock are injectable so a test can prove the timer stops
// without sleeping. `now` is never called from a hidden path — every caller passes it in or reads it
// here, so the tested paths are clock-free.
var _machinesPageTimers = {
  set: function (fn, ms) { return setTimeout(fn, ms); },
  clear: function (id) { if (id != null) clearTimeout(id); },
  now: function () { return Date.now(); },
};
var _machinesPagePollTimer = null;
var _machinesPageVisibilityBound = false;
// The nodes openAddMachineDialog() built, so the dialog is testable without a real event loop.
var _machinesPageDialog = null;

function machinesPageSetTimers(next) {
  if (!next) return _machinesPageTimers;
  if (typeof next.set === 'function') _machinesPageTimers.set = next.set;
  if (typeof next.clear === 'function') _machinesPageTimers.clear = next.clear;
  if (typeof next.now === 'function') _machinesPageTimers.now = next.now;
  return _machinesPageTimers;
}

function machinesPageNow() {
  var value = Number(_machinesPageTimers.now());
  return Number.isFinite(value) ? value : 0;
}

// The one escape helper the app ships (public/js/core/01-util.js, loaded before this file). Never a
// raw innerHTML of server data.
function mEsc(value) {
  if (typeof escHtml === 'function') return escHtml(value);
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── request plumbing ────────────────────────────────────────────────────────────────────────────
// Moved from public/js/core/session-commands.js with the Settings card: ONE definition of the
// machine-write headers, owned by the page that makes the writes.
function _machinesHeaders() {
  var headers = { 'Content-Type': 'application/json' };
  if (typeof state !== 'undefined' && state && state.clientId) headers['X-CTM-Client-Id'] = state.clientId;
  return headers;
}

function machinesPageToken() {
  return (typeof state !== 'undefined' && state && state.token) ? String(state.token) : '';
}

// The app's convention for a mutating call (see public/js/app/worktrees-panel.js): the token rides
// the query string, the content type rides the headers.
function machinesPageUrl(path, extra) {
  var query = 'token=' + encodeURIComponent(machinesPageToken()) + (extra ? '&' + extra : '');
  return path + (path.indexOf('?') === -1 ? '?' : '&') + query;
}

function machinesPageServerError(payload, status) {
  if (payload && typeof payload === 'object') { if (payload.error) return String(payload.error); if (payload.code) return String(payload.code); }
  return 'HTTP ' + status;
}

// The ONE visible-text path for a code — a hub-bridge WRITE's own refusals first say why (js/machine-pool-hub-bridge.js `HUB_BRIDGE_ERROR_TEXT`, loaded before this file), everything else is this page's own map; either way the raw code never rides the text (machinesPageServerError stays its reader, the toast puts it on `data-code`).
function machinesPagePlain(code, fallback) { var bridge = typeof hubBridgeErrorText === 'function' ? hubBridgeErrorText(code) : ''; return bridge || (typeof machinesErrorText === 'function' ? machinesErrorText(code, fallback) : String(fallback || code || '')); }
function machinesPageServerPlain(payload, status, fallback) { return machinesPagePlain(machinesPageServerError(payload, status), fallback); }

function machinesPageJson(path, options) {
  var opts = options || {};
  return fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? _machinesHeaders() : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    cache: 'no-store',
    signal: opts.signal,   // "Stop waiting" aborts the in-flight read through this one seam
  }).then(function (res) {
    return res.json().catch(function () { return null; }).then(function (data) {
      return { ok: res.ok, status: res.status, data: data };
    });
  });
}

function machinesPageToast(text, code) {
  var message = String(text || '');
  var panel = document.getElementById('machines-panel');
  var node = panel ? panel.querySelector('.machines-page-toast') : null;
  if (node) { node.textContent = message; node.classList.toggle('show', !!message); if (typeof node.setAttribute === 'function') node.setAttribute('data-code', message ? String(code || '') : ''); } // The code rides `data-code`, never the visible text.
  // An empty message CLEARS the inline note; it must never pop an empty global toast.
  if (message && typeof toast === 'function') toast(message);
  return message;
}

// ── sparkline ───────────────────────────────────────────────────────────────────────────
// sparklineSvg and the series/fact formatters below are the ONE shared copy in
// public/js/machine-pool-shared.js (the phone renders the same sparks and the same facts). Each name
// stays here as a thin delegate so the page's own call sites, and any spec that names them, keep
// working.
function machinesCpuSeries(history) {
  return machineCpuSeries(history);
}

function machinesMemSeries(history) {
  return machineMemSeries(history);
}

function machinesHistoryRows(history) {
  return machineHistoryRows(history);
}

function machinesLastValue(series) {
  return machineLastValue(series);
}

// ── formatting ──────────────────────────────────────────────────────────────────────────────────
// The card's "how long ago" line is the shared pair machineHealthLabel / machineLastSeenText
// (public/js/machine-pool-shared.js), the SAME two functions the phone card calls, so a phone card
// and a desktop card can never disagree about a box's state or when it was last seen.

function machinesFormatBytes(value) {
  return machineFormatBytes(value);
}

function machinesFormatPct(value) {
  return machineFormatPct(value);
}

function machinesAgentText(agents, presence) {
  return machineAgentText(agents, presence);
}

function machinesTaskLine(tasks) {
  return machineTaskLine(tasks);
}

function machinesGpuText(gpu) {
  return machineGpuText(gpu);
}

function machinesPowerText(sample, history, now) {
  return machinePowerText(sample, history, now);
}

// The box's update status line.
// The rule lives in the shared presenter (machineFleetLine); here is only its markup, so the phone
// card renders the same bytes. '' (no markup at all) when there is nothing honest to say.
function machinesPageFleetHtml(machine) {
  var fleet = machineFleetLine(machine);
  if (!fleet) return '';
  return '<div class="mpc-fleet" data-fleet-tone="' + mEsc(fleet.tone) + '" title="' + mEsc(fleet.title) + '">' + mEsc(fleet.text) + '</div>';
}

function machinesCredentialBadge(machine, isSelf) {
  var credential = String((machine && machine.peerCredential) || (isSelf ? 'self' : 'missing'));
  if (isSelf) return { html: '<span class="mpc-cred" data-cred="self" title="This computer runs the sessions itself">This computer</span>', action: '' };
  if (credential === 'pool') {
    return { html: '<span class="mpc-cred" data-cred="pool" title="Dialled with the shared pool secret">Pool</span>', action: '' };
  }
  if (credential === 'env') {
    // An env-token box is a one-way member. "Upgrade connection" runs the pairing flow against
    // THAT row — its address and its instance id are the two facts the row already has, so the
    // operator only supplies a code from the box and the hub can insist the address answers as this id.
    return {
      html: '<span class="mpc-cred" data-cred="env" title="Legacy env token — a one-way member">Env token</span>',
      action: '<button type="button" class="mpc-btn" onclick="machinesPageUpgradeConnection('
        + mEsc(JSON.stringify(String((machine && machine.instanceId) || ''))) + ','
        + mEsc(JSON.stringify(String((machine && machine.url) || ''))) + ')">Upgrade connection</button>',
    };
  }
  return { html: '<span class="mpc-cred" data-cred="missing" title="No credential this hub can dial it with">No credential</span>', action: '' };
}

// The optional `title` is the fact's tooltip (what the number counts), escaped here like the label.
function machinesStatBlock(label, value, title) {
  if (!value) return '';
  return '<div class="mpc-fact"><dt>' + mEsc(label) + '</dt>'
    + '<dd' + (title ? ' title="' + mEsc(title) + '"' : '') + '>' + value + '</dd></div>';
}

// ── "Sign in to <member> too" ───────────────────────────────────────────────────────────────
// The phone's twin of this row is public/m/machines.js `signInRowHtml`. Passkeys are pinned to an
// exact hostname (rpId = hostname), so a member can only be signed in from ITS OWN origin; this row
// is the one-tap way there. `ctm.pool.origins` is the same dial cache public/m/pool-failover.js
// keeps — the only client-side machine state, never a credential, never a machine setting.
function machinesPageReadPoolOrigins() {
  var raw = null;
  try {
    raw = window.localStorage.getItem('ctm.pool.origins');
  } catch (error) {
    return []; // HANDLE: private mode / blocked storage — no dial cache means "never reached", which is the safe default
  }
  if (!raw) return [];
  var parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return []; // HANDLE: a corrupted cache is dropped — the page still renders, the row just shows
  }
  return Array.isArray(parsed) ? parsed : [];
}

// '' when the member has no public https origin, or when this device has already reached it.
// The row AND its `/m/` hint are the view model's ONE helper now, so the phone renders
// the same bytes. This page only supplies its own dial cache and the desktop action map.
function machinesPageSignInRowHtml(machine) {
  return typeof machinesSignInRowHtml === 'function'
    ? machinesSignInRowHtml(machine, _machinesPageState.origins, { classes: MACHINES_CARD_CLASSES, acts: MACHINES_CARD_ACTS.desktop })
    : '';
}

// Tapping the row navigates the whole tab: the member's own origin runs its own passkey flow.
function machinesPageSignInToo(origin) {
  var target = String(origin || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^/?#]+$/i.test(target)) {
    machinesPageToast(machinesPagePlain('sign_in_origin_unavailable'), 'sign_in_origin_unavailable');
    return false;
  }
  window.location.assign(target + '/m/');
  return true;
}

// ── sign-in: a coding agent ON a pooled machine, signed in from HERE ───────────────────────
// The three provider routes are forwarded to the box through the existing `?machine=<id>` proxy, so
// the user never opens the box's own URL (a phone never could). The AI Providers card helper is
// reused verbatim with `machineId`, which is also why "Show sign-in tab" is never offered here: the
// sign-in tab lives on the box, and there is no local session for this page to activate.
var MACHINES_PAGE_AGENTS = ['claude', 'codex'];
var MACHINES_PAGE_AGENT_PRESETS = {
  claude: { id: 'claude-code', cli: 'claude', name: 'Claude Code' },
  codex: { id: 'codex', cli: 'codex', name: 'Codex' },
};

// Only a `signed_out` verdict earns a sign-in affordance — `signed_in` and `unknown` do not
// (Unknown != Dead: a box that never answered is never told it is signed out).
function machinesPageSignedOutAgents(machine) {
  var agents = machine && machine.agents;
  if (!agents || typeof agents !== 'object') return [];
  return MACHINES_PAGE_AGENTS.filter(function (agent) { return String(agents[agent] || '') === 'signed_out'; });
}

function machinesPageAgentPreset(agent) {
  return MACHINES_PAGE_AGENT_PRESETS[String(agent || '')] || null;
}

// The card's own action block for one machine+agent, machine-scoped. '' while no flow is open — the
// row's own Sign in button is the affordance then (never a second one).
function machinesPageSignInBlockHtml(instanceId, agent, payload) {
  if (typeof _modelsProviderLoginActionsHtml !== 'function') return '';
  var preset = machinesPageAgentPreset(agent);
  if (!preset || !instanceId) return '';
  var providerId = String(agent) === 'codex' ? 'codex' : 'claude';
  var entry = ((payload && payload.providers) || {})[providerId] || null;
  return _modelsProviderLoginActionsHtml(preset, entry ? entry.flow : null, { machineId: String(instanceId) });
}

// The LAST machine-scoped login-state payload per '<instanceId>-<agent>'. The page's
// 60 s poll calls renderMachinesPage() twice, which rebuilds every card from scratch — and the page
// keeps no per-machine login state of its own, so without this cache an open sign-in (the link, the
// device code, the code box, its draft, and the row button's "Opening…" state) was wiped every
// minute, mid-sign-in. `machinesPageRenderSignInBlock` fills this on every 2 s tick; the closed-flow
// branch deletes the key, so the next full render paints the plain row again.
var _machinesPageSignInPayloads = {};

// One Sign in button plus the block it fills, per signed-out agent, directly under the Agents fact.
// The block carries `data-machine-agent` as well as its own `<id>-<agent>` key: the delegated
// handlers read the AGENT off the block and the INSTANCE ID off the card's `data-machine-id`
// (an instance id is uuid-like and itself contains hyphens, so the key is never split).
//
// When a tick has already delivered this machine+agent's payload, the block is painted from it
// here instead of staying empty, and an OPEN flow renders the row button as the disabled "Opening…"
// the POST set (`_modelsProviderLoginStart`'s exact label) — otherwise the 60 s re-render hands back
// an enabled "Sign in" and a second click races the flow that is already running.
function machinesPageSignInHtml(machine) {
  var id = String((machine && machine.instanceId) || '');
  if (!id) return '';
  return machinesPageSignedOutAgents(machine).map(function (agent) {
    var key = id + '-' + agent;
    var cached = _machinesPageSignInPayloads[key] || null;
    var entry = cached ? (((cached.providers || {})[machinesPageSignInProviderId(agent)]) || null) : null;
    var opening = !!(entry && entry.flow && machinesPageSignInFlowIsOpen(entry.flow));
    return '<div class="mpc-fact mpc-signin" data-machine-signin-for="' + mEsc(key) + '">'
      + '<button type="button" class="mpc-btn mpc-signin-btn" data-machine-sign-in="' + mEsc(id) + '"'
      + ' data-machine-agent="' + mEsc(agent) + '"'
      + (opening ? ' disabled' : '')
      + ' onclick="machinesPageSignIn(' + mEsc(JSON.stringify(id)) + ',' + mEsc(JSON.stringify(agent)) + ',this)">'
      + (opening ? 'Opening…' : 'Sign in') + '</button>'
      + '<div class="mpc-signin-block" data-machine-sign-in-block="' + mEsc(key) + '"'
      + ' data-machine-agent="' + mEsc(agent) + '">'
      + (cached ? machinesPageSignInBlockHtml(id, agent, cached) : '')
      + '</div>'
      + '</div>';
  }).join('');
}

// The provider id a card agent maps to. One spelling, used by the click, the submit and the
// fallback transport (a second inline copy is how the two drift).
function machinesPageSignInProviderId(agent) {
  return String(agent) === 'codex' ? 'codex' : 'claude';
}

// The statuses that mean "the box is still running this sign-in". The card helper is the authority
// when this bundle has it; the fallback is the same three the phone module and the broker use, so a
// unit slice of this page can still tell an open flow from a finished one.
var MACHINES_PAGE_SIGN_IN_OPEN_STATUSES = ['starting', 'running', 'awaiting_user'];
function machinesPageSignInFlowIsOpen(flow) {
  if (typeof _modelsProviderLoginFlowIsOpen === 'function') return !!_modelsProviderLoginFlowIsOpen(flow);
  return !!flow && MACHINES_PAGE_SIGN_IN_OPEN_STATUSES.indexOf(String(flow.status || '')) >= 0;
}

// The sign-in fix on the Machines page: what a login-state payload contributes to the block. The card's
// own fingerprint is used when this bundle has it (it drops `account.checkedAt`, the probe's
// timestamp, which is not rendered anywhere); the JSON fallback keeps a unit slice honest.
function machinesPageSignInRenderKey(payload) {
  if (typeof _modelsProviderLoginRenderKey === 'function') return String(_modelsProviderLoginRenderKey(payload));
  try { return JSON.stringify(payload === undefined ? null : payload); } catch (e) { return String(payload); }
}

// The draft the repaint must not destroy: the typed code (with caret and focus) and the refusal copy.
// This is the defect fixed on the card — between two poll ticks only `account.checkedAt` moves,
// and replacing the input mid-typing drops the value, the caret and the focus.
function machinesPageCaptureSignInDraft(node) {
  var code = node && typeof node.querySelector === 'function' ? node.querySelector('[data-sign-in-code]') : null;
  var error = node && typeof node.querySelector === 'function' ? node.querySelector('[data-sign-in-error]') : null;
  var doc = (node && node.ownerDocument) || (typeof document !== 'undefined' ? document : null);
  return {
    value: code && code.value !== undefined && code.value !== null ? String(code.value) : null,
    selectionStart: code && typeof code.selectionStart === 'number' ? code.selectionStart : null,
    selectionEnd: code && typeof code.selectionEnd === 'number' ? code.selectionEnd : null,
    focused: !!(doc && doc.activeElement && doc.activeElement === code),
    error: error ? String(error.textContent == null ? '' : error.textContent) : null,
  };
}

function machinesPageRestoreSignInDraft(node, draft) {
  if (!node || !draft || typeof node.querySelector !== 'function') return false;
  var code = node.querySelector('[data-sign-in-code]');
  if (code) {
    if (draft.value !== null && code.value !== undefined) code.value = draft.value;
    if (draft.focused) {
      if (typeof code.focus === 'function') code.focus();
      if (typeof code.setSelectionRange === 'function' && draft.selectionStart !== null && draft.selectionEnd !== null) {
        code.setSelectionRange(draft.selectionStart, draft.selectionEnd);
      }
    }
  }
  if (draft.error !== null) {
    var error = node.querySelector('[data-sign-in-error]');
    if (error) error.textContent = draft.error;
  }
  return true;
}

// Repaint ONE machine's sign-in block from a machine-scoped login-state payload. Never a full page
// render: the page's 60 s poll owns the rest of the card.
//
// Two gates: (1) an unchanged fingerprint does not touch the DOM at all, so a tick
// that only re-stamped `account.checkedAt` leaves the block — and the code being typed into it —
// alone; (2) when the flow has FINISHED, the card's Agents fact and Sign in row are re-read once
// (remembered on the node) instead of waiting for the 60 s tick.
function machinesPageRenderSignInBlock(instanceId, agent, payload) {
  var panel = document.getElementById('machines-panel');
  if (!panel || typeof panel.querySelector !== 'function') return false;
  var node = panel.querySelector('[data-machine-sign-in-block="' + String(instanceId) + '-' + String(agent) + '"]');
  if (!node) return false;
  // Remember the payload BEFORE the gate, so the next full page render can paint this block from
  // it (the page keeps no per-machine login state of its own). Every tick stores the same object.
  var cacheKey = String(instanceId) + '-' + String(agent);
  _machinesPageSignInPayloads[cacheKey] = payload;
  var key = machinesPageSignInRenderKey(payload);
  var dataset = node.dataset || null;
  if (dataset && dataset.renderKey === key) return false;
  var draft = machinesPageCaptureSignInDraft(node);
  node.innerHTML = machinesPageSignInBlockHtml(instanceId, agent, payload);
  machinesPageRestoreSignInDraft(node, draft);
  if (dataset) dataset.renderKey = key;

  var entry = ((payload && payload.providers) || {})[machinesPageSignInProviderId(agent)] || null;
  var flow = entry && entry.flow;
  var closedId = flow && !machinesPageSignInFlowIsOpen(flow)
    ? String(flow.id || flow.sessionId || flow.status || 'closed')
    : '';
  if (closedId) {
    // The flow is over — drop the cache so the next full render paints the plain, enabled row.
    delete _machinesPageSignInPayloads[cacheKey];
    if (!dataset || dataset.closedFlowId !== closedId) {
      if (dataset) dataset.closedFlowId = closedId;
      // The row itself (plain, enabled "Sign in"; empty block) is repainted NOW from the page's own
      // state — machinesPageRefreshSurfaces only re-reads the picker, and the 60 s tick is too late
      // for a button that still says "Opening…" over a finished flow. The verdict (signed_in) still
      // arrives with the hub's next agent-auth refresh; until then the row is truthfully signed_out.
      renderMachinesPage();
      machinesPageRefreshSurfaces();
    }
  }
  return true;
}

// renderMachinesPage() rebuilds the panel from scratch, which would drop every open block's
// draft, its renderKey (one wasted rewrite on the next tick) and its closedFlowId memo. This pairs a
// capture-before-paint / adopt-after-paint around the ONE innerHTML write, so the page render stays
// one statement and no timer is involved.
function machinesPageCollectSignInBlocks(panel) {
  var out = [];
  var walk = function (node) {
    var kids = node && node.children;
    if (!kids) return;
    for (var i = 0; i < kids.length; i += 1) {
      var child = kids[i];
      var key = child && typeof child.getAttribute === 'function'
        ? String(child.getAttribute('data-machine-sign-in-block') || '')
        : '';
      if (key) {
        out.push({
          key: key,
          draft: machinesPageCaptureSignInDraft(child),
          closedFlowId: (child.dataset && child.dataset.closedFlowId) || '',
        });
      }
      walk(child);
    }
  };
  walk(panel);
  return out;
}

function machinesPageAdoptSignInBlocks(panel, carried) {
  if (!carried || !carried.length) return 0;
  var byKey = {};
  carried.forEach(function (entry) { byKey[entry.key] = entry; });
  var adopted = 0;
  var walk = function (node) {
    var kids = node && node.children;
    if (!kids) return;
    for (var i = 0; i < kids.length; i += 1) {
      var child = kids[i];
      var key = child && typeof child.getAttribute === 'function'
        ? String(child.getAttribute('data-machine-sign-in-block') || '')
        : '';
      var carriedEntry = key ? byKey[key] : null;
      if (carriedEntry) {
        machinesPageRestoreSignInDraft(child, carriedEntry.draft);
        if (child.dataset) {
          if (carriedEntry.closedFlowId) child.dataset.closedFlowId = carriedEntry.closedFlowId;
          // The content was just rendered from the cached payload, so the next identical tick must be
          // a no-op rather than a second identical write.
          var cached = _machinesPageSignInPayloads[key];
          if (cached) child.dataset.renderKey = machinesPageSignInRenderKey(cached);
        }
        adopted += 1;
      }
      walk(child);
    }
  };
  walk(panel);
  return adopted;
}

function machinesPageCarrySignInBlocks(panel, paint) {
  var carried = machinesPageCollectSignInBlocks(panel);
  if (typeof paint === 'function') paint();
  return machinesPageAdoptSignInBlocks(panel, carried);
}

// ── delegations: the block's own Submit / Enter / Copy ───────────────────────────────────────────
// The card's handlers live inside renderModelsCodingAgentRoutes and are scoped to the Coding Agents
// section, so the Machines page needs its own. ONE delegated listener on #machines-panel (guarded by
// a dataset flag, the way the phone module's `scope.dataset.mpBound` is): the panel's innerHTML is
// replaced on every render, the panel element itself is not, so a single binding outlives them all.
function machinesPageAttr(node, name) {
  if (!node) return '';
  if (typeof node.getAttribute === 'function') {
    var value = node.getAttribute(name);
    if (value !== null && value !== undefined) return String(value);
  }
  if (node.dataset) {
    var camel = String(name).replace(/^data-/, '').replace(/-([a-z])/g, function (m, ch) { return ch.toUpperCase(); });
    if (node.dataset[camel] !== null && node.dataset[camel] !== undefined) return String(node.dataset[camel]);
  }
  return '';
}

// What the event's target is inside: the block it belongs to, the machine that owns it, the agent,
// and the three elements the card helper needs. null when the target is not part of a sign-in block.
function machinesPageSignInTarget(node) {
  if (!node || typeof node.closest !== 'function') return null;
  var submitBtn = node.closest('[data-sign-in-code-submit]');
  var copyBtn = node.closest('[data-sign-in-copy-code]');
  var codeInput = node.closest('[data-sign-in-code]');
  if (!submitBtn && !copyBtn && !codeInput) return null;
  var block = node.closest('[data-machine-sign-in-block]');
  if (!block) return null;
  var card = typeof block.closest === 'function' ? block.closest('[data-machine-id]') : null;
  var machineId = machinesPageAttr(card, 'data-machine-id');
  var agent = machinesPageAttr(block, 'data-machine-agent');
  if (!machineId || !agent) return null;
  var query = typeof block.querySelector === 'function' ? function (sel) { return block.querySelector(sel); } : function () { return null; };
  return {
    kind: copyBtn ? 'copy' : 'submit',
    block: block,
    machineId: machineId,
    agent: agent,
    inputEl: query('[data-sign-in-code]'),
    errorEl: query('[data-sign-in-error]'),
    submitBtn: submitBtn || query('[data-sign-in-code-submit]'),
    copyBtn: copyBtn,
    codeEl: query('[data-sign-in-user-code]'),
  };
}

// One POST, one meaning: the pasted code goes to the flow's own provider ON that machine.
function machinesPageSubmitSignInCode(hit) {
  if (!hit || typeof _modelsProviderLoginSubmitCode !== 'function' || !hit.inputEl) return false;
  _modelsProviderLoginSubmitCode(
    machinesPageSignInProviderId(hit.agent),
    hit.inputEl,
    hit.errorEl,
    hit.submitBtn,
    { machineId: hit.machineId },
  );
  return true;
}

function machinesPageSignInClick(ev) {
  var hit = machinesPageSignInTarget(ev && ev.target);
  if (!hit) return false;
  if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
  if (hit.kind === 'copy') {
    if (hit.codeEl && typeof _modelsProviderLoginCopyCode === 'function') {
      _modelsProviderLoginCopyCode(hit.codeEl.textContent, hit.copyBtn);
    }
    return true;
  }
  return machinesPageSubmitSignInCode(hit);
}

function machinesPageSignInKeydown(ev) {
  if (!ev || ev.key !== 'Enter') return false;
  var hit = machinesPageSignInTarget(ev.target);
  if (!hit || hit.kind !== 'submit' || !hit.inputEl) return false;
  if (typeof ev.preventDefault === 'function') ev.preventDefault();
  return machinesPageSubmitSignInCode(hit);
}

function machinesPageSignInBind(panel) {
  var node = panel || (typeof document !== 'undefined' ? document.getElementById('machines-panel') : null);
  if (!node || typeof node.addEventListener !== 'function') return false;
  if (node.dataset && node.dataset.mpcSignInBound === '1') return false;
  if (node.dataset) node.dataset.mpcSignInBound = '1';
  node.addEventListener('click', machinesPageSignInClick);
  node.addEventListener('keydown', machinesPageSignInKeydown);
  return true;
}

// The click on the row's own Sign in button. The AI Providers card's own helper does the POST and
// then its ONE 2 s poll, scoped to this machine (no second timer family); the page only repaints the
// block the payload answers for.
function machinesPageSignIn(instanceId, agent, btn) {
  var id = String(instanceId || '');
  var preset = machinesPageAgentPreset(agent);
  if (!id || !preset) return false;
  var repaint = function (payload) { machinesPageRenderSignInBlock(id, agent, payload); };
  if (typeof _modelsProviderLoginStart === 'function') {
    Promise.resolve(_modelsProviderLoginStart(preset, btn, { machineId: id, onPayload: repaint }))
      .catch(function () {
        // HANDLE: the card helper already surfaces its own refusal (toast); the row is left as it was.
        return null;
      });
    return true;
  }
  // No AI Providers module on this page (a unit slice, or an older bundle): the page's own transport
  // on the same route with the same scope, so the click still reaches the box.
  var providerId = machinesPageSignInProviderId(agent);
  machinesPageJson(machinesPageUrl('/api/providers/' + providerId + '/login', 'machine=' + encodeURIComponent(id)), { method: 'POST', body: {} })
    .then(function (result) {
      if (result.ok) machinesPageToast('Sign-in started on the machine');
      else machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't start sign-in — try again"));
      return result;
    })
    .catch(function () {
      // HANDLE: a transport failure is reported, never swallowed; the row stays as it was.
      machinesPageToast(machinesPagePlain('sign_in_unavailable'), 'sign_in_unavailable');
      return null;
    });
  return true;
}

// ── cards ──────────────────────────────────────────────────────────────────────────────────────
// The card's markup and every judgement on it (the ONE status line, the role chip, the glance, which
// sections exist, which are forced open, the overflow items) are the view model's
// (public/js/machines-view-model.js: machinesCardShellHtml). This file supplies the
// section bodies, the page's own presenters, and the viewer's open/closed state — kept in
// localStorage and carried across every poll re-render.

/** The viewer's own open/closed map, `<machineId>:<section>` → bool. Never throws. */
function machinesPageSectionsRead() {
  try {
    var raw = typeof localStorage === 'undefined' || !localStorage ? null : localStorage.getItem(MACHINES_PAGE_SECTIONS_KEY);
    var parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (error) { /* expected: no storage at all (a bare harness, or a locked-down viewer) — sections start closed */ }
  return {};
}

function machinesPageSectionsWrite(store) {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) localStorage.setItem(MACHINES_PAGE_SECTIONS_KEY, JSON.stringify(store));
  } catch (error) { /* expected: storage unavailable or over quota — the render has already happened */ }
}

/** Fold the panel's `<details open>` state into storage before the re-render replaces the markup. */
function machinesPageSectionsCapture(panel) {
  var store = machinesPageSectionsRead();
  var nodes = panel && typeof panel.querySelectorAll === 'function' ? panel.querySelectorAll('details[data-section]') : [];
  var changed = false;
  for (var i = 0; i < nodes.length; i += 1) {
    var node = nodes[i];
    var card = node && typeof node.closest === 'function' ? node.closest('[data-machine-id]') : null;
    var machineId = card && typeof card.getAttribute === 'function' ? String(card.getAttribute('data-machine-id') || '') : '';
    var section = node && typeof node.getAttribute === 'function' ? String(node.getAttribute('data-section') || '') : '';
    if (!machineId || !section) continue;
    var open = node.open === true || (typeof node.hasAttribute === 'function' && node.hasAttribute('open'));
    if (store[machineId + ':' + section] !== open) { store[machineId + ':' + section] = open; changed = true; } /* machine-id-ok: a per-section fold store key, never owner-facing text */
  }
  if (changed) machinesPageSectionsWrite(store);
  return store;
}

var _machinesPageSectionsStore = {};

function machinesPageRowUrl(instanceId) {
  var id = String(instanceId || '');
  var rows = _machinesPageState.machines || [];
  for (var i = 0; i < rows.length; i += 1) if (String((rows[i] && rows[i].instanceId) || '') === id) return String((rows[i] && rows[i].url) || '');
  return '';
}

/** The ONE MachinesView the cards render from. The pending count is the view model's own. */
function machinesPageViewModel() {
  if (typeof machinesViewModel !== 'function') return null;
  return machinesViewModel(machinesFleetFacts(_machinesPageState, machinesPageNow()));
}

// `machine` is a /api/machines row, `history` its own host samples, `card` its MachinesView card.
function machineCardHtml(machine, history, card) {
  var m = machine || {};
  var id = String(m.instanceId || '');
  return machinesCardShellHtml({
    card: card, machineId: id, health: String(m.health || 'unknown').toLowerCase(),
    name: String(m.baseDisplayName || m.displayName || m.hostname || '').trim() || machinesVmRowName(m, 'Unnamed machine'), ariaLabel: 'Machine name', label: String(m.displayName || ''), baseLabel: String(m.baseDisplayName || ''), // The rename box keeps the PLAIN name, else the ONE label ladder (CTMMachineLabel.nameOf, the UNNAMED word last) — never an id or a dial url; the card head derives only the server's own duplicate word from label/baseLabel (machinesCardNameQualifier)
    favorite: !!m.favorite, cpuSeries: machinesCpuSeries(history), memSeries: machinesMemSeries(history),
    history: history, store: _machinesPageSectionsStore, upgradeUrl: machinesPageRowUrl(id),
  }, {
    details: machinesCardDetailsHtml(m, history, (m.stats && m.stats.sample) || null, machinesCardEls(false), machinesPageNow()),
    agents: machinesCardAgentsHtml(m),
    access: machinesCardAccessHtml(m, false, machinesPageNow(), undefined, undefined, machinesFleetFacts(_machinesPageState, machinesPageNow()), { permissionGroupTitle: 'Mac permissions', accessMethodsHtml: machinesPageAccessMethodsHtml(id, false) }), // desktop-only title; the shared Access-methods group leads the section
  });
}

// "This Mac" is not a registry row: its settings are /api/machine-self and its numbers its own host
// sample. It renders first, and its actions are the same settings writes.
function machinesSelfCardHtml(card) {
  var settings = _machinesPageState.selfSettings || {};
  var latest = (_machinesPageState.self && _machinesPageState.self.latest) || null;
  var history = _machinesPageState.self || null;
  var id = String(_machinesPageState.selfInstanceId || '');
  // The quiet list (alarms with no owner step) as "Recent health notes" on THIS machine's own card
  // — ALWAYS VISIBLE, above the collapsed sections; guarded so a realm without the details module omits it.
  var quietNotes = typeof window !== 'undefined' && window.CTMGlobalBannerDetails && typeof window.CTMGlobalBannerDetails.quietNotesHtml === 'function'
    ? window.CTMGlobalBannerDetails.quietNotesHtml(window._ctmQuietItems, machinesPageNow()) : '';
  return machinesCardShellHtml({
    card: card, self: true, machineId: id, health: 'reachable',
    name: String(settings.displayName || 'This computer'), ariaLabel: 'This computer name',
    badge: '<span class="mpc-chip mpc-self-chip" data-el="A4" title="This machine runs its own sessions">This computer</span>',
    favorite: !!settings.favorite, cpuSeries: machinesCpuSeries(history), memSeries: machinesMemSeries(history),
    history: history, store: _machinesPageSectionsStore, notes: ((typeof globalThis !== 'undefined' && globalThis && typeof globalThis.machinesReachIsolatedChipHtml === 'function') ? globalThis.machinesReachIsolatedChipHtml() : '') + quietNotes, // The "isolated" chip rides the notes slot; the optional-module read is the same globalThis seam machine-successor-view.js uses
  }, {
    details: machinesCardDetailsHtml({ instanceId: id, health: 'reachable' }, history, latest, machinesCardEls(true), machinesPageNow()),
    access: machinesCardAccessHtml({ instanceId: id, accessStatus: _machinesPageState.accessStatus }, true, machinesPageNow(), undefined, undefined, machinesFleetFacts(_machinesPageState, machinesPageNow()), { permissionGroupTitle: 'Mac permissions', accessMethodsHtml: machinesPageAccessMethodsHtml(id, true) }),
  });
}

// The header keeps "Join a pool", "+ Add machine" and ↻ — Trust all and Leave pool moved into Fleet settings.
function machinesPageHeaderHtml() {
  return '<div class="machines-page-header"><div><h2>Machines</h2>' + machinesPageFleetBar() + '</div><div class="machines-page-actions">'
    + (typeof machinesSearchButtonHtml === 'function' ? machinesSearchButtonHtml() : '')
    + '<button type="button" class="mpc-btn" onclick="openJoinPoolDialog()">Join a pool</button>'
    + '<button type="button" class="mpc-btn mpc-primary" onclick="openAddMachineDialog()">+ Add machine</button>'
    + '<button type="button" class="mpc-btn" onclick="loadMachinesPanel()" title="Refresh">↻</button>'
    + '</div></div>';
}

// ── The fleet bar — markup, action semantics and the ONE delegated listener are all the view model's; this page supplies only its own facts and capabilities.
function machinesPageFleetBar() { return typeof machinesFleetBarHtml === 'function' ? machinesFleetBarHtml(machinesFleetStatus(machinesFleetFacts(_machinesPageState, machinesPageNow())), MACHINES_FLEET_CLASSES) : ''; }
function machinesPageFleetRequest(path, init) { return machinesPageJson(machinesPageUrl(path), init).then(function (r) { if (!r.ok) throw { code: machinesPageServerError(r.data, r.status) }; return r.data; }); }
function machinesPageFleetMount(panel) { var ok = typeof machinesFleetMount === 'function' ? machinesFleetMount(panel, { classes: MACHINES_FLEET_CLASSES, doc: document, timers: _machinesPageTimers, facts: function () { return machinesFleetFacts(_machinesPageState, machinesPageNow()); }, request: machinesPageFleetRequest, reload: loadMachinesPanel, toast: machinesPageToast, openAdd: openAddMachineDialog, openPairCode: function () { return typeof fleetSettingsPairAgain === 'function' ? fleetSettingsPairAgain() : false; }, openConfig: function (node) { return typeof fleetSettingsOpenSettings === 'function' ? fleetSettingsOpenSettings(node) : false; } }) : false; if (typeof fleetSettingsMount === 'function') fleetSettingsMount(panel); return ok; }
var _machinesPageAccessMethodsMount = null; // ── The Access-methods group's ONE mount (public/js/access-methods-mount.js); the self card keys '' (no `?machine=`), a bare harness renders no group and wires nothing.
function machinesPageAccessMethodsMount() { if (_machinesPageAccessMethodsMount || typeof AccessMethodsMount === 'undefined' || typeof AccessMethodsView === 'undefined' || typeof AccessMethodsController === 'undefined') return _machinesPageAccessMethodsMount; return (_machinesPageAccessMethodsMount = AccessMethodsMount.create({ view: AccessMethodsView, controller: AccessMethodsController, fetchJson: function (url, init) { var o = init || {}; return machinesPageJson(machinesPageUrl(url), { method: o.method || 'GET', body: o.body }); }, rerender: renderMachinesPage, now: machinesPageNow })); }
function machinesPageAccessMethodsHtml(id, isSelf) { var m = machinesPageAccessMethodsMount(); return m ? m.htmlFor(id, isSelf) : ''; }
function machinesPageAccessMethodsBind(panel) { var m = machinesPageAccessMethodsMount(); if (m) m.bind(panel); var d = typeof document !== 'undefined' ? document : null; if (m && d && d.head && typeof d.createElement === 'function' && !d.getElementById('access-methods-style')) { var s = d.createElement('style'); s.id = 'access-methods-style'; s.textContent = m.css; d.head.appendChild(s); } }

function machinesPageBodyHtml() {
  if (_machinesPageState.error) {
    return '<div class="machines-page-error" role="status">' + mEsc(_machinesPageState.error) + '</div>';
  }
  if (!_machinesPageState.loaded && _machinesPageState.loading) {
    return '<div class="machines-page-loading">Loading machines…</div>';
  }
  // A single view model drives the whole page — the self card is cards[0], member rows follow in row order.
  var viewCards = (machinesPageViewModel() || {}).cards || [];
  var cards = machinesSelfCardHtml(viewCards[0]);
  // The old network-suspect jargon is the plain sentence now.
  var suspect = _machinesPageState.hubNetworkSuspect ? '<div class="machines-page-note">This computer&rsquo;s network may be down — machine states may be out of date</div>' : '';
  var rows = _machinesPageState.machines.map(function (machine, index) {
    return machineCardHtml(machine, _machinesPageState.histories[String(machine && machine.instanceId || '')], viewCards[index + 1]);
  }).join('');
  if (!rows && !suspect) {
    rows = '<div class="machines-page-note">No other machines registered yet — use “Add machine”.</div>';
  }
  // The reach sections and every fleet-wide control live in the ONE Fleet settings section — it is the LAST thing on the page, after the last card. The phone-entry strip sits above the cards, from the plan the page's own phone-access module already fetched. The "Shared configuration" section follows Fleet settings; the module self-mounts (its own load + delegated wiring), so this page adds exactly ONE guarded call.
  return (typeof machinesPhoneStripHtml === 'function' ? machinesPhoneStripHtml(machinePhonePlanFromPage(), machinesFleetFacts(_machinesPageState, machinesPageNow())) : '') + cards + suspect + rows + machinesPageFleetSettingsHtml() + (typeof machinesSharedConfigSectionHtml === 'function' ? machinesSharedConfigSectionHtml({ json: machinesPageJson, url: machinesPageUrl, esc: mEsc, toast: machinesPageToast }) : '');
}

function machinesPageFleetSettingsHtml() { return typeof fleetSettingsSectionHtml === 'function' ? fleetSettingsSectionHtml() : ''; }

function renderMachinesPage() {
  var panel = document.getElementById('machines-panel');
  if (!panel) return false;
  // The sign-in block's own Submit / Enter / Copy live on ONE delegated listener on
  // the panel, bound here — the first render happens before any card's block can be typed into.
  machinesPageSignInBind(panel); machinesPageFleetMount(panel); machinesPageAccessMethodsBind(panel);   // The fleet bar's own delegated dispatcher, bound once; the methods group's ONE delegated pair + its stylesheet, once per page
  // The viewer's open sections are read off the CURRENT DOM before it is replaced, so a poll
  // re-render never closes one, and the stored map seeds the next render.
  _machinesPageSectionsStore = machinesPageSectionsCapture(panel);

  // The panel's markup is replaced wholesale here; the open sign-in blocks are carried across
  // the write (draft, renderKey, closedFlowId) so a page render never loses a sign-in in progress.
  if (typeof machinesSearchCapture === 'function') machinesSearchCapture(panel); var _nameEditCarry = typeof machinesNameEditCapture === 'function' ? machinesNameEditCapture(panel) : null; // Carry a focused, edited name box across the write, exactly like the search box
  machinesPageCarrySignInBlocks(panel, function () {
    if (typeof machinesNameEditPaintBegin === 'function') machinesNameEditPaintBegin(); panel.innerHTML = machinesPageHeaderHtml()
      + '<div class="machines-page-body" role="status" aria-live="polite">' + machinesPageBodyHtml() + '</div>'
      + '<div class="machines-page-toast" role="status" aria-live="polite"></div>'; if (typeof machinesNameEditPaintEnd === 'function') machinesNameEditPaintEnd();
  });
  if (typeof machinesSearchApply === 'function') machinesSearchApply(panel); if (typeof machinesNameEditApply === 'function') machinesNameEditApply(panel, _nameEditCarry);
  if (typeof machineHubControlsPaint === 'function') machineHubControlsPaint('desktop', panel, { request: function (p, o) { return machinesPageJson(machinesPageUrl(p), o); }, refresh: loadMachinesPanel, poolId: (_machinesPageState.pool && _machinesPageState.pool.poolId) || '' });
  return true;
}

// ── loading ─────────────────────────────────────────────────────────────────────────────────────
function machinesPageHistoryQuery(machineId, now) {
  var since = Math.max(0, Number(now) - MACHINES_PAGE_HISTORY_MS);
  var query = 'since=' + Math.trunc(since);
  if (machineId) query += '&machine=' + encodeURIComponent(machineId);
  return query;
}

function loadMachinesPanel() {
  var panel = document.getElementById('machines-panel');
  if (!panel) return Promise.resolve(false);
  machinesPageStartPolling(); if (typeof machinesReachLoad === 'function') machinesReachLoad();
  if (!_machinesPageState.loaded) {
    _machinesPageState.loading = true;
    renderMachinesPage();
  }
  var now = machinesPageNow();
  return Promise.all([
    machinesPageJson(machinesPageUrl('/api/machines')),
    machinesPageJson(machinesPageUrl('/api/machine-self')),
    machinesPageJson(machinesPageUrl('/api/host/stats', machinesPageHistoryQuery('', now))),
    // The trust policy and the live grants/pending rows that fill every card's Access block.
    machinesPageJson(machinesPageUrl('/api/hub-bridge/trust')),
    machinesPageJson(machinesPageUrl('/api/hub-bridge/grants')),
    // THIS machine's own internet-access status. ONE read per poll for the whole
    // page — the remote cards take their summary from the /api/machines rows above.
    machinesPageJson(machinesPageUrl('/api/access/status')),
    machinesPageJson(machinesPageUrl('/api/pool/status')).then(function (r) { var p = r && r.ok ? r.data : null; machinePoolSetStatus('d', p); _machinesPageState.pool = p; }, function () { machinePoolSetStatus('d', null); _machinesPageState.pool = null; /* HANDLE: no pool status is "no pool", never a failed page. */ }), machinesPageJson(machinesPageUrl('/api/pool/replicas')).then(function (r) { _machinesPageState.replicas = (r && r.ok && r.data && Array.isArray(r.data.replicas)) ? r.data.replicas : null; }, function () { _machinesPageState.replicas = null; /* HANDLE: the box-DB copy ledger, read on this SAME poll, never a second timer; a failure or an older server with no route leaves null ⇒ every card renders as before. */ }),
    // The sentence's one extra fact — the owner-presence body — read on this
    // SAME poll, never a second timer and never blocking the page: a failed or absent read (an older
    // server with no route) leaves null, and machinesVmAwayStatus keeps today's reachability rule.
    machinesPageJson(machinesPageUrl('/api/owner-presence')).then(function (r) { _machinesPageState.ownerPresence = r && r.ok ? r.data : null; }, function () { _machinesPageState.ownerPresence = null; /* HANDLE: no presence read is "unknown", never a failed page — the unknown-presence sentence falls back to today's rule. */ }),
  ]).then(function (results) {
    var list = results[0];
    var self = results[1];
    var stats = results[2];
    _machinesPageState.loading = false;
    // A hub without the access routes (an older server) 404s: the access surface is simply empty, and
    // the Machines page renders exactly as it did before this work.
    machinesPageApplyAccess(results[3], results[4]);
    _machinesPageState.accessStatus = results[5] && results[5].ok ? results[5].data : null;
    if (!list.ok) {
      _machinesPageState.error = machinesPageServerPlain(list.data, list.status, "Couldn't load the machine list — retrying");
      renderMachinesPage();
      return false;
    }
    _machinesPageState.error = '';
    _machinesPageState.machines = (typeof machineHubControlsAccept === 'function') ? machineHubControlsAccept('desktop', list.data, { request: function (p, o) { return machinesPageJson(machinesPageUrl(p), o); }, refresh: loadMachinesPanel }) : ((list.data && Array.isArray(list.data.machines)) ? list.data.machines : []);
    _machinesPageState.hubNetworkSuspect = !!(list.data && list.data.hubNetworkSuspect); _machinesPageState.selfHub = (list.data && list.data.selfHub) || null; _machinesPageState.uplinkSelf = (list.data && list.data.uplinkSelf) || null; // this computer's own uplink, straight off /api/machines
    _machinesPageState.selfSettings = (self.ok && self.data && self.data.self) || null; _machinesPageState.selfLinkStatus = (self.ok && self.data) || null; // The link block the isolated chip reads
    _machinesPageState.self = machineHistoryResult(_machinesPageState.self, stats.ok ? stats.data : null, machinesPageNow());
    _machinesPageState.selfInstanceId = String((stats.ok && stats.data && stats.data.instanceId)
      || (self.ok && self.data && self.data.instanceId) || '');
    // Re-read the dial cache on every load, so a member this device has since reached stops
    // offering the row (and a newly discovered member starts offering it).
    _machinesPageState.origins = machinesPageReadPoolOrigins();
    _machinesPageState.loaded = true;
    renderMachinesPage();
    return Promise.all([machinesPageLoadHistories(now), machinesPageLoadAccessAudits()]).then(function () {
      renderMachinesPage();
      return true;
    });
  }).catch(function (error) {
    // REPORT: a transport failure is shown on the page, never swallowed into an empty list.
    _machinesPageState.loading = false;
    _machinesPageState.error = machinesPagePlain('machines_unavailable', "Couldn't load the machine list — retrying");
    renderMachinesPage();
    return false;
  });
}

// Read the hub’s retained history for every named member, including restarting and offline boxes.
// The hub serves its telemetry copy without dialing those boxes.
function machinesPageLoadHistories(now) {
  var tracked = _machinesPageState.machines.filter(function (machine) {
    return machine && machine.instanceId;
  });
  return Promise.all(tracked.map(function (machine) {
    var id = String(machine.instanceId);
    return machinesPageJson(machinesPageUrl('/api/host/stats', machinesPageHistoryQuery(id, now)))
      .then(function (result) {
        _machinesPageState.histories[id] = machineHistoryResult(_machinesPageState.histories[id], result.ok ? result.data : null, machinesPageNow());
        return null;
      })
      .catch(function () {
        // HANDLE: one box's history is decoration; its card still renders from the hub's cached sample.
        _machinesPageState.histories[id] = machineHistoryResult(_machinesPageState.histories[id], null, machinesPageNow());
        return null;
      });
  }));
}

// ── visibility + the one poll timer ─────────────────────────────────────────────────────
function machinesPageIsVisible() {
  var panel = document.getElementById('machines-panel');
  if (!panel) return false;
  if (panel.style && panel.style.display === 'none') return false;
  if (typeof document.hidden === 'boolean' && document.hidden) return false;
  return true;
}

function machinesPageStartPolling() {
  if (_machinesPagePollTimer != null) return false;
  if (!machinesPageIsVisible()) return false;
  _machinesPageBindVisibility();
  var tick = function () {
    _machinesPagePollTimer = null;
    if (!machinesPageIsVisible()) return;
    _machinesPagePollTimer = _machinesPageTimers.set(tick, MACHINES_PAGE_POLL_MS);
    // Refresh in place: no `loading` flag, so the cards never flash back to "Loading machines…".
    loadMachinesPanel();
  };
  _machinesPagePollTimer = _machinesPageTimers.set(tick, MACHINES_PAGE_POLL_MS);
  return true;
}

function machinesPageStopPolling() {
  if (_machinesPagePollTimer == null) return false;
  _machinesPageTimers.clear(_machinesPagePollTimer);
  _machinesPagePollTimer = null;
  return true;
}

function machinesPageOnVisibilityChange() {
  if (typeof document.hidden === 'boolean' && document.hidden) { machinesPageStopPolling(); return; }
  if (machinesPageIsVisible()) machinesPageStartPolling();
}

function _machinesPageBindVisibility() {
  if (_machinesPageVisibilityBound) return;
  _machinesPageVisibilityBound = true;
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', machinesPageOnVisibilityChange);
  }
}

// Called by index.html's panel-hide path (`_commitSurfaceVisibility`) and by anything else that
// takes the page off screen: the timer stops, the DOM stays so a return is instant.
function machinesPanelHidden() {
  return machinesPageStopPolling();
}

// navTo('machines') entry point (mirrors showWorktreesPanel). `opts.revealMachine` /
// `opts.revealMachineName` come from a `.machine-chip` click: after the cards exist, the
// named card is scrolled into view and flashed, exactly once per click.
function showMachinesPanel(opts) {
  if (typeof activateTab === 'function') activateTab('machines');
  var options = opts || {};
  var pending = loadMachinesPanel();
  if (!options.revealMachine && !options.revealMachineName) return pending;
  return pending.then(function (ok) {
    machinesPageRevealCard(String(options.revealMachine || ''), String(options.revealMachineName || ''));
    return ok;
  });
}

/** Scroll the named machine's card into view and flash it (the chip click-through target). */
function machinesPageRevealCard(machineId, machineName) {
  if (typeof document === 'undefined' || !document || typeof document.querySelector !== 'function') return false;
  var id = String(machineId || '');
  var name = String(machineName || '');
  var escaped = (typeof window !== 'undefined' && window.CSS && typeof CSS.escape === 'function')
    ? CSS.escape(id)
    : id.replace(/["\\]/g, '\\$&');
  var card = id ? document.querySelector('.machine-page-card[data-machine-id="' + escaped + '"]') : null;
  if (!card && name && typeof document.querySelectorAll === 'function') {
    var cards = document.querySelectorAll('.machine-page-card') || [];
    for (var i = 0; i < cards.length; i += 1) {
      var node = cards[i];
      var nameNode = typeof node.querySelector === 'function' ? node.querySelector('.mpc-name') : null;
      if (nameNode && String(nameNode.value || '') === name) { card = node; break; }
    }
  }
  if (!card) return false;
  if (typeof card.scrollIntoView === 'function') {
    try { card.scrollIntoView({ block: 'center' }); } catch { card.scrollIntoView(); }
  }
  if (card.classList && typeof card.classList.add === 'function') {
    card.classList.add('machine-card-highlight');
    if (typeof setTimeout === 'function') {
      setTimeout(function () { card.classList.remove('machine-card-highlight'); }, 2000);
    }
  }
  return true;
}

// ── Keep the picker grid and the sidebar chip in step without a reload ───────────────────
// There is no shared machines cache to patch: session-commands.js owns the picker's own copy
// (`_nsMachineState.machines`) and the sidebar chip is painted from each SESSION ROW's
// machine/machineName fields, which the hub serves. So the honest hook is the picker's own loader —
// it re-fetches /api/machines and rebuilds the grid (and therefore the cache) from the same read the
// page just made; the chip repaints from the hub's next session frame, which is the only thing that
// carries a machine's name next to a session.
function machinesPageRefreshSurfaces() {
  if (typeof loadNewSessionMachines === 'function') loadNewSessionMachines();
  return true;
}

// ── writes (machine-owned settings) ──────────────────────────────────────────────────────────
function machinesPageSelfPath(instanceId) {
  var id = String(instanceId || '');
  return machinesPageUrl('/api/machine-self', id ? 'machine=' + encodeURIComponent(id) : '');
}

function machinesPageApplySelfPatch(instanceId, patch, input) { // An `input` means a rename, so its refusal reads the seam's plain sentence first; every other write keeps the generic line
  var id = String(instanceId || '');
  var body = patch || {};
  return machinesPageJson(machinesPageSelfPath(id), { method: 'POST', body: body })
    .then(function (result) {
      if (!result.ok) {
        machinesPageToast((input && typeof machinesNameEditErrorText === 'function' ? machinesNameEditErrorText((result.data && (result.data.code || result.data.error)) || '', machinesNameEditSeed(input) || body.displayName) : '') || machinesPageServerPlain(result.data, result.status, "Couldn't save this machine's settings — try again"), machinesPageServerError(result.data, result.status));
        return false;
      }
      machinesPageToast('');
      return loadMachinesPanel().then(function () {
        machinesPageRefreshSurfaces();
        return true;
      });
    })
    .catch(function (error) {
      // REPORT: the server's refusal (or the transport fault) is what the user needs to see.
      machinesPageToast(machinesPagePlain((error && error.message) || 'machine_self_failed', "Couldn't save this machine's settings — try again"));
      return false;
    });
}

function machinesPageRename(instanceId, value, input) {
  var decision = (input && typeof machinesNameEditDecision === 'function') ? machinesNameEditDecision(input, 'change') : { commit: true, name: String(value == null ? '' : value).trim() }; if (!decision.commit) return Promise.resolve(false); var name = decision.name;
  if (name.length > 80) {
    machinesPageToast(machinesPagePlain('display_name_too_long'), 'display_name_too_long');
    if (input && input.value !== undefined) input.value = name.slice(0, 80);
    return Promise.resolve(false);
  }
  return Promise.resolve(machinesPageApplySelfPatch(instanceId, { displayName: name }, input)).then(function (ok) { if (!ok && input && typeof input.setAttribute === 'function') input.setAttribute('aria-invalid', 'true'); return ok; });
}

function machinesPageToggle(instanceId, field) {
  if (field !== 'favorite' && field !== 'hidden' && field !== 'outboundOnly') return Promise.resolve(false);
  var id = String(instanceId || '');
  var current = id
    ? _machinesPageState.machines.find(function (machine) { return String(machine && machine.instanceId) === id; })
    : _machinesPageState.selfSettings;
  var next = !(current && (current[field] === 1 || current[field] === true));
  var patch = {};
  patch[field] = next ? 1 : 0;
  return machinesPageApplySelfPatch(id, patch);
}

function machinesPageConfirmRemove(instanceId) {
  var id = String(instanceId || '');
  if (!id) return Promise.resolve(false);
  var machine = _machinesPageState.machines.find(function (row) { return String(row && row.instanceId) === id; });
  var name = typeof CTMMachineLabel !== 'undefined' && CTMMachineLabel ? CTMMachineLabel.nameOf(machine || {}, CTMMachineLabel.ANOTHER) : String((machine && machine.displayName) || 'another machine'); // The owner-facing name, never the id or the dial url
  if (typeof confirm === 'function' && !confirm('Remove ' + name + ' from this machine?')) return Promise.resolve(false);
  return machinesPageJson(machinesPageUrl('/api/machines/' + encodeURIComponent(id) + '/remove'), { method: 'POST' })
    .then(function (result) {
      if (!result.ok) {
        machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't remove that machine — try again"));
        return false;
      }
      // One plain sentence per outcome. The old toast's "Re-keyed"/"grace"/"rows dropped"
      // vocabulary is gone; a machine the hub could not tell re-pairs on its own card.
      machinesPageToast('Removed ' + name + '. The other machines got a new pool key.');
      return loadMachinesPanel();
    })
    .catch(function (error) {
      // REPORT: a failed removal must not look like a successful one.
      machinesPageToast(machinesPagePlain((error && error.message) || 'machine_remove_failed', "Couldn't remove that machine — try again"));
      return false;
    });
}

function machinesPageLeavePool() {
  if (typeof confirm === 'function' && !confirm('Leave the machine pool? This computer drops the shared secret and its machine list.')) {
    return Promise.resolve(false);
  }
  return machinesPageJson(machinesPageUrl('/api/pool/leave'), { method: 'POST' })
    .then(function (result) {
      if (!result.ok) {
        machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't leave the pool — try again"));
        return false;
      }
      machinesPageToast('Left the pool.');   // The row count is internal bookkeeping, not a fact for the reader
      machinesPageRefreshSurfaces();
      return loadMachinesPanel();
    })
    .catch(function (error) {
      // REPORT: an unreachable hub must not read as "you left the pool".
      machinesPageToast(machinesPagePlain((error && error.message) || 'pool_leave_failed', "Couldn't leave the pool — try again"));
      return false;
    });
}

// "New session here" opens the EXISTING new-session modal (no second create path) with this machine
// selected. showNewSessionModal() re-reads /api/machines and clears the selection when that read
// lands, so the choice is re-applied once the card exists — bounded, through the same injected timer
// the poll uses.
function machinesPageNewSessionHere(instanceId) {
  if (typeof showNewSessionModal !== 'function') return false;
  var id = String(instanceId || '');
  showNewSessionModal();
  if (!id || typeof _selectMachineCard !== 'function') return true;
  var tries = 0;
  var select = function () {
    var grid = document.getElementById('ns-machine-grid');
    var card = grid && typeof grid.querySelector === 'function'
      ? grid.querySelector('.ns-machine-card[data-value="' + id + '"]')
      : null;
    if (card) { _selectMachineCard(id); return; }
    tries += 1;
    if (tries < 40) _machinesPageTimers.set(select, 100);
  };
  select();
  return true;
}

// ── Pairing ─────────────────────────────────────────────────────────────────────────
// The container decoder and the Add-dialog preview are the ONE shared copy in
// public/js/machine-pool-shared.js (machinesNormalizeCode / machinesFormatCode /
// machinesBase64UrlDecode / decodePairingStringClient / machinesAddPreview), because the phone's Add
// sheet redeems exactly the same strings. The desktop name is kept as the thin delegate the
// tests read, so there is no second implementation to drift.
function machinesPageAddDialogPreview(pairingText, codeText, urlText) {
  return machinesAddPreview(pairingText, codeText, urlText);
}

// The DEFAULT path is the guided one — the operator is standing on the WRONG
// machine, so the dialog tells them what to do over there and collects exactly ONE thing. The manual
// code + address the previous design led with is still here, under Advanced, because a machine an
// operator already reaches (a configured public address, a tunnel, a pasted legacy row) needs it.
// There is no "Register by URL" creation form any more: that legacy write path produced rows
// this hub could not dial with a pool credential, and the env-token rows that already exist keep
// working through the Upgrade action on their own card.
// The guided form (steps, ONE connection string, Advanced trio, Details, actions) is
// public/js/machine-pool-shared.js's `machinesAddDialogHtml` — the SAME renderer the phone sheet uses,
// with the same ids modulo the `machine-` / `mp-` prefix. One copy, so the two surfaces cannot drift.
// `typeof`-guarded like this file's other optional shared scripts: a realm that loaded only one of the
// two client scripts renders the page without the dialog rather than throwing at load.
var MACHINES_PAGE_ADD_DIALOG_HTML = typeof machinesAddDialogHtml === 'function'
  ? machinesAddDialogHtml({ idPrefix: 'machine', variant: 'desktop', wrapper: 'div class="machine-modal"', classes: MACHINE_ADD_FORM_CLASSES, esc: mEsc })
  : '';

function closeMachinesPageDialog() {
  // The Add dialog's own 3 s nearby hint stops with the dialog (the Join flow clears its own poll).
  if (_machinesPageDialog && typeof _machinesPageDialog.addStop === 'function') _machinesPageDialog.addStop();
  if (_machinesPageDialog && _machinesPageDialog.overlay && _machinesPageDialog.overlay.parentNode) {
    _machinesPageDialog.overlay.parentNode.removeChild(_machinesPageDialog.overlay);
  }
  _machinesPageDialog = null;
  return true;
}

function _machinesPageMountDialog(html) {
  var overlay = document.createElement('div');
  overlay.className = 'machine-modal-overlay';
  overlay.innerHTML = html;
  var host = document.body || document.documentElement;
  if (host && typeof host.appendChild === 'function') host.appendChild(overlay);
  return overlay;
}

// The dialog's live state: reads the three fields, paints the preview, and enables Confirm ONLY for
// a form the server can redeem. Also exposed as a pure function (machinesPageAddDialogPreview) so
// its result is provable without a DOM.
function machinesPageAddDialogUpdate() {
  if (!_machinesPageDialog) return null;
  var dialog = _machinesPageDialog;
  machinesJoinSyncTyped(dialog);                       // Dash the join code as it is typed
  var preview = machinesJoinAddRedeem(dialog);
  if (dialog.preview) {
    var text = '';
    // The code is the map's key, never the visible sentence — the raw code rides data-code.
    if (preview.message === 'pairing_string_invalid') text = machinesPagePlain('pairing_string_invalid', "That doesn't look like a pairing code");
    else if (preview.message === 'pairing_code_invalid') text = machinesPagePlain('pairing_code_invalid', 'A code is 8 letters, like ABCD-EFGH');
    else if (preview.message === 'join_code_invalid') text = machinesJoinErrorText('join_code_invalid');
    else if (preview.message === 'address_required') text = machinesPagePlain('address_required', 'Enter the machine address, like http://host:port');
    else if (preview.ok && preview.name) text = 'Box: ' + preview.name + (preview.url ? ' — ' + preview.url : '');
    // A code with no address is redeemable — the hub looks for the machine itself.
    else if (preview.ok && preview.mode === 'join') text = preview.url ? 'Code ' + preview.joinCode + ' at ' + preview.url : 'Looking for the machine on this network…';
    else if (preview.ok) text = 'Box: ' + preview.url;
    else if (preview.addressOnly) text = preview.url + ' — the name appears after pairing';
    dialog.preview.textContent = text;
    dialog.preview.setAttribute('data-code', preview.message ? String(preview.message) : '');
    dialog.preview.classList.toggle('bad', !!preview.message);
    dialog.preview.classList.toggle('good', !!preview.ok);
  }
  if (dialog.confirm) dialog.confirm.disabled = !preview.ok;
  return preview;
}

function openAddMachineDialog(opts) {
  var options = opts || {};
  closeMachinesPageDialog();
  var overlay = _machinesPageMountDialog(MACHINES_PAGE_ADD_DIALOG_HTML);
  var dialog = {
    overlay: overlay,
    pairInput: document.getElementById('machine-pair-input'),
    codeInput: document.getElementById('machine-pair-code'),
    urlInput: document.getElementById('machine-pair-url'),
    expectedInput: document.getElementById('machine-pair-expected'),
    joinCodeInput: document.getElementById('machine-join-code'),
    joinUrlInput: document.getElementById('machine-join-url'),
    advanced: document.getElementById('machine-advanced'),
    preview: document.getElementById('machine-pair-preview'),
    error: document.getElementById('machine-add-error'),
    details: document.getElementById('machine-add-details'),
    rawCode: document.getElementById('machine-add-raw'),
    confirm: document.getElementById('machine-add-confirm'),
    cancel: document.getElementById('machine-add-cancel'),
    progress: document.getElementById('machine-pair-progress'),   // The shared flow's container
  };
  _machinesPageDialog = dialog;
  // "Upgrade connection" on an existing env-token row opens the dialog with that row's address
  // AND its instance id already filled in, Advanced already open — the operator still needs a code
  // from the box, and the id they already have becomes the assertion the pairing must satisfy.
  if (options.url && dialog.urlInput) dialog.urlInput.value = String(options.url);
  if (options.expectedInstanceId && dialog.expectedInput) dialog.expectedInput.value = String(options.expectedInstanceId);
  if (options.advanced && dialog.advanced) dialog.advanced.open = true;
  ['pairInput', 'codeInput', 'urlInput', 'joinCodeInput', 'joinUrlInput'].forEach(function (key) {
    if (dialog[key] && typeof dialog[key].addEventListener === 'function') dialog[key].addEventListener('input', machinesPageAddDialogUpdate);
  });
  if (dialog.cancel && typeof dialog.cancel.addEventListener === 'function') dialog.cancel.addEventListener('click', closeMachinesPageDialog);
  if (dialog.confirm && typeof dialog.confirm.addEventListener === 'function') dialog.confirm.addEventListener('click', machinesPageAddDialogSubmit);
  machinesPageAddDialogUpdate();
  // UI: the nearby hint poll and the cloud-over-SSH mode are public/js/machine-join-pool.js's
  // ONE wiring, which both shells hand their mounted dialog to — this page injects its transport, its
  // document, its timers and its close. `request` resolves the body, `json` the raw {ok,status,data}.
  dialog.addStop = typeof machinesAddDialogWire === 'function' ? machinesAddDialogWire({
    dialog: dialog, doc: document, idPrefix: 'machine', classes: MACHINE_ADD_FORM_CLASSES, esc: mEsc,
    request: machinesPageJoinRequest, json: function (path, init) { return machinesPageJson(machinesPageUrl(path), init); },
    setTimer: _machinesPageTimers.set, clearTimer: _machinesPageTimers.clear, now: _machinesPageTimers.now,
    close: closeMachinesPageDialog,
    onAdded: function () { machinesPageToast('Machine added.'); machinesPageRefreshSurfaces(); return loadMachinesPanel(); },
  }) : null;
  return dialog;
}

/**
 * The dialog's failure text is the fixed sentence for the server's code, and the raw code
 * goes under Details. `result.data.error` is what the server sent; `fallback` is what to say when
 * there is no code at all (a transport failure), which is the one case where the message is ours.
 */
function machinesPageAddDialogError(dialog, code, fallback) {
  var raw = String(code || '');
  var text = machinesPairErrorText(raw) || String(fallback || 'machine_pair_failed');
  // "not on this network" is a next step, not a fault — the address is where the reader
  // goes, so focus it and say nothing else; the raw code would only be noise for this one.
  var noneNearby = raw === 'machine_join_none_nearby';
  if (noneNearby && dialog && dialog.joinUrlInput && typeof dialog.joinUrlInput.focus === 'function') dialog.joinUrlInput.focus();
  if (dialog && dialog.error) dialog.error.textContent = text;
  if (dialog && dialog.rawCode) dialog.rawCode.textContent = noneNearby ? '' : raw;
  if (dialog && dialog.details) dialog.details.hidden = !raw || noneNearby;
  return text;
}

// The two transports the ONE shared flow drives (the abort signal rides through both).
function machinesPagePairPost(body, signal) { return machinesPageJson(machinesPageUrl('/api/machines/pair'), { method: 'POST', body: body, signal: signal }); }
function machinesPagePairGet(attemptId, signal) { return machinesPageJson(machinesPageUrl('/api/machines/pair/attempt', 'id=' + encodeURIComponent(String(attemptId))), { signal: signal }); }

function machinesPageAddDialogSubmit() {
  if (!_machinesPageDialog) return Promise.resolve(false);
  var dialog = _machinesPageDialog;
  var preview = machinesJoinAddRedeem(dialog);
  var expected = String((dialog.expectedInput && dialog.expectedInput.value) || '').trim();
  var body = machinesJoinAddBody(preview, expected);
  if (!body) return Promise.resolve(false);
  // The busy state, the steps, the elapsed text, "Stop waiting" and the
  // double-submit guard are the ONE shared flow; this page injects its transport, its timer seam and
  // today's own outcome lines (the pairing sentence + Details still ride machinesPageAddDialogError).
  return machinesPairRun(dialog, {
    body: body, post: machinesPagePairPost, get: machinesPagePairGet,
    now: _machinesPageTimers.now, setTimer: _machinesPageTimers.set, clearTimer: _machinesPageTimers.clear,
    onSuccess: function (data) { closeMachinesPageDialog(); machinesPageToast(data && data.already ? 'Machine was already connected.' : 'Machine added.'); machinesPageRefreshSurfaces(); return loadMachinesPanel(); },
    onError: function (code, status) { machinesPageAddDialogError(dialog, code, machinesJoinErrorText(code) || machinesPageServerPlain({ error: code }, status, "Couldn't pair that machine — try again")); },
    onStopWaiting: function () { closeMachinesPageDialog(); machinesPageToast(MACHINES_PAIR_STOP_TEXT); },
  });
}

// "Join a pool" IS the Show-a-code dialog renamed — the pooled check, the minted join
// code and the 2 s pool poll are public/js/machine-join-pool.js's ONE flow (the phone runs the same
// one). This is the desktop's own seam set: its mount, its timers, its close and its Leave flow.
function machinesPageJoinRequest(path, init) {
  return machinesPageJson(machinesPageUrl(path), init).then(function (result) {
    if (result && result.ok) return result.data;
    var code = result && result.data ? (result.data.error || result.data.code) : '';
    return Promise.reject({ error: code, status: (result && result.status) || 0 });
  }, function () { return Promise.reject(null); });
}

function openShowCodeDialog() {
  closeMachinesPageDialog();
  return machinesJoinDialogRun({
    idPrefix: 'machine', variant: 'desktop', esc: mEsc, classes: MACHINE_SHOW_CODE_CLASSES, doc: document,
    mount: _machinesPageMountDialog, setTimer: _machinesPageTimers.set, clearTimer: _machinesPageTimers.clear,
    request: machinesPageJoinRequest, close: closeMachinesPageDialog, leave: machinesPageLeavePool,
    onDialog: function (dialog) { _machinesPageDialog = dialog; },
  });
}

// The "Upgrade connection" action on an existing env-token row. Same pairing flow as Add, opened
// on Advanced with the two facts the row already holds — the address it was registered with and the
// instance id that address must still answer as. Cancelling or failing changes nothing about the row:
// the legacy row keeps dialling, listing and serving sessions exactly as it did.
function machinesPageUpgradeConnection(instanceId, url) {
  return openAddMachineDialog({
    url: url || '',
    expectedInstanceId: String(instanceId || ''),
    advanced: true,
  });
}

// ── The Skills line + the Review dialog ────────────────────────────
// One line per machine row ("Skills: 12 sent · 2 held back · 1 new on box-a — Review"), and the
// dialog it opens: what the hub held back, what the machine has of its own, and which plugins this
// hub is told not to send it. PHONE = DESKTOP PARITY — public/m/machines.js renders the same states
// with the same wording from the same row shape, and neither surface gets an action the other lacks.
//
// A machine whose row carries `skills: null` (a box this hub never pushed to and never read)
// renders EXACTLY the card it rendered before this work — every builder below returns '' for null, so
// the row's bytes cannot move. tests/machines-page.test.js pins that byte-for-byte.

var MACHINES_PAGE_SKILL_REASONS = {
  platform: 'macOS-only',
  hub_home_path: 'points at a path that exists only on this laptop',
  too_large: 'too large to send',
  unreadable: 'could not be read',
};

var MACHINES_PAGE_SKILL_STATES = {
  new_on_box: 'new on this machine',
  same: 'same as the hub',
  shadows_hub: 'this machine’s copy wins',
  changed_on_box: 'changed on this machine',
  conflict: 'both sides changed',
};

// The states that mean "this machine has its own copy" — `same` is the hub's, already on the list.
var MACHINES_PAGE_BOX_LOCAL_STATES = ['new_on_box', 'changed_on_box', 'conflict', 'shadows_hub'];

/** The row's `skills` block, or null. Everything below reads through this one accessor. */
function machinesPageSkills(machine) {
  var skills = machine && machine.skills;
  return skills && typeof skills === 'object' ? skills : null;
}

function machinesPageSkillReasonLabel(reason) {
  var key = String(reason || '');
  return MACHINES_PAGE_SKILL_REASONS[key] || key || 'held back';
}

function machinesPageSkillStateLabel(state) {
  var key = String(state || '');
  return MACHINES_PAGE_SKILL_STATES[key] || key || 'differs';
}

function machinesPageSkillsHeldBack(machine) {
  var skills = machinesPageSkills(machine);
  return skills && Array.isArray(skills.heldBack) ? skills.heldBack : [];
}

function machinesPageSkillsOnBox(machine) {
  var skills = machinesPageSkills(machine);
  return skills && Array.isArray(skills.onBox) ? skills.onBox : [];
}

function machinesPageSkillsPlugins(machine) {
  var skills = machinesPageSkills(machine);
  return skills && Array.isArray(skills.plugins) ? skills.plugins : [];
}

function machinesPageSkillsExcluded(machine) {
  var skills = machinesPageSkills(machine);
  return skills && Array.isArray(skills.excludePlugins) ? skills.excludePlugins : [];
}

/** How many of this machine's own skills the hub does not have (or has a different copy of). */
function machinesPageSkillsBoxLocalCount(machine) {
  return machinesPageSkillsOnBox(machine).filter(function (item) {
    return item && MACHINES_PAGE_BOX_LOCAL_STATES.indexOf(String(item.state)) !== -1;
  }).length;
}

function machinesPageSkillsMachineName(machine) {
  var m = machine || {};
  return String(m.displayName || m.hostname || m.instanceId || 'this machine');
}

/**
 * The row's one Skills line, or '' when the row has no skills block.
 * "sent" is always shown; every other segment appears only when it is non-zero.
 */
function machinesPageSkillsLineText(machine) {
  if (!machinesPageSkills(machine)) return '';
  var parts = [(Number((machine.skills || {}).sentCount) || 0) + ' sent'];
  var heldBack = machinesPageSkillsHeldBack(machine).length;
  if (heldBack) parts.push(heldBack + ' held back');
  var local = machinesPageSkillsBoxLocalCount(machine);
  if (local) parts.push(local + ' new on ' + machinesPageSkillsMachineName(machine));
  var text = 'Skills: ' + parts.join(' · ');
  var error = (machine.skills || {}).pushError;
  if (error && (error.message || error.code)) {
    text += ' · last push failed: ' + String(error.message || error.code);
  }
  return text;
}

/** Review is offered when there is something to review — held-back items, this machine's own
 *  skills, or a plugin this hub ships that is not excluded yet. */
function machinesPageSkillsNeedsReview(machine) {
  if (!machinesPageSkills(machine)) return false;
  if (machinesPageSkillsHeldBack(machine).length) return true;
  if (machinesPageSkillsBoxLocalCount(machine)) return true;
  var excluded = machinesPageSkillsExcluded(machine);
  return machinesPageSkillsPlugins(machine).some(function (plugin) { return excluded.indexOf(plugin) === -1; });
}

function machinesPageSkillsRowHtml(machine) {
  if (!machinesPageSkills(machine)) return ''; // No block, no bytes
  var id = String((machine && machine.instanceId) || '');
  var review = machinesPageSkillsNeedsReview(machine)
    ? '<button type="button" class="mpc-btn mpc-skills-review" onclick="machinesPageOpenReview('
      + mEsc(JSON.stringify(id)) + ')">Review</button>'
    : '';
  return '<div class="mpc-skills"><span class="mpc-skills-line">' + mEsc(machinesPageSkillsLineText(machine))
    + '</span>' + review + '</div>';
}

// ── The Models line + the Review dialog's Models section ───────────────────
// The row's `models` block is the BOX's own answer about its own routes (lib/machine-registry.js
// `_modelsBlockFrom`, read on the existing 60 s probe tick): how many of its enabled routes it can
// actually use, which ones it cannot get to, and what its two /delegate picks name. `null` = never
// read, or a box that predates the identity feed — then this card renders EXACTLY the bytes it rendered before
// this work, so every builder below returns '' for null, exactly like the Skills builders.
// Nothing here promises an action: "Remove from <box>" and "Use on <box>" arrive later.
// PHONE = DESKTOP PARITY: public/m/machines.js renders the same states with the same wording.

/** The row's `models` block, or null. Everything below reads through this one accessor. */
function machinesPageModels(machine) {
  var models = machine && machine.models;
  return models && typeof models === 'object' ? models : null;
}

function machinesPageModelsUnreachable(machine) {
  var models = machinesPageModels(machine);
  return models && Array.isArray(models.unreachable) ? models.unreachable : [];
}

function machinesPageModelsDelegate(machine) {
  var models = machinesPageModels(machine);
  return models && Array.isArray(models.delegate) ? models.delegate : [];
}

/** The unreachable rows are worded ONCE here — the line, the /delegate warning and the dialog all
 *  read the same sentence. A local runtime has nothing listening, which is a different fact. */
function machinesPageModelsUnreachableLabel(machine, item) {
  if (String((item && item.type) || '').toLowerCase() === 'ollama') return 'nothing is running there';
  return "can't be reached from " + machinesPageSkillsMachineName(machine);
}

/** Whether one /delegate default's route is reachable on the box, said plainly. */
function machinesPageModelsReachLabel(machine, reach) {
  return (String(reach || '') === 'reachable' ? 'can be reached from ' : "can't be reached from ")
    + machinesPageSkillsMachineName(machine);
}

/** One warning per /delegate default whose route the box itself cannot get to. */
function machinesPageModelsDelegateWarnings(machine) {
  return machinesPageModelsDelegate(machine).filter(function (entry) {
    var reach = String((entry && entry.reach) || '');
    return reach === 'unreachable' || reach === 'no_server';
  }).map(function (entry) {
    return '/delegate on ' + machinesPageSkillsMachineName(machine) + ' uses ' + String((entry && entry.model) || '')
      + ' through a route ' + machinesPageSkillsMachineName(machine) + " can't reach.";
  });
}

/**
 * The row's one Models line, or '' when the row has no models block.
 * "usable" is always shown; the unreachable segment appears only when there is one.
 */
function machinesPageModelsLineText(machine) {
  var models = machinesPageModels(machine);
  if (!models) return '';
  var parts = [(Number(models.usable) || 0) + ' usable'];
  var unreachable = machinesPageModelsUnreachable(machine).length;
  if (unreachable) {
    parts.push(unreachable + " can't be reached from " + machinesPageSkillsMachineName(machine));
  }
  return 'Models: ' + parts.join(' · ');
}

/** Review is offered when the block has something to show — a route the box cannot get to,
 *  or a /delegate default that names one. */
function machinesPageModelsNeedsReview(machine) {
  if (!machinesPageModels(machine)) return false;
  if (machinesPageModelsUnreachable(machine).length) return true;
  return machinesPageModelsDelegateWarnings(machine).length > 0;
}

function machinesPageModelsRowHtml(machine) {
  if (!machinesPageModels(machine)) return ''; // No block, no bytes
  var id = String((machine && machine.instanceId) || '');
  var review = machinesPageModelsNeedsReview(machine)
    ? '<span class="mpc-models-sep">—</span>'
      + '<button type="button" class="mpc-btn mpc-models-review" onclick="machinesPageOpenReview('
      + mEsc(JSON.stringify(id)) + ')">Review</button>'
    : '';
  var warnings = machinesPageModelsDelegateWarnings(machine).map(function (text) {
    return '<span class="mpc-models-warn">' + mEsc(text) + '</span>';
  }).join('');
  return '<div class="mpc-models"><span class="mpc-models-line">' + mEsc(machinesPageModelsLineText(machine))
    + '</span>' + review + warnings + '</div>';
}

/** Title, extended: the dialog names whichever of the two blocks the row actually has. */
function machinesPageReviewTitle(machine) {
  var name = machinesPageSkillsMachineName(machine);
  var hasSkills = !!machinesPageSkills(machine);
  var hasModels = !!machinesPageModels(machine);
  if (hasSkills && hasModels) return 'Skills and models on ' + name;
  if (hasModels) return 'Models on ' + name;
  return 'Skills on ' + name;
}

/** A row is reviewable while EITHER block has something to show. A section whose block is
 *  absent renders nothing, so a models-only row opens a Models-only dialog. */
function machinesPageReviewOpenable(machine) {
  return !!machinesPageSkills(machine) || machinesPageModelsNeedsReview(machine);
}

// ── the Review dialog's sections (pure presenters; the wiring mounts them) ───────────────────────

function machinesPageReviewHeldBackHtml(machine) {
  if (!machinesPageSkills(machine)) return ''; // no block, no section
  var items = machinesPageSkillsHeldBack(machine);
  var body = items.length
    ? items.map(function (item) {
      var where = item && item.file
        ? '<span class="mpc-review-where">' + mEsc(String(item.file) + (item.line ? ':' + item.line : '')) + '</span>'
        : '';
      return '<li class="mpc-review-item" data-skill="' + mEsc(String((item && item.name) || '')) + '"'
        + ' data-key="' + mEsc(machinesPageReviewItemKey(item && item.agent, item && item.name)) + '">'
        + '<span class="mpc-review-name">' + mEsc(String((item && item.name) || '')) + '</span>'
        + '<span class="mpc-review-meta">' + mEsc([String((item && item.agent) || ''), machinesPageSkillReasonLabel(item && item.reason)].filter(Boolean).join(' · ')) + '</span>'
        + where + '</li>';
    }).join('')
    : '<li class="mpc-review-empty">Nothing was held back.</li>';
  return '<section class="mpc-review-section" data-section="held-back"><h4>Held back</h4><ul>'
    + body + '</ul></section>';
}

/** The buttons one on-`machine` item offers, by state. `new_on_box` has no laptop copy to
 *  fall back to, so "Use the laptop's copy" is absent there — the one state where the pair differs. */
function machinesPageReviewItemActionsHtml(instanceId, item) {
  var state = String((item && item.state) || '');
  var args = mEsc(JSON.stringify(String(instanceId))) + ',' + mEsc(JSON.stringify(String((item && item.agent) || '')))
    + ',' + mEsc(JSON.stringify(String((item && item.name) || ''))) + ',' + mEsc(JSON.stringify(String((item && item.boxHash) || '')));
  var out = '';
  if (state !== 'shadows_hub') {
    out += '<button type="button" class="mpc-btn mpc-primary" onclick="machinesPageReviewAction(' + args + ',\'import\',this)">Import</button>';
  }
  if (state !== 'new_on_box') {
    out += '<button type="button" class="mpc-btn" onclick="machinesPageReviewAction(' + args + ',\'retire\',this)">Use the laptop’s copy</button>';
  }
  out += '<button type="button" class="mpc-btn" onclick="machinesPageReviewSkip(' + args + ',this)">Skip</button>';
  return out;
}

function machinesPageReviewOnBoxHtml(machine) {
  if (!machinesPageSkills(machine)) return ''; // no block, no section
  var id = String((machine && machine.instanceId) || '');
  var items = machinesPageSkillsOnBox(machine).filter(function (item) { return item && String(item.state) !== 'same'; });
  var body = items.length
    ? items.map(function (item) {
      var key = String((item && item.name) || '');
      return '<li class="mpc-review-item" data-skill="' + mEsc(key) + '"'
        + ' data-key="' + mEsc(machinesPageReviewItemKey(item && item.agent, key)) + '">'
        + '<span class="mpc-review-name">' + mEsc(key) + '</span>'
        + '<span class="mpc-review-meta">' + mEsc([String((item && item.agent) || ''), machinesPageSkillStateLabel(item && item.state)].filter(Boolean).join(' · ')) + '</span>'
        + '<span class="mpc-review-actions">'
        + machinesPageReviewItemActionsHtml(id, item)
        + '<button type="button" class="mpc-btn" onclick="machinesPageShowDiff(' + mEsc(JSON.stringify(id)) + ','
        + mEsc(JSON.stringify(String((item && item.agent) || ''))) + ',' + mEsc(JSON.stringify(key)) + ',this)">Show diff</button>'
        + '</span>'
        + '<div class="mpc-review-diff" hidden></div>'
        + '</li>';
    }).join('')
    : '<li class="mpc-review-empty">This machine has no skills of its own.</li>';
  return '<section class="mpc-review-section" data-section="on-box"><h4>On '
    + mEsc(machinesPageSkillsMachineName(machine)) + '</h4><ul>' + body + '</ul></section>';
}

function machinesPageReviewPluginsHtml(machine) {
  if (!machinesPageSkills(machine)) return ''; // no block, no section
  var plugins = machinesPageSkillsPlugins(machine);
  var excluded = machinesPageSkillsExcluded(machine);
  var body = plugins.length
    ? plugins.map(function (plugin) {
      var id = String(plugin);
      return '<label class="mpc-review-plugin"><input type="checkbox" value="' + mEsc(id) + '"'
        + (excluded.indexOf(id) !== -1 ? ' checked' : '') + '> ' + mEsc(id) + '</label>';
    }).join('')
    : '<p class="mpc-review-empty">The hub sends no plugins to this machine.</p>';
  return '<section class="mpc-review-section" data-section="plugins"><h4>Plugins</h4>'
    + '<p class="mpc-review-note">Checked plugins are not sent to this machine.</p>'
    + '<div class="mpc-review-plugins">' + body + '</div>'
    + '<div class="mpc-review-actions"><button type="button" class="mpc-btn mpc-primary"'
    + ' onclick="machinesPageReviewSavePlugins(' + mEsc(JSON.stringify(String((machine && machine.instanceId) || '')))
    + ',this)">Save</button></div></section>';
}

/**
 * The Review dialog's Models section — one row per route the box cannot get to (id,
 * type, origin, and what that means for THIS machine), then the box's own /delegate defaults with the
 * verdict of the route each one names. The review work puts ONE control on the unreachable rows (a checkbox: the
 * route ids are the box's own, and only the box can delete them) and the matching "Remove from
 * <machine>" button under the list — never on the /delegate rows, which name no route of their own.
 */
function machinesPageReviewModelsHtml(machine) {
  if (!machinesPageModels(machine)) return ''; // no block, no section
  var name = machinesPageSkillsMachineName(machine);
  var unreachable = machinesPageModelsUnreachable(machine);
  var rows = unreachable.map(function (item) {
    var id = String((item && item.id) || '');
    return '<li class="mpc-review-item" data-route="' + mEsc(id) + '">'
      + '<label class="mpc-review-pick"><input type="checkbox" data-role="models-pick" value="' + mEsc(id) + '"'
      + ' aria-label="' + mEsc('Remove ' + id + ' from ' + name) + '"'
      + ' onchange="machinesPageReviewModelsPicked()">'
      + '<span class="mpc-review-name">' + mEsc(id) + '</span></label>'
      + '<span class="mpc-review-meta">'
      + mEsc([String((item && item.type) || ''), String((item && item.origin) || '')].filter(Boolean).join(' · '))
      + '</span>'
      + '<span class="mpc-review-where">' + mEsc(machinesPageModelsUnreachableLabel(machine, item)) + '</span>'
      + '</li>';
  });
  if (!rows.length) rows.push('<li class="mpc-review-empty">Every route on this machine can be reached.</li>');
  machinesPageModelsDelegate(machine).forEach(function (entry) {
    var route = String((entry && entry.routeId) || '');
    var meta = [String((entry && entry.model) || ''), route ? 'route ' + route : ''].filter(Boolean).join(' · ');
    rows.push('<li class="mpc-review-item" data-agent="' + mEsc(String((entry && entry.agent) || '')) + '">'
      + '<span class="mpc-review-name">' + mEsc(String((entry && entry.agent) || '')) + '</span>'
      + '<span class="mpc-review-meta">' + mEsc(meta) + '</span>'
      + '<span class="mpc-review-where">' + mEsc(machinesPageModelsReachLabel(machine, entry && entry.reach)) + '</span>'
      + '</li>');
  });
  // Nothing unreachable → nothing to remove → no control at all (the row line is the whole
  // block). With rows, the button is disabled until a row is ticked.
  var remove = unreachable.length
    ? '<div class="mpc-review-models-remove"><button type="button" class="mpc-btn mpc-danger" data-role="models-remove"'
      + ' onclick="machinesPageReviewRemoveModels('
      + mEsc(JSON.stringify(String((machine && machine.instanceId) || ''))) + ',this)" disabled>'
      + 'Remove from ' + mEsc(name) + '</button></div>'
    : '';
  return '<section class="mpc-review-section" data-section="models"><h4>Models on '
    + mEsc(name) + '</h4><ul>' + rows.join('') + '</ul>' + remove
    + machinesPageReviewFromHubHtml(machine) + '</section>';
}

/** The route ids ticked in the OPEN dialog — the only truth a Remove POST may be built from. */
function machinesPageReviewModelsChecked() {
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  var picked = [];
  if (overlay && typeof overlay.querySelectorAll === 'function') {
    Array.prototype.slice.call(overlay.querySelectorAll('[data-role="models-pick"]') || []).forEach(function (box) {
      if (box && box.checked) picked.push(String(box.value == null ? '' : box.value));
    });
  }
  return picked;
}

/** One tick or untick → the button is live exactly while something is ticked. Returns the count. */
function machinesPageReviewModelsPicked() {
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  var count = machinesPageReviewModelsChecked().length;
  var button = overlay && typeof overlay.querySelector === 'function'
    ? overlay.querySelector('[data-role="models-remove"]') : null;
  if (button) button.disabled = count === 0;
  return count;
}

/**
 * The "From this hub" subsection — the routes THIS hub holds that the machine does not, one
 * row each, each row carrying its OWN "Use on <name>" button. There is no checkbox and no bulk
 * control here (nothing in this dialog can copy more than one route). The list is read ONCE
 * per open (machinesPageReviewFetchFromHub) and read again after a copy or a remove, so a route that
 * just travelled leaves the list — and a route that just arrived joins it.
 */
function machinesPageReviewFromHubState(machine) {
  var id = String((machine && machine.instanceId) || '');
  var store = _machinesPageReview ? _machinesPageReview.fromHub : null;
  // Nothing stored for THIS machine (or the dialog has moved on) reads as "still looking": the open
  // path fetches straight away, so the loading line is what the first paint legitimately shows.
  if (!store || String(store.instanceId || '') !== id) return { status: 'loading' };
  if (store.error) return { status: 'error', error: String(store.error), code: String(store.code || '') };
  return { status: 'ready', routes: Array.isArray(store.routes) ? store.routes : [] };
}

function machinesPageReviewFromHubItemsHtml(machine) {
  if (!machinesPageModels(machine)) return ''; // no block, no subsection
  var name = machinesPageSkillsMachineName(machine);
  var id = String((machine && machine.instanceId) || '');
  var view = machinesPageReviewFromHubState(machine);
  if (view.status === 'loading') {
    return '<li class="mpc-review-empty">' + mEsc('Looking for routes this hub has that ' + name + ' lacks…') + '</li>';
  }
  if (view.status === 'error') return '<li class="mpc-review-note" data-code="' + mEsc(view.code || view.error || '') + '">' + mEsc(machinesPagePlain(view.code || view.error, view.error)) + '</li>'; // Words for the reader, code as data.
  if (!view.routes.length) {
    return '<li class="mpc-review-empty">' + mEsc('This hub has no other routes ' + name + ' could use.') + '</li>';
  }
  return view.routes.map(function (route) {
    var routeId = String((route && route.id) || '');
    var label = String((route && route.name) || '') || routeId;
    var origin = String((route && route.origin) || '');
    var meta = [String((route && route.type) || ''), origin].filter(Boolean).join(' · ');
    // The button names its route and the origin the row was PAINTED with: the copy carries that
    // origin as `expectOrigin`, so a route that moved on the hub is refused instead of copied.
    return '<li class="mpc-review-item" data-hub-route="' + mEsc(routeId) + '">'
      + '<span class="mpc-review-name">' + mEsc(label) + '</span>'
      + '<span class="mpc-review-meta">' + mEsc(meta) + '</span>'
      + '<span class="mpc-review-actions"><button type="button" class="mpc-btn mpc-primary" data-role="models-copy"'
      + ' data-route-id="' + mEsc(routeId) + '" data-origin="' + mEsc(origin) + '"'
      + ' onclick="machinesPageReviewCopyModel(' + mEsc(JSON.stringify(id)) + ',this)">'
      + 'Use on ' + mEsc(name) + '</button></span></li>';
  }).join('');
}

function machinesPageReviewFromHubHtml(machine) {
  if (!machinesPageModels(machine)) return '';
  return '<div class="mpc-review-from-hub" data-section="from-hub"><h5>From this hub</h5>'
    + '<ul class="mpc-review-list" data-role="from-hub">' + machinesPageReviewFromHubItemsHtml(machine) + '</ul></div>';
}

/** The subsection's live node in the OPEN dialog — null when the dialog is gone or is not a models one. */
function machinesPageReviewFromHubNode() {
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  if (!overlay || typeof overlay.querySelector !== 'function') return null;
  return overlay.querySelector('[data-role="from-hub"]');
}

/** Repaint ONLY the list: the rest of the dialog (and the note the action just wrote) stays put. */
function machinesPageReviewFromHubPaint() {
  var machine = machinesPageMachineById(_machinesPageReview && _machinesPageReview.instanceId);
  var node = machinesPageReviewFromHubNode();
  if (!node || !machinesPageModels(machine)) return false;
  node.innerHTML = machinesPageReviewFromHubItemsHtml(machine);
  return true;
}

/**
 * ONE read of `models/copyable` per open, stored in the open-dialog state under this machine's
 * id. A refusal is the server's own code and is SHOWN, never retried — there is no timer here.
 */
function machinesPageReviewFetchFromHub(instanceId) {
  var id = String(instanceId == null ? '' : instanceId);
  if (!id) return Promise.resolve(false);
  _machinesPageReview.fromHub = { instanceId: id, loading: true };
  machinesPageReviewFromHubPaint();
  return machinesPageJson(machinesPageUrl('/api/machines/' + encodeURIComponent(id) + '/models/copyable'))
    .then(function (result) {
      if (String(_machinesPageReview.instanceId) !== id) return false; // the dialog moved on meanwhile
      _machinesPageReview.fromHub = result.ok
        ? { instanceId: id, routes: (result.data && Array.isArray(result.data.routes)) ? result.data.routes : [] }
        : { instanceId: id, code: machinesPageServerError(result.data, result.status), error: machinesPagePlain(machinesPageServerError(result.data, result.status), "Couldn't read what this machine can copy — try again") };
      machinesPageReviewFromHubPaint();
      return !!result.ok;
    })
    .catch(function (error) {
      // REPORT: the subsection says why it is empty; the dialog stays open and nothing is retried.
      if (String(_machinesPageReview.instanceId) !== id) return false;
      _machinesPageReview.fromHub = {
        instanceId: id, code: (error && error.message) || 'fetch_failed',
        error: 'Could not reach the hub: ' + ((error && error.message) || 'fetch failed'),
      };
      machinesPageReviewFromHubPaint();
      return false;
    });
}

/** The name a row was painted with — the success note says what travelled, in the user's own words. */
function machinesPageReviewFromHubRouteName(routeId) {
  var store = _machinesPageReview ? _machinesPageReview.fromHub : null;
  var routes = (store && Array.isArray(store.routes)) ? store.routes : [];
  var match = routes.filter(function (route) {
    return String((route && route.id) || '') === String(routeId == null ? '' : routeId);
  })[0];
  return String((match && match.name) || '') || String(routeId == null ? '' : routeId);
}

function machinesPageReviewDialogHtml(machine) {
  return '<div class="machine-modal mpc-review-modal" role="dialog" aria-modal="true" aria-labelledby="mpc-review-title">'
    + '<h3 id="mpc-review-title">' + mEsc(machinesPageReviewTitle(machine)) + '</h3>'
    + '<p class="machine-modal-sub">'
    + mEsc(machinesPageSkillsLineText(machine) || machinesPageModelsLineText(machine)) + '</p>'
    + '<div class="mpc-review-note" data-role="review-note" role="status" aria-live="polite"></div>'
    + machinesPageReviewHeldBackHtml(machine)
    + machinesPageReviewOnBoxHtml(machine)
    + machinesPageReviewPluginsHtml(machine)
    + machinesPageReviewModelsHtml(machine)
    + '<div class="machine-modal-actions"><button type="button" class="mpc-btn" onclick="closeMachinesPageDialog()">Close</button></div>'
    + '</div>';
}

// ── diff rendering (the LCS line diff is public/js/prompt-diff.js — never a second copy) ────────
var MACHINES_PAGE_DIFF_LINE_CAP = 400;

function machinesPageDiffOps(hubText, boxText) {
  var diff = typeof PromptDiff !== 'undefined' && PromptDiff && typeof PromptDiff.diffLines === 'function'
    ? PromptDiff
    : (typeof window !== 'undefined' ? window.PromptDiff : null);
  if (!diff || typeof diff.diffLines !== 'function') return null;
  return diff.diffLines(hubText == null ? '' : String(hubText), boxText == null ? '' : String(boxText));
}

function machinesPageDiffFileHtml(boxFile, hubFile) {
  var filePath = String((boxFile && boxFile.path) || (hubFile && hubFile.path) || '');
  var size = Number((boxFile && boxFile.size) || (hubFile && hubFile.size) || 0);
  var head = '<p class="mpc-diff-file">' + mEsc(filePath) + '</p>';
  if ((boxFile && boxFile.binary) || (hubFile && hubFile.binary)) {
    return head + '<p class="mpc-diff-binary">' + mEsc('binary file, ' + machinesFormatBytes(size)) + '</p>';
  }
  var ops = machinesPageDiffOps(hubFile ? hubFile.text : '', boxFile ? boxFile.text : '');
  if (!ops) return head + '<p class="mpc-diff-binary">' + mEsc('binary file, ' + machinesFormatBytes(size)) + '</p>';
  var shown = ops.slice(0, MACHINES_PAGE_DIFF_LINE_CAP);
  var lines = shown.map(function (op) {
    var cls = op.type === 'add' ? 'mpc-diff-add' : (op.type === 'del' ? 'mpc-diff-del' : 'mpc-diff-eq');
    var sign = op.type === 'add' ? '+' : (op.type === 'del' ? '-' : ' ');
    return '<span class="' + cls + '">' + mEsc(sign + ' ' + op.text) + '</span>';
  }).join('');
  var more = ops.length > shown.length
    ? '<p class="mpc-review-note">' + mEsc('… ' + (ops.length - shown.length) + ' more lines') + '</p>'
    : '';
  return head + '<div class="mpc-diff">' + lines + '</div>' + more;
}

/** A preview payload → the per-file diff markup. Pure, so the dialog is testable without a socket. */
function machinesPageDiffHtml(preview) {
  var boxFiles = (preview && preview.box && Array.isArray(preview.box.files)) ? preview.box.files : [];
  var hubFiles = (preview && preview.hub && Array.isArray(preview.hub.files)) ? preview.hub.files : [];
  var hubByName = {};
  hubFiles.forEach(function (file) { if (file && file.path) hubByName[String(file.path)] = file; });
  var seen = {};
  var out = boxFiles.map(function (file) {
    var key = String((file && file.path) || '');
    seen[key] = true;
    return machinesPageDiffFileHtml(file, hubByName[key] || null);
  });
  hubFiles.forEach(function (file) {
    var key = String((file && file.path) || '');
    if (seen[key]) return;
    out.push('<p class="mpc-diff-file">' + mEsc(key) + '</p><p class="mpc-diff-binary">'
      + mEsc('only on this hub — importing replaces it (a backup is kept)') + '</p>');
  });
  return out.join('') || '<p class="mpc-review-empty">No files on either side.</p>';
}

// ── the Review dialog's wiring (an action re-reads /api/machines and repaints IN PLACE) ───
// Every write here is one of the three review routes; the dialog never holds a copy of the list, so a
// successful action cannot leave the row showing yesterday's numbers. Nothing calls location.reload().
var _machinesPageReview = { instanceId: '', skipped: {}, fromHub: null };

function machinesPageMachineById(instanceId) {
  var id = String(instanceId == null ? '' : instanceId);
  return _machinesPageState.machines.find(function (machine) {
    return String((machine && machine.instanceId) || '') === id;
  }) || null;
}

function machinesPageReviewNote(text, kind, code) {
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  var node = overlay && typeof overlay.querySelector === 'function'
    ? overlay.querySelector('[data-role="review-note"]') : null;
  if (!node) return;
  node.textContent = String(text || '');
  node.classList.toggle('bad', kind !== 'ok');
  if (typeof node.setAttribute === 'function') node.setAttribute('data-code', text ? String(code || '') : '');
}

/** Buttons are disabled while their own request is in flight (a double-tap must not double-post). */
function _machinesPageReviewBusy(button, busy) {
  if (!button || typeof button !== 'object') return;
  button.disabled = !!busy;
  if (typeof button.setAttribute === 'function') button.setAttribute('aria-busy', busy ? 'true' : 'false');
}

function machinesPageReviewItemKey(agent, name) {
  return String(agent || '') + ':' + String(name || '');
}

/** Client-only Skip: the item leaves this dialog and stays gone across a repaint — no server call. */
function machinesPageReviewSkip(instanceId, agent, name) {
  var key = machinesPageReviewItemKey(agent, name);
  _machinesPageReview.skipped[key] = true;
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  if (overlay && typeof overlay.querySelector === 'function') {
    var item = overlay.querySelector('.mpc-review-item[data-key="' + key.replace(/"/g, '\\"') + '"]');
    if (item) item.hidden = true;
  }
  return key;
}

function _machinesPageReviewApplySkips() {
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  if (!overlay || typeof overlay.querySelectorAll !== 'function') return;
  var items = overlay.querySelectorAll('.mpc-review-item[data-key]');
  Array.prototype.slice.call(items || []).forEach(function (item) {
    var key = typeof item.getAttribute === 'function' ? item.getAttribute('data-key') : null;
    if (key && _machinesPageReview.skipped[key]) item.hidden = true;
  });
}

function machinesPageReviewPaint() {
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  if (!overlay) return null;
  var machine = machinesPageMachineById(_machinesPageReview.instanceId);
  if (!machinesPageReviewOpenable(machine)) { closeMachinesPageDialog(); return null; }
  overlay.innerHTML = machinesPageReviewDialogHtml(machine);
  _machinesPageReviewApplySkips(overlay);
  return machine;
}

function machinesPageOpenReview(instanceId) {
  var id = String(instanceId == null ? '' : instanceId);
  var machine = machinesPageMachineById(id);
  if (!machinesPageReviewOpenable(machine)) return null;
  closeMachinesPageDialog();
  _machinesPageReview = { instanceId: id, skipped: {}, fromHub: null };
  var overlay = _machinesPageMountDialog(machinesPageReviewDialogHtml(machine));
  _machinesPageDialog = { overlay: overlay, review: true };
  // One read of the hub's copyable routes per open — the dialog is already painted, so the
  // subsection shows "Looking for…" until this lands.
  machinesPageReviewFetchFromHub(id);
  return _machinesPageDialog;
}

/** Re-read the list, repaint the row, and repaint the OPEN dialog — never a page reload. */
function machinesPageReviewRefresh() {
  return machinesPageJson(machinesPageUrl('/api/machines')).then(function (list) {
    if (list && list.ok) {
      _machinesPageState.machines = (typeof machineHubControlsAccept === 'function') ? machineHubControlsAccept('desktop', list.data, { request: function (p, o) { return machinesPageJson(machinesPageUrl(p), o); }, refresh: loadMachinesPanel }) : ((list.data && Array.isArray(list.data.machines)) ? list.data.machines : []);
      _machinesPageState.hubNetworkSuspect = !!(list.data && list.data.hubNetworkSuspect);
      renderMachinesPage();
    }
    machinesPageReviewPaint();
    return true;
  }).catch(function () {
    // REPORT: the dialog says why it could not refresh; it stays open with what it has.
    machinesPageReviewNote('Could not re-read the machine list — close and reopen Review.');
    return false;
  });
}

/**
 * Import (POST .../skills/import) or "Use the laptop's copy" (POST .../skills/retire).
 * `expectBoxHash` is the hash the user is looking at, so the server can refuse a box that moved on.
 */
function machinesPageReviewAction(instanceId, agent, name, boxHash, action, button) {
  var id = String(instanceId || '');
  var verb = String(action) === 'retire' ? 'retire' : 'import';
  var body = { agent: String(agent || ''), name: String(name || '') };
  if (boxHash) body.expectBoxHash = String(boxHash);
  _machinesPageReviewBusy(button, true);
  return machinesPageJson(
    machinesPageUrl('/api/machines/' + encodeURIComponent(id) + '/skills/' + verb),
    { method: 'POST', body: body },
  ).then(function (result) {
    _machinesPageReviewBusy(button, false);
    if (!result.ok) return _machinesPageReviewActionFailed(result);
    machinesPageToast(verb === 'import'
      ? 'Imported ' + String(name || '') + ' from this machine.'
      : 'This machine now uses the laptop’s copy of ' + String(name || '') + '.');
    delete _machinesPageReview.skipped[machinesPageReviewItemKey(agent, name)];
    return machinesPageReviewRefresh();
  }).catch(function (error) {
    // REPORT: a transport failure is shown in the dialog, which stays open for a retry.
    _machinesPageReviewBusy(button, false);
    machinesPageReviewNote('Could not reach the hub: ' + ((error && error.message) || 'fetch failed'));
    return false;
  });
}

function _machinesPageReviewActionFailed(result) {
  var data = result && result.data;
  var code = String((data && (data.error || data.code)) || '');
  if (Number(result && result.status) === 409 || code.indexOf('agent_skill_changed') !== -1) {
    machinesPageReviewNote('This skill changed on the box since you opened Review — reopen to see the new version.');
    return machinesPageReviewRefresh();
  }
  machinesPageReviewNote(machinesPagePlain(machinesPageServerError(data, result && result.status), "Couldn't finish that — try again"), 'bad', String(code || 'review_failed'));
  return false;
}

/**
 * "Remove from <machine>" — the box deletes these routes and the keys it holds for them.
 * The hub keeps its own copies, which is exactly what the confirm says before anything is sent; a
 * cancelled confirm is not a request. Only the TICKED ids travel, and the list is re-read after.
 */
function machinesPageReviewRemoveModels(instanceId, button) {
  var id = String(instanceId == null ? '' : instanceId);
  var name = machinesPageSkillsMachineName(machinesPageMachineById(id));
  var routeIds = machinesPageReviewModelsChecked();
  if (!routeIds.length) return Promise.resolve(false); // nothing ticked → nothing to send
  if (typeof confirm === 'function'
    && !confirm('Deletes these routes and their keys from ' + name + '. This hub keeps its own copies.')) {
    return Promise.resolve(false);
  }
  _machinesPageReviewBusy(button, true);
  return machinesPageJson(
    machinesPageUrl('/api/machines/' + encodeURIComponent(id) + '/models/remove'),
    { method: 'POST', body: { routeIds: routeIds } },
  ).then(function (result) {
    _machinesPageReviewBusy(button, false);
    if (!result.ok) { machinesPageReviewNote(machinesPagePlain(machinesPageServerError(result.data, result.status), "Couldn't finish that — try again"), 'bad', machinesPageServerError(result.data, result.status)); return false; }
    var data = result.data || {};
    var removed = Array.isArray(data.removed) ? data.removed.length : routeIds.length;
    var missing = Array.isArray(data.missing) ? data.missing.length : 0;
    // The note goes AFTER the reload: the reload repaints the dialog and would wipe a note set first.
    // The removals also change what this hub can offer, hence the reload of both lists.
    return machinesPageReviewReload().then(function (reloaded) {
      machinesPageReviewNote('Removed ' + removed + ' from ' + name + (missing ? ' · ' + missing + ' already gone' : ''), 'ok');
      return reloaded;
    });
  }).catch(function (error) {
    // REPORT: a transport failure is shown in the dialog, which stays open for a retry.
    _machinesPageReviewBusy(button, false);
    machinesPageReviewNote('Could not reach the hub: ' + ((error && error.message) || 'fetch failed'));
    return false;
  });
}

/** After a copy or a remove, re-read BOTH the list and the routes this hub could still offer. */
function machinesPageReviewReload() {
  var id = String((_machinesPageReview && _machinesPageReview.instanceId) || '');
  return machinesPageReviewRefresh().then(function () {
    return machinesPageReviewFetchFromHub(id);
  });
}

/**
 * "Use on <name>" — copies THIS one route and its key to the machine, and nothing
 * else; there is no control anywhere in this dialog that copies two routes at once. The confirm says
 * exactly that before anything is sent, and `expectOrigin` is the origin the row was painted with, so
 * a route that moved on the hub is refused instead of copied.
 */
function machinesPageReviewCopyModel(instanceId, button) {
  var id = String(instanceId == null ? '' : instanceId);
  var name = machinesPageSkillsMachineName(machinesPageMachineById(id));
  var attr = function (key) {
    return button && typeof button.getAttribute === 'function' ? String(button.getAttribute(key) || '') : '';
  };
  var routeId = attr('data-route-id');
  var origin = attr('data-origin');
  if (!routeId) return Promise.resolve(false); // no route on the row → nothing to copy
  var label = machinesPageReviewFromHubRouteName(routeId);
  if (typeof confirm === 'function'
    && !confirm('Copies this route and its key to ' + name + '. Only this route is copied.')) {
    return Promise.resolve(false);
  }
  _machinesPageReviewBusy(button, true);
  return machinesPageJson(
    machinesPageUrl('/api/machines/' + encodeURIComponent(id) + '/models/copy'),
    { method: 'POST', body: { routeId: routeId, expectOrigin: origin } },
  ).then(function (result) {
    _machinesPageReviewBusy(button, false);
    if (!result.ok) { machinesPageReviewNote(machinesPagePlain(machinesPageServerError(result.data, result.status), "Couldn't finish that — try again"), 'bad', machinesPageServerError(result.data, result.status)); return false; }
    // After the reload, which repaints the dialog (a note set first would be wiped).
    return machinesPageReviewReload().then(function (reloaded) {
      machinesPageReviewNote('Copied ' + label + ' to ' + name, 'ok');
      return reloaded;
    });
  }).catch(function (error) {
    // REPORT: a transport failure is shown in the dialog, which stays open for a retry.
    _machinesPageReviewBusy(button, false);
    machinesPageReviewNote('Could not reach the hub: ' + ((error && error.message) || 'fetch failed'));
    return false;
  });
}

/** Checked = excluded. PUT replaces the list wholesale (the route's own contract). */
function machinesPageReviewSavePlugins(instanceId, button) {
  var id = String(instanceId || '');
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  var excluded = [];
  if (overlay && typeof overlay.querySelectorAll === 'function') {
    Array.prototype.slice.call(overlay.querySelectorAll('.mpc-review-plugins input') || []).forEach(function (box) {
      if (box && box.checked) excluded.push(String(box.value == null ? '' : box.value));
    });
  }
  _machinesPageReviewBusy(button, true);
  return machinesPageJson(
    machinesPageUrl('/api/machines/' + encodeURIComponent(id) + '/skills/exclude-plugins'),
    { method: 'PUT', body: { plugins: excluded } },
  ).then(function (result) {
    _machinesPageReviewBusy(button, false);
    if (!result.ok) { machinesPageReviewNote(machinesPagePlain(machinesPageServerError(result.data, result.status), "Couldn't finish that — try again"), 'bad', machinesPageServerError(result.data, result.status)); return false; }
    machinesPageToast(excluded.length ? 'Plugins saved — ' + excluded.length + ' not sent to this machine.' : 'Plugins saved — every plugin is sent to this machine.');
    return machinesPageReviewRefresh();
  }).catch(function (error) {
    _machinesPageReviewBusy(button, false);
    machinesPageReviewNote('Could not reach the hub: ' + ((error && error.message) || 'fetch failed'));
    return false;
  });
}

function _machinesPageReviewDiffNode(agent, name) {
  var overlay = _machinesPageDialog && _machinesPageDialog.overlay;
  if (!overlay || typeof overlay.querySelector !== 'function') return null;
  var key = machinesPageReviewItemKey(agent, name).replace(/"/g, '\\"');
  var item = overlay.querySelector('.mpc-review-item[data-key="' + key + '"]');
  return item && typeof item.querySelector === 'function' ? item.querySelector('.mpc-review-diff') : null;
}

/** The diff is the hub's copy vs the box's, rendered by public/js/prompt-diff.js (desktop) —
 *  the same module the phone lazy-loads, never a second algorithm. */
function machinesPageShowDiff(instanceId, agent, name, button) {
  var id = String(instanceId || '');
  var node = _machinesPageReviewDiffNode(agent, name);
  if (node && !node.hidden) { node.hidden = true; return Promise.resolve(true); }
  _machinesPageReviewBusy(button, true);
  return machinesPageJson(machinesPageUrl(
    '/api/machines/' + encodeURIComponent(id) + '/skills/preview?agent=' + encodeURIComponent(String(agent || ''))
    + '&name=' + encodeURIComponent(String(name || '')),
  )).then(function (result) {
    _machinesPageReviewBusy(button, false);
    node = _machinesPageReviewDiffNode(agent, name);
    if (!node) return false;
    node.hidden = false;
    node.innerHTML = result.ok
      ? machinesPageDiffHtml(result.data)
      : '<p class="mpc-review-note" data-code="' + mEsc(machinesPageServerError(result.data, result.status)) + '">' + mEsc(machinesPagePlain(machinesPageServerError(result.data, result.status), "Couldn't read that preview — try again")) + '</p>';
    return !!result.ok;
  }).catch(function (error) {
    _machinesPageReviewBusy(button, false);
    node = _machinesPageReviewDiffNode(agent, name);
    if (node) {
      node.hidden = false;
      node.innerHTML = '<p class="mpc-review-note">' + mEsc('Could not reach the hub: ' + ((error && error.message) || 'fetch failed')) + '</p>';
    }
    return false;
  });
}

// ── hub-bridge access (trust, grants, pending, audit, the UI) ─────────
// Everything here is the Machines page's half: the
// per-card "Can use this Mac: Ask · Always · Never" select, the card's Access block (active
// grants with [Revoke], open asks with the 4-way grant card + [Deny], and the last 20 audit lines), the page-level
// "Trust all my machines" switch, and the pane-overlay banner an open ask paints. Every
// route is user-principal only (no peerControl), so a 403 here is the server refusing a
// non-admin session — shown as-is, never retried.
//
// No innerHTML of a server string: every value goes through mEsc.

// The Access block's HTML, the effective-policy rule and the request bodies are ONE copy, in
// public/js/machine-pool-shared.js (loaded before this file): the phone Machines card calls the same
// builders with its own escaper and its own `mp-*` class names. What is left here is this page's
// state, its reads and its delegated wiring.
var MACHINES_PAGE_ACCESS_OPTS = { esc: mEsc };

/** This page's effective policy for a machine (its own row, else the file default). */
function machinesPageTrustValueFor(instanceId) {
  return machineEffectiveTrust(_machinesPageState.access, instanceId);
}

/** Fold the two GET bodies into state. A failed/missing read leaves the surface empty, never stale. */
function machinesPageApplyAccess(trustResult, grantsResult) {
  var trust = (trustResult && trustResult.ok && trustResult.data) ? trustResult.data : null;
  var payload = (grantsResult && grantsResult.ok && grantsResult.data) ? grantsResult.data : null;
  _machinesPageState.access = trust
    ? {
      v: 1,
      default: MACHINES_PAGE_TRUST_VALUES.indexOf(String(trust.default || '')) !== -1 ? String(trust.default) : MACHINES_PAGE_TRUST_DEFAULT,
      machines: (trust.machines && typeof trust.machines === 'object') ? trust.machines : {},
    }
    : null;
  var grants = (payload && Array.isArray(payload.grants)) ? payload.grants : [];
  var pending = (payload && Array.isArray(payload.pending)) ? payload.pending : [];
  _machinesPageState.accessPendingIndex = Object.create(null);
  for (var i = 0; i < pending.length; i += 1) {
    var row = pending[i];
    if (row && row.id) _machinesPageState.accessPendingIndex[String(row.id)] = row;
  }
  _machinesPageState.accessGrants = grants;
  _machinesPageState.accessPending = pending;
  return true;
}

function machinesPageGrantsFor(instanceId) {
  return machineAccessRowsFor(_machinesPageState.accessGrants, instanceId);
}

function machinesPagePendingFor(instanceId) {
  return machineAccessRowsFor(_machinesPageState.accessPending, instanceId);
}

/** Every member's last 20 audit lines and its 24 h summary (the shared loader). */
function machinesPageLoadAccessAudits() {
  return machineLoadAccessAudits(_machinesPageState.machines, function (id) {
    return machinesPageJson(machinesPageUrl('/api/hub-bridge/audit', machineAuditQuery(id))).then(function (r) { return r.ok ? r.data : null; });
  }, _machinesPageState.accessAudit, _machinesPageState.accessAuditSummary);
}

/** Re-read trust + grants + audit and repaint (after any action, and on both WS frames). */
function machinesPageRefreshAccess() {
  var panel = (typeof document !== 'undefined' && document) ? document.getElementById('machines-panel') : null;
  if (!panel || typeof fetch !== 'function') return Promise.resolve(false);
  return Promise.all([
    machinesPageJson(machinesPageUrl('/api/hub-bridge/trust')),
    machinesPageJson(machinesPageUrl('/api/hub-bridge/grants')),
  ]).then(function (results) {
    machinesPageApplyAccess(results[0], results[1]);
    return machinesPageLoadAccessAudits();
  }).then(function () {
    renderMachinesPage();
    return true;
  }).catch(function () {
    // REPORT: a transport fault is not a silent success; the page keeps its last honest paint.
    machinesPageToast(machinesPagePlain('hub_bridge_unavailable'), 'hub_bridge_unavailable');
    return false;
  });
}

// ── the trust select + the page switch ───────────────────────────────────────────────
function machinesPageTrustAllHtml() {
  return machineTrustAllHtml(_machinesPageState.access, MACHINES_PAGE_ACCESS_OPTS);
}

function machinesPageTrustSelectHtml(instanceId) {
  return machineTrustSelectHtml(instanceId, _machinesPageState.access, MACHINES_PAGE_ACCESS_OPTS);
}

/** PUT one machine's row. The server validates the value; a refusal is shown, never swallowed. */
function machinesPageTrustChange(instanceId, value, select) {
  var id = String(instanceId || '');
  var body = hubBridgeTrustBody(id, value);
  return machinesPageJson(machinesPageUrl('/api/hub-bridge/trust'), { method: 'PUT', body: body })
    .then(function (result) {
      if (!result.ok) {
        machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't save that access setting — try again"));
        if (select) {
          // Put the control back where the server still says it is (the last honest policy).
          select.value = machinesPageTrustValueFor(id);
        }
        return false;
      }
      machinesPageToast('');
      return machinesPageRefreshAccess();
    })
    .catch(function (error) {
      // REPORT: an unreachable hub must not look like a saved policy.
      machinesPageToast((error && error.message) || 'trust_write_failed');
      return false;
    });
}

/** The page switch writes the trust file DEFAULT ('always' on, 'ask' off). */
function machinesPageTrustAll(on) {
  return machinesPageJson(machinesPageUrl('/api/hub-bridge/trust'), { method: 'PUT', body: hubBridgeTrustAllBody(on) })
    .then(function (result) {
      if (!result.ok) {
        machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't save that access setting — try again"));
        return false;
      }
      machinesPageToast('');
      return machinesPageRefreshAccess();
    })
    .catch(function (error) {
      machinesPageToast(machinesPagePlain((error && error.message) || 'trust_write_failed', "Couldn't save that access setting — try again"));
      return false;
    });
}

// ── the Access block ───────────────────────────────────────────────────────────────────────
function machinesPageAccessBlockHtml(machine) {
  var m = machine || {};
  var id = String(m.instanceId || '');
  if (!id) return '';
  var block = machineAccessBlockHtml(id, {
    trust: _machinesPageState.access,
    grants: machinesPageGrantsFor(id),
    pending: machinesPagePendingFor(id),
    audit: Array.isArray(_machinesPageState.accessAudit[id]) ? _machinesPageState.accessAudit[id] : [],
    auditSummary: _machinesPageState.accessAuditSummary[id],
    now: machinesPageNow(),
  }, MACHINES_PAGE_ACCESS_OPTS); return hubBridgeCardAccessHtml(m, block, hubBridgeOwnerAsks(), mEsc);   // "What <m> may do on this box" + "Waiting on <m>"
}

// ── the three writes ────────────────────────────────────────────────────────────────────
/** The row's own machine/session/tier is what is granted — never the card's id; a remote ask row resolves in the merged owner-ask view. */
function machinesPagePendingRow(pendingId) {
  var key = String(pendingId || '');
  if (!key) return null;
  return _machinesPageState.accessPendingIndex[key] || _machinesPageBanners[key] || hubBridgeOwnerAskRow(key) || null;
}

/** Answer the ask: POST the grant its own tier names, in the scope and for the duration it names. */
function machinesPageAccessAllow(instanceId, pendingId, grant) {
  var row = machinesPagePendingRow(pendingId);
  if (!row) {
    machinesPageToast(machinesPagePlain('pending_not_found'), 'pending_not_found');
    return Promise.resolve(false);
  }
  var call = hubBridgeAnswerCall(row, instanceId, grant);
  return machinesPageJson(machinesPageUrl(call[0]), call[1]).then(function (result) {
    if (!result.ok) {
      machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't grant access — try again"), machinesPageServerError(result.data, result.status));
      return false;
    }
    machinesPageToast('');
    delete _machinesPageBanners[String(pendingId)];
    machinesPagePaintHubBridgeBanners();
    return machinesPageRefreshAccess();
  }).catch(function (error) {
    machinesPageToast(machinesPagePlain((error && error.message) || 'grant_failed', "Couldn't grant access — try again"), (error && error.message) || 'grant_failed');
    return false;
  });
}

function machinesPageAccessDeny(pendingId) {
  var key = String(pendingId || '');
  if (!key) return Promise.resolve(false);
  var call = hubBridgeDenyCall(key, _machinesPageState.selfInstanceId); return machinesPageJson(machinesPageUrl(call[0]), call[1])
    .then(function (result) {
      if (!result.ok) {
        machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't deny that request — try again"), machinesPageServerError(result.data, result.status));
        return false;
      }
      machinesPageToast('');
      delete _machinesPageBanners[key];
      machinesPagePaintHubBridgeBanners();
      return machinesPageRefreshAccess();
    })
    .catch(function (error) {
      machinesPageToast(machinesPagePlain((error && error.message) || 'deny_failed', "Couldn't deny that request — try again"), (error && error.message) || 'deny_failed');
      return false;
    });
}

/** DELETE with the (machine, session, tier) triple — the server drops that tier and everything below it. */
function machinesPageAccessRevoke(instanceId, callerSessionId, tier) {
  return machinesPageJson(machinesPageUrl('/api/hub-bridge/grants'), {
    method: 'DELETE',
    body: hubBridgeRevokeBody(instanceId, callerSessionId, tier),
  }).then(function (result) {
    if (!result.ok) {
      machinesPageToast(machinesPageServerPlain(result.data, result.status, "Couldn't revoke access — try again"));
      return false;
    }
    machinesPageToast('');
    return machinesPageRefreshAccess();
  }).catch(function (error) {
    machinesPageToast(machinesPagePlain((error && error.message) || 'revoke_failed', "Couldn't revoke access — try again"));
    return false;
  });
}

// ── The pane overlay an open ask paints 
// Absolute in the session's .term-container — never a toolbar / tab-strip row (that crushed the tabs).
/** The banner's markup is the shared one (js/machine-pool-shared.js), so the phone says the same thing. */
function hubBridgePendingBannerHtml(row) {
  return hubBridgeBannerHtml(row, MACHINES_PAGE_ACCESS_OPTS);
}

function machinesPageBannerAllow(pendingId, grant) {
  return machinesPageAccessAllow('', pendingId, grant);
}

function machinesPageBannerDeny(pendingId) {
  return machinesPageAccessDeny(pendingId);
}

/** Is this session one the page shows? (the banner belongs to a mirror row the user can see) */
function machinesPageSessionShown(sessionId) {
  var sid = String(sessionId || '');
  if (!sid) return false;
  if (typeof state === 'undefined' || !state || !state.sessions) return false;
  var sessions = state.sessions;
  if (sessions && typeof sessions.has === 'function') return sessions.has(sid);
  if (Array.isArray(sessions)) return sessions.some(function (row) { return String((row && row.id) || '') === sid; });
  return false;
}

/** The pane the asking session's banner overlays: its own .term-container, wherever its toolbar is. */
function machinesPageBannerHostFor(sessionId) {
  var sid = String(sessionId || '');
  if (!sid) return null;
  if (typeof document === 'undefined' || !document || typeof document.querySelector !== 'function') return null;
  var escaped = (typeof window !== 'undefined' && window.CSS && typeof CSS.escape === 'function')
    ? CSS.escape(sid)
    : sid.replace(/["\\]/g, '\\$&');
  return document.querySelector('.term-container[data-session-id="' + escaped + '"]');
}

/**
 * Repaint every banner: one per shown session with an open ask, removed for every session whose ask
 * was answered or cleared. Idempotent — safe to call from the seed, a frame, or after an action.
 */
function machinesPagePaintHubBridgeBanners() {
  if (typeof document === 'undefined' || !document) return 0;
  var bySession = Object.create(null);
  Object.keys(_machinesPageBanners).forEach(function (id) {
    var row = _machinesPageBanners[id];
    var sid = row && row.callerSessionId ? String(row.callerSessionId) : '';
    if (!sid || !machinesPageSessionShown(sid)) return;
    if (!bySession[sid]) bySession[sid] = row;
  });
  var painted = 0;
  Object.keys(bySession).forEach(function (sid) {
    var host = machinesPageBannerHostFor(sid);
    if (!host) return;
    var node = (typeof host.querySelector === 'function') ? host.querySelector(':scope > .hub-bridge-banner') : null;
    if (!node) {
      if (typeof document.createElement !== 'function') return;
      node = document.createElement('div');
      node.className = 'hub-bridge-banner';
      node.dataset.sessionId = sid;
      node.setAttribute('role', 'alert');
      if (typeof host.appendChild === 'function') host.appendChild(node);
    }
    node.innerHTML = hubBridgePendingBannerHtml(bySession[sid]);
    painted += 1;
  });
  // Drop the banners whose ask is gone (or whose session the page no longer shows).
  if (typeof document.querySelectorAll === 'function') {
    var nodes = document.querySelectorAll('.hub-bridge-banner');
    for (var i = 0; i < (nodes ? nodes.length : 0); i += 1) {
      var banner = nodes[i];
      var bannerId = String((banner.dataset && banner.dataset.sessionId) || '');
      if (bySession[bannerId]) continue;
      if (banner.parentNode && typeof banner.parentNode.removeChild === 'function') banner.parentNode.removeChild(banner);
    }
  }
  return painted;
}

/** A `hub-bridge-pending` frame paints the banner on the session it names. */
function onHubBridgePending(frame) {
  var row = frame && frame.pending;
  if (!row || !row.id) return false;
  _machinesPageBanners[String(row.id)] = row;
  machinesPagePaintHubBridgeBanners();
  if (machinesPagePanelOpen()) machinesPageRefreshAccess();
  return true;
}

/** A `hub-bridge-pending-cleared` frame hides every banner it names. */
function onHubBridgePendingCleared(frame) {
  var ids = (frame && Array.isArray(frame.ids)) ? frame.ids : [];
  if (!ids.length) return false;
  for (var i = 0; i < ids.length; i += 1) delete _machinesPageBanners[String(ids[i] || '')];
  machinesPagePaintHubBridgeBanners();
  if (machinesPagePanelOpen()) machinesPageRefreshAccess();
  return true;
}

function machinesPagePanelOpen() {
  if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return false;
  var panel = document.getElementById('machines-panel');
  return !!(panel && panel.style && panel.style.display !== 'none');
}

// ── the delegated wiring (one pair of listeners for every render) ─────────────────────────────────
// The shared builders mark every control with `data-hub-bridge-*` instead of an inline handler, so a
// card repaint, the toolbar banner and the audit repaint all keep working without rebinding. Capture
// phase, so a control inside a card never also opens the card.
function machinesPageAccessBind(doc) {
  var target = doc || ((typeof document !== 'undefined') ? document : null);
  if (!target || typeof target.addEventListener !== 'function') return false;
  if (target.__ctmMachinesAccessBound) return false;
  target.__ctmMachinesAccessBound = true;
  target.addEventListener('change', function (event) {
    var node = (event.target && typeof event.target.closest === 'function')
      ? event.target.closest(HUB_BRIDGE_TRUST_HOOK) : null;
    if (!node || typeof node.getAttribute !== 'function') return;
    if (node.hasAttribute && node.hasAttribute('data-hub-bridge-trust-all')) {
      machinesPageTrustAll(!!event.target.checked);
      return;
    }
    machinesPageTrustChange(node.getAttribute('data-hub-bridge-trust'), event.target.value, event.target);
  }, true);
  target.addEventListener('click', function (event) {
    var node = (event.target && typeof event.target.closest === 'function')
      ? event.target.closest(HUB_BRIDGE_ACTION_HOOK) : null;
    if (!node || typeof node.getAttribute !== 'function') return;
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    var action = node.getAttribute('data-hub-bridge');
    if (action === 'allow') machinesPageBannerAllow(node.getAttribute('data-pending-id'), node.getAttribute('data-grant'));
    else if (action === 'deny') machinesPageBannerDeny(node.getAttribute('data-pending-id'));
    else if (action === 'revoke') {
      machinesPageAccessRevoke(node.getAttribute('data-machine-id'), node.getAttribute('data-session-id'), node.getAttribute('data-tier'));
    }
  }, true);
  machineAuditBind(target, { request: function (p, init) { return machinesPageJson(machinesPageUrl(p), init); }, onCleared: machinesPageRefreshAccess });
  return true;
}

/** One entry for both hub-bridge frames (public/js/ws/live-dispatch.js calls this). */
function machinesPageHubBridgeOnFrame(msg) {
  var type = String((msg && msg.type) || '');
  if (type === 'hub-bridge-pending') return onHubBridgePending(msg);
  if (type === 'hub-bridge-pending-cleared') return onHubBridgePendingCleared(msg);
  return false;
}

// The live WS dispatcher (js/ws/live-dispatch.js) hands both frames here; it is loaded after this
// file, so the assignment is the contract between them and not a load-order accident.
if (typeof globalThis !== 'undefined' && globalThis) {
  globalThis.CtmHubBridgeAccess = { onFrame: machinesPageHubBridgeOnFrame };
}

/** On page load, seed the banners from the hub's own list of open asks. */
function machinesPageSeedHubBridgeBanners() {
  // A slice without a transport (a unit realm) simply seeds nothing; the page always has fetch.
  if (typeof fetch !== 'function') return Promise.resolve(false);
  return machinesPageJson(machinesPageUrl('/api/hub-bridge/grants')).then(function (result) {
    if (!result.ok) return false;
    var pending = (result.data && Array.isArray(result.data.pending)) ? result.data.pending : [];
    _machinesPageBanners = Object.create(null);
    for (var i = 0; i < pending.length; i += 1) {
      var row = pending[i];
      if (row && row.id) _machinesPageBanners[String(row.id)] = row;
    }
    machinesPagePaintHubBridgeBanners();
    return true;
  }).catch(function () {
    // HANDLE: a hub that cannot be read seeds nothing; the next frame or page load tries again.
    return false;
  });
}

// The page-load seed: run it now when the document is already parsed, else on DOMContentLoaded.
if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
  var _machinesPageSeedBanners = function () {
    try {
      machinesPageAccessBind();
      machinesPageSeedHubBridgeBanners();
    } catch {
      // expected: a slice realm with no transport seeds nothing; the page always has fetch.
    }
  };
  if (String(document.readyState || '') === 'loading') {
    document.addEventListener('DOMContentLoaded', _machinesPageSeedBanners);
  } else {
    _machinesPageSeedBanners();
  }
}
