(function initReviewTarget(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ReviewTarget = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildReviewTarget() {
  'use strict';

  // ONE client chokepoint for cross-box review routing. An open review holds exactly one
  // machine ('' = this hub); every review request is built by `url()` (or the reviews `api()`
  // wrapper, which calls `apiPath()`), so a raw review URL literal is a lint failure
  // (bin/review-machine-route-lint.js). Loaded before file-resolution-client.js + reviews.js
  // on desktop; the shared link modules reach it through window.ReviewTarget.

  function _win() {
    return typeof window !== 'undefined' ? window : null;
  }

  // The SAME machine facts the rest of the client renders (core/session-commands.js
  // sessionMachineFacts) — called when exposed globally, otherwise read `meta.machine` the
  // same way it does. Keeps the two from drifting.
  function _facts(row) {
    const w = _win();
    if (w && typeof w.sessionMachineFacts === 'function') return w.sessionMachineFacts(row);
    const meta = (row && row.meta) || row || {};
    return { machine: String(meta.machine || '').trim() };
  }

  // '' for a hub-local session or an unknown id; the box instance id for a mirror session.
  function forSession(sessionId) {
    const w = _win();
    const id = String(sessionId || '');
    if (!w || !id) return '';
    const state = w._ctmState || w.state || null;
    const sessions = state && state.sessions;
    const row = sessions && typeof sessions.get === 'function' ? sessions.get(id) : null;
    if (!row) return '';
    return String(_facts(row).machine || '').trim();
  }

  // Append `machine=<enc>` to a review path when machine is non-empty and the path has no
  // machine= param yet. Correct `?`/`&`; never adds it twice.
  function url(path, machine) {
    const p = String(path == null ? '' : path);
    const m = String(machine == null ? '' : machine).trim();
    if (!m || /([?&])machine=/.test(p)) return p;
    return p + (p.indexOf('?') >= 0 ? '&' : '?') + 'machine=' + encodeURIComponent(m);
  }

  // The full `/api…token=` path the reviews `api()` wrapper fetches: machine first, token last.
  function apiPath(path, machine, token) {
    const p = url(path, machine);
    return '/api' + p + (p.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token || '');
  }

  // The machine of the review currently open in the Review page (crState.machine), '' when none.
  function current() {
    const w = _win();
    const s = w && w.crState;
    return s && typeof s.machine === 'string' ? s.machine : '';
  }

  // The Review page's Computer filter is the SAME global the Recent list
  // and the Active Sessions header read (index.html currentActiveComputerFilter, published as
  // window.ctmActiveComputerFilter). null (All computers) and '' (Local) both mean THIS hub page —
  // its project list is hub-local, with no fleet merge of projects (the fleet source is sessions
  // only; out of scope here). A string is a box instance id.
  function filterMachine() {
    const w = _win();
    const f = w && typeof w.ctmActiveComputerFilter === 'function' ? w.ctmActiveComputerFilter() : null;
    return typeof f === 'string' ? f : '';
  }

  // The filter computer's NAME — the same label the Computers chip renders (active-session-groups.js
  // is a classic script, so its label builder is on window), so the Review hub header names the
  // machine exactly as the rest of the client does. '' for the hub (All/Local); the raw id when the
  // builder or the sessions map is not available (an older shell).
  function filterComputerName() {
    const w = _win();
    const m = filterMachine();
    if (!m) return '';
    const state = w && (w._ctmState || w.state);
    const sessions = state && state.sessions;
    if (w && typeof w.activeComputerGroupLabels === 'function' && sessions && typeof sessions.values === 'function') {
      const label = w.activeComputerGroupLabels(Array.from(sessions.values())).get(m);
      if (label) return String(label);
    }
    return typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf({ instanceId: m }, CTMMachineLabel.ANOTHER) : 'another machine';
  }

  // What the client says when the selected computer does not answer — never an empty
  // list for a failed box. 2xx -> '' (nothing to say). 404 / machine_unknown -> the pairing is
  // gone. Anything else (502 machine_unreachable, 503 peer_credential_missing, 0 / a fetch
  // timeout) -> unreachable. ONE copy for both shells, so desktop and phone cannot drift.
  function unavailableText(status, code, machineName) {
    const name = machineName || 'This computer';
    const s = Number(status) || 0;
    if (s >= 200 && s < 300) return '';
    if (s === 404 || code === 'machine_unknown') return name + ' is no longer paired.';
    return name + " is unreachable — its review projects can't be listed right now.";
  }

  // Desktop: the Review hub's tracked-projects failure copy. A failed box is NAMED (the
  // reviews api() attaches err.status / err.data.code); the hub's own failure keeps the earlier
  // copy. Lives here, not in reviews.js, because that file is at its line freeze.
  function projectListErrorText(err, machine, machineName) {
    const m = String(machine == null ? '' : machine);
    const fallback = 'Failed to load projects: ' + ((err && err.message) || 'Unknown error');
    if (!m) return fallback;
    return unavailableText(Number(err && err.status) || 0, err && err.data && err.data.code, machineName || m) || fallback;
  }

  // Desktop: the Review hub header's computer badge — '' for the hub (All/Local), the
  // computer's own label (the Computers chip's) when a box is selected, so the list on screen can
  // never be mistaken for this hub's own.
  function hubComputerHtml(machine) {
    const m = String(machine == null ? '' : machine);
    if (!m) return '';
    return '<span class="cr-hub-tagline" data-machine="' + _escAttr(m) + '" style="color:var(--fg)">· ' + _escAttr(filterComputerName() || m) + '</span>';
  }

  function _escAttr(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // Phone: the More → Review Computer picker's rows — the app's machine registry
  // (state.machines), named the way phoneMachineDisplayName names a row (displayName || url || id)
  // and marked the way phoneMachineCardView marks one, with TWO differences the review list needs:
  // every row is LISTED (a row that is not reachable stays visible, disabled, with its reason
  // appended to the label rather than omitted), and a row with no health verdict stays selectable
  // (an older hub's row is not known to be down; if it is, the named unavailable text above shows).
  function machineChoices(machines) {
    const out = [];
    for (const row of (Array.isArray(machines) ? machines : [])) {
      const id = String((row && row.instanceId) || '').trim();
      if (!id) continue;
      const name = String(typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(row, CTMMachineLabel.ANOTHER) : ((row && row.displayName) || 'another machine'));
      const health = String((row && row.health) || '').trim();
      const reason = !health || health === 'reachable' ? ''
        : health === 'unknown' ? 'health unknown — the box is not answering probes'
          : health === 'unhealthy' ? 'unhealthy — the box is up but its hub is degraded'
            : 'unreachable — the box is not answering probes';
      out.push({ id, name, health, reason, disabled: !!reason });
    }
    return out;
  }

  return { forSession, url, apiPath, current, filterMachine, filterComputerName, unavailableText, projectListErrorText, hubComputerHtml, machineChoices };
});
