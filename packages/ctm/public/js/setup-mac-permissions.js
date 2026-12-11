'use strict';

// The Setup -> "Mac
// permissions" tab -- the one place the owner turns on (and is reminded about) the macOS grants Memda
// needs, plus the first-run nudge that opens it.
//
// It is its own asset because public/js/setup.js and public/index.html are both at their file-size
// freeze (the split-file idiom this codebase already uses: setup-egress.js, setup-repo-trust-card.js,
// setup-private-services-*.js). index.html loads it right after /js/setup.js, so `SETUP` exists here
// and its first init has not run yet; the module hooks SETUP.init itself, and is a classic script that
// publishes `window.MacPermissions`, requireable from Node for its logic tests.
//
// WHAT IT RENDERS. One row per registry row the server marked `required`, with an "Optional" group for
// the rest (notifications). Each row shows its status chip, the sentence that says what it unlocks,
// and the actions that row supports ("Open Full Disk Access" for fda; "Ask macOS" + "Open settings" for
// the requestable ones; "Open settings" for notifications). A dismissable loss notice sits at the top.
//
// SAFETY. Every server string is written with textContent / createTextNode -- never innerHTML -- so a
// path, a label or an error message can never become markup. No alert() anywhere: an "Ask macOS" refusal
// is shown inline on the row. The only side effects are the GET snapshot polls, the two POST routes the
// server owns, and localStorage for the two "once per browser" flags.
//
// The owner's rule honoured here: every warning is dismissable, and nothing appears without the owner
// asking -- the tab polls only while it is visible and only for rows that are not granted yet, and stops
// after ten minutes.
//
// SHAPE. The whole module is one IIFE. Inside it the per-area work lives in small factories
// (createRequests / createRenderers / createPoller / createLifecycle) that share one mutable state object
// and are stitched together by createApi; the file's function-length ratchet counts each factory's own
// lines, so this keeps every function well under the 200-line limit.

(function exposeMacPermissions() {
  const SECTION_ID = 'setup-section-macperms';
  const TAB_ID = 'setup-tab-macperms';
  const POLL_INTERVAL_MS = 2000;
  const POLL_MAX_MS = 10 * 60 * 1000;
  const AUTOOPEN_KEY = 'ctm_mac_perm_autoopen_v1';
  const DISMISS_KEY = 'ctm_mac_perm_loss_dismissed_v1';
  // The launcher-switch card's own per-browser dismissal flag (separate from the loss dialogs).
  const LAUNCHER_DISMISS_KEY = 'ctm_mac_perm_launcher_dismissed_v1';

  // The ONE frozen copy object a string test reads. Every user-facing literal the tab shows
  // lives here; nothing below hand-builds one of these sentences. `<label>`-style templates use {…}
  // placeholders so the same object can be asserted verbatim.
  const MAC_PERMISSIONS_COPY = Object.freeze({
    tabLabel: 'Mac permissions',
    headerBundle: 'Memda runs as Memda in System Settings. Turn on only the rows below; each one says what it unlocks. Nothing here changes on its own \u2014 you stay in control.',
    headerPath: 'Memda currently appears in System Settings as the program shown below. Turn on only the rows below; each one says what it unlocks. Nothing here changes on its own \u2014 you stay in control.',
    identityFormat: '{clientId} \u00b7 {teamId} \u00b7 {path}',
    localTeamId: 'local',
    tier3Note: 'This copy of Memda is signed locally; after a Memda shell update you may be asked once more.',
    // A GRANTED row on a machine whose snapshot reports a live MDM enrolment was
    // granted by that device-management profile, not by a switch the owner flipped — so the row says so
    // instead of implying there is a switch to turn off.
    mdmGrantedNote: 'Granted by a device-management profile — it does not appear as a switch in System Settings.',
    rows: Object.freeze({
      fda: 'Lets Memda read your Messages history and sessions on Dropbox or network drives. macOS has no \'Allow\' button for this one: open the list, then switch Memda on. If Memda isn\'t in the list, add it with the steps below.',
      screen: 'Lets the Cmd-Shift-S screenshot capture your screen. Click Allow when macOS asks; if you said no before, switch Memda on in Screen & System Audio Recording.',
      automation_messages: 'Lets Memda send and relay iMessages through the Messages app.',
      calendars: 'Lets Memda read your calendar and create events and reminders.',
      automation_calendar: 'Lets Memda read your calendar and create events and reminders.',
      automation_reminders: 'Lets Memda read your calendar and create events and reminders.',
      notifications: 'Lets Memda show alerts (for example when Messages access is lost).',
    }),
    legacy: 'These older entries are from earlier installs (they all say \'node\'). They no longer do anything for Memda; you can switch them off or remove them with \'\u2212\'.',
    done: 'All set. If a permission is ever lost (for example after a macOS update), Memda will tell you here.',
    optionalHeading: 'Optional',
    status: Object.freeze({
      granted: 'On',
      off: 'Off',
      unavailable: 'Not checkable yet',
      unknown: 'Unknown',
    }),
    unavailableTooltip: 'This check needs the Memda app helper, which ships with the Memda.app update.',
    copied: 'Copied',
    copyFallback: 'Press ⌘C to copy',
    fdaAddLabel: 'Add this program to Full Disk Access:',
    fdaSteps: Object.freeze([
      'Click + under the list.',
      'Press ⌘⇧G, paste the path, press Return.',
      'Turn it on.',
    ]),
    openFailed: 'System Settings did not open. Open it yourself: System Settings → Privacy & Security → Full Disk Access.',
    legacySummary: 'Older ‘node’ entries you can remove ({count})',
    // The label above the lost-row list inside the single loss notice.
    lossRowsLabel: 'Affected:',
    // The "switch this Mac to Memda.app" card. Shown only while the snapshot carries a
    // launcherSwitch (darwin + a non-bundle identity); Dismiss is remembered per browser.
    launcherSwitchTitle: "Make macOS show 'Memda' instead of 'node'",
    launcherSwitchBody: 'Run this once to install the Memda app; macOS then lists Memda in System Settings instead of node.',
    launcherSwitchWarning: 'This restarts Memda, and you will turn each permission on once more for Memda.',
    buttons: Object.freeze({
      openFda: 'Open Full Disk Access',
      ask: 'Ask macOS',
      openSettings: 'Open settings',
      dismiss: 'Dismiss',
      copyPath: 'Copy path',
      reveal: 'Show in Finder',
      copyCommand: 'Copy',
    }),
    loss: Object.freeze({
      revoked_or_reset: '{label} for Memda was turned off.',
      identity_changed: 'Memda\'s signature changed, so macOS treats it as new. Turn Memda on again in {label}.',
      cutover: 'Memda now appears as Memda in System Settings. Turn it on once in Full Disk Access; the old \'node\' entries can be removed.',
    }),
  });

  function _global(w) {
    if (w && w.document) return w;
    if (typeof window !== 'undefined' && window.document) return window;
    return null;
  }

  /** Fallback tab switch when SETUP.showTab is absent (a bare harness): show only `target`'s section. */
  function _showOnlySection(win, target) {
    const panel = win.document.getElementById('setup-panel');
    if (!panel) return;
    panel.querySelectorAll('.setup-section').forEach((p) => { p.style.display = p.id === 'setup-section-' + target ? '' : 'none'; });
    panel.querySelectorAll('.setup-tab').forEach((t) => { t.classList.toggle('active', t.dataset.tab === target); });
  }

  // --- requests: the GET snapshot poll and the two POST routes (stateless) --------------------------

  function createRequests() {
    // The token rides the same script-scope `state` index.html uses for /api/capabilities, falling back
    // to the test/harness `_ctmState`.
    function _token(w) {
      try {
        if (typeof state !== 'undefined' && state && typeof state.token === 'string') return state.token;
      } catch { /* expected: `state` is a script-scope binding in index.html, absent in a bare harness */ }
      try {
        const s = w && w._ctmState;
        if (s && typeof s.token === 'string') return s.token;
      } catch { /* expected: an unreadable state object just means no token */ }
      return '';
    }

    function _withToken(w, path) {
      const token = _token(w);
      if (!token) return path;
      return path + (path.indexOf('?') === -1 ? '?' : '&') + 'token=' + encodeURIComponent(token);
    }

    async function _getJson(w, path) {
      const response = await w.fetch(_withToken(w, path), { headers: { accept: 'application/json' } });
      const body = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, body };
    }

    async function _post(w, path) {
      const response = await w.fetch(_withToken(w, path), { method: 'POST', headers: { accept: 'application/json' } });
      const body = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, body };
    }

    async function fetchSnapshot(w, id) {
      const path = id ? `/api/permissions?id=${encodeURIComponent(id)}` : '/api/permissions';
      try {
        const result = await _getJson(w, path);
        return result.ok ? result.body : null;
      } catch {
        return null; // expected: an offline page leaves the tab in its unknown state, never a throw
      }
    }

    /** POST the pane-open for a permission. Returns the server body (or an error envelope). */
    async function openPermission(w, id) {
      try {
        const result = await _post(w, `/api/permissions/${encodeURIComponent(id)}/open`);
        if (!result.body || typeof result.body !== 'object') return { ok: false, error: 'open_failed' };
        return result.body;
      } catch (error) {
        return { ok: false, error: (error && error.message) || 'open_failed' }; // expected: an offline open is shown inline
      }
    }

    /** Ask the helper to request a permission. Returns the server body (or an error envelope). */
    async function requestPermission(w, id) {
      try {
        const result = await _post(w, `/api/permissions/${encodeURIComponent(id)}/request`);
        if (!result.body || typeof result.body !== 'object') return { ok: false, error: 'request_failed' };
        return result.body;
      } catch (error) {
        return { ok: false, error: (error && error.message) || 'request_failed' }; // expected: an offline request is shown inline
      }
    }

    /** Reveal the FDA target in Finder (secondary action). Returns the server body (or an envelope). */
    async function revealPermission(w, id) {
      try {
        const result = await _post(w, `/api/permissions/${encodeURIComponent(id)}/reveal`);
        if (!result.body || typeof result.body !== 'object') return { ok: false, error: 'reveal_failed' };
        return result.body;
      } catch (error) {
        return { ok: false, error: (error && error.message) || 'reveal_failed' }; // expected: an offline reveal is shown inline
      }
    }

    return { fetchSnapshot, openPermission, requestPermission, revealPermission };
  }

  // --- rendering: the tab/section markup, the rows, the loss notices and the header ------------------

  function createRenderers(requests, state) {
    function el(doc, tag, className, text) {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    // A completed row action restarts the poll. `state.afterAction` is wired by createApi
    // once the poller exists (the renderers are built first), so it is read lazily here.
    function _afterAction(w) {
      try {
        if (state && typeof state.afterAction === 'function') state.afterAction(w);
      } catch { /* expected: a restart failure never breaks the action's own result */ }
    }

    function _identityFor(w) {
      const snap = state && state.lastSnapshot;
      return (snap && snap.identity) || {};
    }

    // Whether THIS box's snapshot reports a live MDM enrolment (`host.mdm.enrolled`).
    // Read lazily from the last snapshot so refreshRow (a poll rebuild with no snapshot argument) shows
    // the same granted-by-profile note the first render did.
    function _mdmEnrolled(w) {
      const snap = state && state.lastSnapshot;
      return !!(snap && snap.host && snap.host.mdm && snap.host.mdm.enrolled === true);
    }

    // The per-row action plan. The registry's `canRequest` is the gate for the ask; fda and
    // notifications never show it (fda has no Allow button, notifications has no request verb).
    function _actionPlan(id) {
      if (id === 'fda') return { open: true, openLabel: MAC_PERMISSIONS_COPY.buttons.openFda, ask: false };
      if (id === 'notifications') return { open: true, openLabel: MAC_PERMISSIONS_COPY.buttons.openSettings, ask: false };
      return { open: true, openLabel: MAC_PERMISSIONS_COPY.buttons.openSettings, ask: true };
    }

    function statusChipText(status) {
      if (status === 'granted') return MAC_PERMISSIONS_COPY.status.granted;
      if (status === 'denied' || status === 'not_determined') return MAC_PERMISSIONS_COPY.status.off;
      if (status === 'unavailable') return MAC_PERMISSIONS_COPY.status.unavailable;
      return MAC_PERMISSIONS_COPY.status.unknown;
    }

    function rowDescription(id) {
      return MAC_PERMISSIONS_COPY.rows[id] || '';
    }

    // A `path` identity is the program the owner added by path, so it prints that path ONCE with no
    // `· local ·` team text (macOS shows no bundle identity in that case). A `bundle` identity keeps the
    // existing `{clientId} · {teamId} · {path}` line.
    function identityLine(identity) {
      const value = identity || {};
      if (value.kind === 'path') return String(value.path || value.clientId || '');
      const teamId = value.teamId ? String(value.teamId) : MAC_PERMISSIONS_COPY.localTeamId;
      return MAC_PERMISSIONS_COPY.identityFormat
        .replace('{clientId}', String(value.clientId || ''))
        .replace('{teamId}', teamId)
        .replace('{path}', String(value.path || ''));
    }

    function lossText(loss, label) {
      const cause = loss && loss.cause;
      const name = label || (loss && loss.permissionId) || '';
      const template = MAC_PERMISSIONS_COPY.loss[cause];
      if (!template) return '';
      return template.replace('{label}', String(name));
    }

    function _readDismissed(w) {
      try {
        const raw = w.localStorage.getItem(DISMISS_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((key) => typeof key === 'string') : [];
      } catch {
        return []; // expected: privacy mode or malformed JSON reads as "nothing dismissed"
      }
    }

    function _writeDismissed(w, keys) {
      try { w.localStorage.setItem(DISMISS_KEY, JSON.stringify(keys)); }
      catch { /* expected: privacy mode may deny localStorage writes */ }
    }

    function dismissLoss(w, dismissKey) {
      if (!dismissKey) return;
      const keys = _readDismissed(w);
      if (!keys.includes(dismissKey)) keys.push(dismissKey);
      _writeDismissed(w, keys);
    }

    function isLossDismissed(w, dismissKey) {
      return _readDismissed(w).includes(dismissKey);
    }

    // The launcher-switch card's per-browser dismissal, in its own key so it never collides
    // with the loss dialogs. Both reads and writes are wrapped: a privacy-mode localStorage just
    // reads as "not dismissed" (and the write is dropped), never a throw.
    function _readLauncherDismissed(w) {
      try { return w.localStorage.getItem(LAUNCHER_DISMISS_KEY) === '1'; }
      catch { return false; /* expected: privacy mode reads as "not dismissed" */ }
    }

    function _writeLauncherDismissed(w) {
      try { w.localStorage.setItem(LAUNCHER_DISMISS_KEY, '1'); }
      catch { /* expected: privacy mode may deny localStorage writes */ }
    }

    function _statusClass(status) {
      if (status === 'granted') return 'mac-perm-status mac-perm-status-on';
      if (status === 'denied' || status === 'not_determined') return 'mac-perm-status mac-perm-status-off';
      return 'mac-perm-status mac-perm-status-unknown';
    }

    function _buildStatusChip(doc, row) {
      const chip = el(doc, 'span', _statusClass(row.status), statusChipText(row.status));
      chip.setAttribute('data-perm-status', String(row.status || 'unknown'));
      if (row.status === 'unavailable') chip.title = MAC_PERMISSIONS_COPY.unavailableTooltip;
      return chip;
    }

    /** The grant identity path shown in the FDA row: a program path, or a bundle path. */
    function _fdaPath(identity) {
      const value = identity || {};
      return String(value.path || value.clientId || '');
    }

    /**
     * The FDA row's secondary controls. "Copy path" and "Show in Finder" flank the path the owner
     * must add; the three ⌘⇧G steps appear only for a `path` identity (a bundle is already in the list, so
     * it shows the path with no steps).
     */
    function _appendFdaSecondary(w, actionRow, node, actions, identity) {
      const doc = w.document;
      const copy = el(doc, 'button', 'setup-btn setup-btn-secondary mac-perm-copy', MAC_PERMISSIONS_COPY.buttons.copyPath);
      copy.type = 'button';
      copy.setAttribute('data-perm-action', 'copy');
      copy.addEventListener('click', () => _onCopy(w, node));
      actions.appendChild(copy);

      const reveal = el(doc, 'button', 'setup-btn setup-btn-secondary mac-perm-reveal', MAC_PERMISSIONS_COPY.buttons.reveal);
      reveal.type = 'button';
      reveal.setAttribute('data-perm-action', 'reveal');
      reveal.addEventListener('click', () => _onReveal(w, actionRow.id, node));
      actions.appendChild(reveal);

      actions.appendChild(el(doc, 'p', 'mac-perm-fda-add', MAC_PERMISSIONS_COPY.fdaAddLabel));
      const code = el(doc, 'code', 'mac-perm-path', _fdaPath(identity));
      code.setAttribute('data-perm-path', '');
      actions.appendChild(code);

      if ((identity || {}).kind === 'path') {
        const steps = el(doc, 'ol', 'mac-perm-steps');
        for (const step of MAC_PERMISSIONS_COPY.fdaSteps) steps.appendChild(el(doc, 'li', null, step));
        actions.appendChild(steps);
      }
    }

    /** One permission row. `rowEl.dataset.permId` is the anchor the poll updates in place. `opts.mdmEnrolled`
     *  Adds the granted-by-a-device-management-profile note to a granted row. */
    function buildRow(w, row, identity, opts) {
      const doc = w.document;
      const o = opts && typeof opts === 'object' ? opts : {};
      const node = el(doc, 'div', 'mac-perm-row');
      node.setAttribute('data-perm-id', String(row.id || ''));
      const head = el(doc, 'div', 'mac-perm-row-head');
      head.appendChild(el(doc, 'span', 'mac-perm-row-label', String(row.label || row.id || '')));
      head.appendChild(_buildStatusChip(doc, row));
      node.appendChild(head);
      const description = rowDescription(row.id) || String(row.unlocks || '');
      if (description) node.appendChild(el(doc, 'p', 'mac-perm-row-desc', description));
      // A granted row on an MDM-managed box was granted by the profile, not by a switch.
      if (row.status === 'granted' && o.mdmEnrolled === true) {
        const note = el(doc, 'p', 'mac-perm-row-desc', MAC_PERMISSIONS_COPY.mdmGrantedNote);
        note.setAttribute('data-perm-mdm-note', '');
        node.appendChild(note);
      }
      node.appendChild(_buildActions(w, row, node, identity));
      return node;
    }

    function _buildActions(w, row, node, identity) {
      const doc = w.document;
      const actions = el(doc, 'div', 'mac-perm-actions');
      const plan = _actionPlan(row.id);
      const status = row.status;
      if (plan.ask && row.canRequest === true && status !== 'unavailable') {
        const ask = el(doc, 'button', 'setup-btn setup-btn-secondary mac-perm-ask', MAC_PERMISSIONS_COPY.buttons.ask);
        ask.type = 'button';
        ask.setAttribute('data-perm-action', 'request');
        ask.addEventListener('click', () => _onAsk(w, row.id, node));
        actions.appendChild(ask);
      }
      if (plan.open) {
        // For fda the open control is the row's PRIMARY action; every other row keeps the
        // secondary "Open settings" it had.
        const openClass = row.id === 'fda' ? 'setup-btn setup-btn-primary mac-perm-open' : 'setup-btn setup-btn-secondary mac-perm-open';
        const open = el(doc, 'button', openClass, plan.openLabel);
        open.type = 'button';
        open.setAttribute('data-perm-action', 'open');
        open.addEventListener('click', () => _onOpen(w, row.id, node));
        actions.appendChild(open);
      }
      if (row.id === 'fda' && status !== 'granted') _appendFdaSecondary(w, row, node, actions, identity);
      const inline = el(doc, 'span', 'mac-perm-inline', '');
      inline.setAttribute('data-perm-inline', '');
      inline.style.display = 'none';
      actions.appendChild(inline);
      return actions;
    }

    function _setInline(node, text) {
      const inline = node && node.querySelector('[data-perm-inline]');
      if (!inline) return;
      inline.textContent = text || '';
      inline.style.display = text ? 'inline' : 'none';
    }

    // A pane that will not open is never silent. The server's own `error` (when it has one) wins;
    // the failure body `{ok:false, opened, failed}` has none, so the built-in hint is shown.
    async function _onOpen(w, id, node) {
      _setInline(node, '');
      const result = await requests.openPermission(w, id);
      if (result && result.ok === false) _setInline(node, String(result.error || MAC_PERMISSIONS_COPY.openFailed));
      _afterAction(w);
    }

    async function _onAsk(w, id, node) {
      _setInline(node, '');
      const result = await requests.requestPermission(w, id);
      if (!result || result.ok !== true) _setInline(node, String((result && result.error) || 'Could not ask macOS.'));
      _afterAction(w);
    }

    /** `navigator.clipboard.writeText`, falling back to selecting the <code> and a ⌘C hint. */
    async function _copyText(w, node, code) {
      const text = code ? String(code.textContent || '') : '';
      _setInline(node, '');
      try {
        if (w.navigator && w.navigator.clipboard && typeof w.navigator.clipboard.writeText === 'function') {
          await w.navigator.clipboard.writeText(text);
          _setInline(node, MAC_PERMISSIONS_COPY.copied);
          return;
        }
      } catch { /* expected: a denied clipboard falls through to the manual ⌘C hint */ }
      _selectText(w, code);
      _setInline(node, MAC_PERMISSIONS_COPY.copyFallback);
    }

    function _onCopy(w, node) {
      return _copyText(w, node, node && node.querySelector('[data-perm-path]'));
    }

    // Copy the launcher-switch command. Same clipboard/⌘C behaviour as the path copy, but the
    // text is the card's own `<code>`.
    function _onLauncherCopy(w, node) {
      return _copyText(w, node, node && node.querySelector('[data-perm-launcher-command]'));
    }

    /** Remember the dismissal per browser and remove the card. It never runs the command. */
    function _onLauncherDismiss(w, node) {
      _writeLauncherDismissed(w);
      if (node && typeof node.remove === 'function') node.remove();
    }

    /**
     * The "Make macOS show 'Memda'" card. Built only from a snapshot's `launcherSwitch`
     * (darwin + a non-bundle identity). Its only controls copy the command and dismiss the card — it
     * never executes the command.
     */
    function buildLauncherCard(w, launcherSwitch) {
      const doc = w.document;
      const card = el(doc, 'div', 'mac-perm-launcher');
      card.setAttribute('data-perm-launcher', '');

      const head = el(doc, 'div', 'mac-perm-launcher-head');
      head.appendChild(el(doc, 'span', 'mac-perm-launcher-title', MAC_PERMISSIONS_COPY.launcherSwitchTitle));
      const dismiss = el(doc, 'button', 'setup-btn setup-btn-secondary mac-perm-launcher-dismiss', MAC_PERMISSIONS_COPY.buttons.dismiss);
      dismiss.type = 'button';
      dismiss.setAttribute('data-perm-action', 'launcher-dismiss');
      dismiss.addEventListener('click', () => _onLauncherDismiss(w, card));
      head.appendChild(dismiss);
      card.appendChild(head);

      card.appendChild(el(doc, 'p', 'mac-perm-launcher-body', MAC_PERMISSIONS_COPY.launcherSwitchBody));

      const cmdRow = el(doc, 'div', 'mac-perm-launcher-cmd');
      const code = el(doc, 'code', 'mac-perm-launcher-command', String((launcherSwitch && launcherSwitch.command) || ''));
      code.setAttribute('data-perm-launcher-command', '');
      cmdRow.appendChild(code);
      const copy = el(doc, 'button', 'setup-btn setup-btn-secondary mac-perm-launcher-copy', MAC_PERMISSIONS_COPY.buttons.copyCommand);
      copy.type = 'button';
      copy.setAttribute('data-perm-action', 'launcher-copy');
      copy.addEventListener('click', () => _onLauncherCopy(w, card));
      cmdRow.appendChild(copy);
      card.appendChild(cmdRow);

      card.appendChild(el(doc, 'p', 'mac-perm-launcher-warning', MAC_PERMISSIONS_COPY.launcherSwitchWarning));

      const inline = el(doc, 'span', 'mac-perm-inline', '');
      inline.setAttribute('data-perm-inline', '');
      inline.style.display = 'none';
      card.appendChild(inline);
      return card;
    }

    /** Select the <code> contents so the owner can press ⌘C (the no-clipboard fallback). */
    function _selectText(w, node) {
      if (!node || !w.getSelection || !w.document.createRange) return;
      try {
        const range = w.document.createRange();
        range.selectNodeContents(node);
        const selection = w.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      } catch { /* expected: a harness without a selection API just shows the ⌘C hint */ }
    }

    /** Secondary action: ask the server to reveal the FDA target in Finder. */
    async function _onReveal(w, id, node) {
      _setInline(node, '');
      const result = await requests.revealPermission(w, id);
      if (result && result.ok === false) _setInline(node, String(result.error || 'Could not show it in Finder.'));
      _afterAction(w);
    }

    /**
     * The distinct loss sentences for a set of banner losses, in snapshot order, de-duplicated. The
     * `cutover` template carries no {label}, so N cutover losses collapse to one sentence here instead
     * of painting N identical notices (the regression this fixes).
     */
    function _distinctLossTexts(losses, snapshot) {
      const seen = new Set();
      const out = [];
      for (const loss of losses) {
        const label = _labelForRow(snapshot, loss && loss.permissionId) || (loss && loss.permissionId) || '';
        const line = lossText(loss, label);
        if (!line || seen.has(line)) continue;
        seen.add(line);
        out.push(line);
      }
      return out;
    }

    /** The lost rows' labels (falling back to the permission id), in snapshot order, de-duplicated. */
    function _distinctLossLabels(losses, snapshot) {
      const seen = new Set();
      const out = [];
      for (const loss of losses) {
        const label = _labelForRow(snapshot, loss && loss.permissionId) || (loss && loss.permissionId) || '';
        if (!label || seen.has(label)) continue;
        seen.add(label);
        out.push(label);
      }
      return out;
    }

    /**
     * AT MOST ONE notice for the undismissed banner losses. Its text is each distinct sentence once,
     * and it lists every lost row by label. `data-perm-loss` carries every dismissKey the notice
     * shows; Dismiss forgets them all, so a later loss with a NEW dismissKey shows a notice again.
     */
    function _buildLossNotice(w, losses, snapshot) {
      const doc = w.document;
      const notice = el(doc, 'div', 'mac-perm-loss');
      const keys = [];
      for (const loss of losses) {
        const key = loss && loss.dismissKey ? String(loss.dismissKey) : '';
        if (key && !keys.includes(key)) keys.push(key);
      }
      notice.setAttribute('data-perm-loss', keys.join(' '));
      notice.appendChild(el(doc, 'p', 'mac-perm-loss-text', _distinctLossTexts(losses, snapshot).join(' ')));
      const labels = _distinctLossLabels(losses, snapshot);
      if (labels.length) {
        notice.appendChild(el(doc, 'span', null, MAC_PERMISSIONS_COPY.lossRowsLabel));
        const list = el(doc, 'ul', null);
        list.setAttribute('data-perm-loss-rows', '');
        for (const label of labels) list.appendChild(el(doc, 'li', null, label));
        notice.appendChild(list);
      }
      const dismiss = el(doc, 'button', 'setup-btn setup-btn-secondary mac-perm-loss-dismiss', MAC_PERMISSIONS_COPY.buttons.dismiss);
      dismiss.type = 'button';
      dismiss.addEventListener('click', () => {
        for (const key of keys) dismissLoss(w, key);
        notice.remove();
      });
      notice.appendChild(dismiss);
      return notice;
    }

    function _labelForRow(snapshot, permissionId) {
      const rows = (snapshot && Array.isArray(snapshot.rows)) ? snapshot.rows : [];
      const row = rows.find((r) => r && r.id === permissionId);
      return row && row.label ? row.label : '';
    }

    function _requiredRows(snapshot) {
      const rows = (snapshot && Array.isArray(snapshot.rows)) ? snapshot.rows : [];
      return rows.filter((row) => row && row.required === true);
    }

    function _optionalRows(snapshot) {
      const rows = (snapshot && Array.isArray(snapshot.rows)) ? snapshot.rows : [];
      return rows.filter((row) => row && row.required !== true);
    }

    function _allRequiredGranted(snapshot) {
      const required = _requiredRows(snapshot);
      return required.length > 0 && required.every((row) => row.status === 'granted');
    }

    /**
     * Create the tab button and its section on first mount, on darwin only. public/index.html is
     * size-frozen, so the markup is built here instead of shipped in the page ("on non-darwin nothing
     * is created"). Idempotent: a second mount finds the nodes by id and only re-reads them. The click
     * is bound HERE because setup.js#initSetupTabs() binds once, at init, over the tabs that exist then,
     * and ours is created later -- so we bind it ourselves and mark it so initSetupTabs skips it.
     */
    function _ensureElements(win, onDarwin) {
      if (!onDarwin) return null;
      const doc = win.document;
      const panel = doc.getElementById('setup-panel');
      if (!panel) return null;

      let tab = doc.getElementById(TAB_ID);
      if (!tab) {
        const accessTab = panel.querySelector('.setup-tab[data-tab="access"]');
        tab = el(doc, 'button', 'setup-tab', MAC_PERMISSIONS_COPY.tabLabel);
        tab.id = TAB_ID;
        tab.setAttribute('data-tab', 'macperms');
        // The same inline style as the Access button, copied from its attribute.
        if (accessTab && accessTab.getAttribute('style')) tab.setAttribute('style', accessTab.getAttribute('style'));
        if (accessTab && accessTab.parentNode) accessTab.parentNode.insertBefore(tab, accessTab.nextSibling);
        else (panel.querySelector('.setup-tab-bar') || panel).appendChild(tab);
      }
      if (!tab.__macPermsClickBound) {
        tab.__macPermsClickBound = true;
        tab.addEventListener('click', () => {
          if (win.SETUP && typeof win.SETUP.showTab === 'function') win.SETUP.showTab('macperms');
          else _showOnlySection(win, 'macperms');
        });
      }
      tab.__setupTabBound = true;

      let section = doc.getElementById(SECTION_ID);
      if (!section) {
        section = el(doc, 'div', 'setup-section');
        section.id = SECTION_ID;
        section.style.display = 'none';
        const advanced = doc.getElementById('setup-section-advanced');
        if (advanced && advanced.parentNode) advanced.parentNode.insertBefore(section, advanced);
        else panel.appendChild(section);
      }
      return tab;
    }

    /** Render the whole tab from a snapshot. Pure-ish: builds DOM only (buttons own the side effects). */
    function render(w, snapshot) {
      const win = _global(w);
      if (!win || !snapshot) return null;
      const doc = win.document;
      const onDarwin = snapshot.platform === 'darwin';
      _ensureElements(win, onDarwin);
      const section = doc.getElementById(SECTION_ID);
      const tab = doc.getElementById(TAB_ID);
      if (tab) tab.style.display = onDarwin ? '' : 'none';
      if (!section) return snapshot;
      section.textContent = '';

      // Loss notices first (owner rule: every warning is dismissable). AT MOST ONE notice: all
      // undismissed banner-worthy losses share it, with each distinct sentence once and every lost
      // row listed -- so N identical `cutover` losses no longer paint N identical banners.
      const bannerLosses = (Array.isArray(snapshot.losses) ? snapshot.losses : []).filter((loss) => loss && loss.banner === true);
      const shownLosses = bannerLosses.filter((loss) => !isLossDismissed(win, loss.dismissKey));
      if (shownLosses.length) section.appendChild(_buildLossNotice(win, shownLosses, snapshot));

      const identity = snapshot.identity || {};
      section.appendChild(el(doc, 'p', 'mac-perm-header', identity.kind === 'path' ? MAC_PERMISSIONS_COPY.headerPath : MAC_PERMISSIONS_COPY.headerBundle));
      // A `path` identity is shown once, in the FDA row's `.mac-perm-path`; only a bundle identity
      // gets the separate `.mac-perm-identity` line under the header.
      if (identity.kind !== 'path' && (identity.clientId || identity.path)) {
        section.appendChild(el(doc, 'p', 'mac-perm-identity', identityLine(identity)));
      }
      if (snapshot.tier === 3) section.appendChild(el(doc, 'p', 'mac-perm-tier3', MAC_PERMISSIONS_COPY.tier3Note));

      // Offer the one-time switch to Memda.app while the server still reports a
      // non-bundle identity, unless the owner has already dismissed it in this browser.
      const launcherSwitch = snapshot.launcherSwitch;
      if (launcherSwitch && typeof launcherSwitch.command === 'string' && launcherSwitch.command && !_readLauncherDismissed(win)) {
        section.appendChild(buildLauncherCard(win, launcherSwitch));
      }

      const requiredGroup = el(doc, 'div', 'mac-perm-required');
      requiredGroup.setAttribute('data-perm-required', '');
      const mdmEnrolled = !!(snapshot.host && snapshot.host.mdm && snapshot.host.mdm.enrolled === true);
      for (const row of _requiredRows(snapshot)) requiredGroup.appendChild(buildRow(win, row, identity, { mdmEnrolled }));
      section.appendChild(requiredGroup);

      const optional = _optionalRows(snapshot);
      if (optional.length) {
        const details = el(doc, 'details', 'mac-perm-optional');
        details.setAttribute('data-perm-optional', '');
        details.appendChild(el(doc, 'summary', 'mac-perm-optional-heading', MAC_PERMISSIONS_COPY.optionalHeading));
        for (const row of optional) details.appendChild(buildRow(win, row, identity, { mdmEnrolled }));
        section.appendChild(details);
      }

      const legacy = Array.isArray(snapshot.legacyClients) ? snapshot.legacyClients.filter((p) => typeof p === 'string' && p) : [];
      if (legacy.length) {
        // The older 'node' entries collapse into a closed <details> whose summary carries the
        // count, below the Optional group.
        const block = el(doc, 'details', 'mac-perm-legacy');
        block.setAttribute('data-perm-legacy', '');
        block.appendChild(el(doc, 'summary', 'mac-perm-legacy-summary',
          MAC_PERMISSIONS_COPY.legacySummary.replace('{count}', String(legacy.length))));
        block.appendChild(el(doc, 'p', 'mac-perm-legacy-text', MAC_PERMISSIONS_COPY.legacy));
        const list = el(doc, 'div', 'mac-perm-legacy-list');
        for (const p of legacy) list.appendChild(el(doc, 'code', 'mac-perm-legacy-path', p));
        block.appendChild(list);
        section.appendChild(block);
      }

      if (_allRequiredGranted(snapshot)) section.appendChild(el(doc, 'p', 'mac-perm-done', MAC_PERMISSIONS_COPY.done));

      return snapshot;
    }

    function cssEscape(w, value) {
      const text = String(value || '');
      if (w.CSS && typeof w.CSS.escape === 'function') return w.CSS.escape(text);
      return text.replace(/["\\]/g, '\\$&');
    }

    async function refreshRow(w, row) {
      const win = _global(w);
      if (!win || !row) return;
      const old = win.document.querySelector(`#${SECTION_ID} [data-perm-id="${cssEscape(win, row.id)}"]`);
      if (!old) return;
      // Carry an inline message (a failed open/reveal, or "Copied") onto the rebuilt row: the poll
      // restarts right after an action, and rebuilding the row must not erase what the action just said.
      const previousInline = old.querySelector && old.querySelector('[data-perm-inline]');
      const carried = previousInline ? String(previousInline.textContent || '') : '';
      const next = buildRow(win, row, _identityFor(win), { mdmEnrolled: _mdmEnrolled(win) });
      if (carried) _setInline(next, carried);
      old.replaceWith(next);
    }

    return {
      render, buildRow, buildLauncherCard, refreshRow,
      statusChipText, identityLine, lossText, rowDescription,
      _requiredRows, _optionalRows, _allRequiredGranted,
    };
  }

  // --- polling: one setTimeout chain over the required rows that are not granted yet -----------------

  function createPoller(state, requests, renderers) {
    function _pollState() {
      const poll = state.poll;
      return {
        active: poll.active === true,
        startedAt: poll.startedAt,
        stoppedReason: poll.stoppedReason,
        restartReason: poll.restartReason,
        // The single-timer contract is checked through this API — a restart must never leave a
        // second live timer behind, and a tick in flight is counted so a re-entrant restart cannot stack one.
        timerArmed: poll.timer !== null,
        ticking: poll.ticking === true,
      };
    }

    function _pollMaxMs(w) {
      const override = w && Number(w.__macPermsPollMaxMs);
      return Number.isFinite(override) && override > 0 ? override : POLL_MAX_MS;
    }

    // The poll cadence, with a test-only override (window.__macPermsPollIntervalMs) so the e2e probe is
    // deterministic instead of racing the 2 s production cadence.
    function _pollIntervalMs(w) {
      const override = w && Number(w.__macPermsPollIntervalMs);
      return Number.isFinite(override) && override > 0 ? override : POLL_INTERVAL_MS;
    }

    function _clearPollTimer() {
      const poll = state.poll;
      if (poll.timer !== null) { clearTimeout(poll.timer); poll.timer = null; }
    }

    function stopPolling(reason) {
      const poll = state.poll;
      _clearPollTimer();
      if (poll.active) poll.stoppedReason = reason || 'stopped';
      poll.active = false;
      return _pollState();
    }

    function _pendingIds(snapshot) {
      return renderers._requiredRows(snapshot)
        .filter((row) => row.status !== 'granted')
        .map((row) => row.id);
    }

    function startPolling(w, snapshot) {
      const win = _global(w);
      const poll = state.poll;
      if (!win || !snapshot) return _pollState();
      const pendingIds = _pendingIds(snapshot);
      if (!pendingIds.length) return stopPolling('granted');
      if (poll.active) return _pollState();
      poll.active = true;
      poll.startedAt = Date.now();
      poll.stoppedReason = null;
      poll.pendingIds = pendingIds;
      poll.timer = null;
      poll.ticking = false;
      poll.restartReason = null;
      _scheduleTick(win);
      return _pollState();
    }

    /**
     * (re)start the poll after the tab becomes visible, after focus returns, or after a row
     * action completes. Exactly one timer exists — the current one is always cleared first — and the first
     * tick runs immediately (0 ms) so a grant the owner just flipped shows up at once.
     */
    function restart(w, reason) {
      const win = _global(w);
      const poll = state.poll;
      if (!win || !state.lastSnapshot) return _pollState();
      if (!_sectionVisible(win)) return _pollState();
      const pendingIds = _pendingIds(state.lastSnapshot);
      if (!pendingIds.length) return stopPolling('granted');
      _clearPollTimer();
      poll.active = true;
      poll.startedAt = Date.now();
      poll.stoppedReason = null;
      poll.pendingIds = pendingIds;
      poll.restartReason = reason || 'action';
      _scheduleTick(win, 0);
      return _pollState();
    }

    function _scheduleTick(win, delayMs) {
      const poll = state.poll;
      _clearPollTimer();
      const delay = Number.isFinite(delayMs) ? delayMs : _pollIntervalMs(win);
      poll.timer = setTimeout(() => { _pollTick(win).catch(() => { /* expected: a tick failure is retried on the next schedule */ }); }, delay);
    }

    async function _pollTick(win) {
      const poll = state.poll;
      if (!poll.active || poll.ticking) return; // Never two ticks in flight at once
      if (Date.now() - poll.startedAt >= _pollMaxMs(win)) { stopPolling('timeout'); return; }
      if (!_sectionVisible(win)) { stopPolling('hidden'); return; }
      poll.ticking = true;
      try {
        const grantedNow = [];
        for (const id of poll.pendingIds.slice()) {
          const snap = await requests.fetchSnapshot(win, id);
          if (!poll.active) return; // a stop mid-tick abandons the rest
          const row = snap && Array.isArray(snap.rows) ? snap.rows[0] : null;
          if (!row) continue;
          await renderers.refreshRow(win, row);
          if (row.status === 'granted') grantedNow.push(id);
        }
        poll.pendingIds = poll.pendingIds.filter((id) => !grantedNow.includes(id));
      } finally {
        poll.ticking = false;
      }
      if (!poll.active) return;
      if (!poll.pendingIds.length) { stopPolling('granted'); return; }
      _scheduleTick(win);
    }

    function _sectionVisible(win) {
      try {
        if (win.document.visibilityState && win.document.visibilityState !== 'visible') return false;
        const section = win.document.getElementById(SECTION_ID);
        if (!section) return false;
        if (section.style.display === 'none') return false;
        const panel = win.document.getElementById('setup-panel');
        if (panel && panel.style.display === 'none') return false;
        return true;
      } catch {
        return false; /* expected: an unreadable document means "not visible" */
      }
    }

    /** setup.js calls this on every tab switch: start on macperms, stop (reason 'hidden') on any other. */
    function onSetupTabChange(target, w) {
      const win = _global(w);
      if (!win) return;
      if (target === 'macperms') {
        if (state.lastSnapshot) startPolling(win, state.lastSnapshot);
      } else {
        stopPolling('hidden');
      }
    }

    return { startPolling, stopPolling, restart, onSetupTabChange, _pollState, _sectionVisible };
  }

  // --- lifecycle: mount, the panel opener and the first-run nudge -----------------------------------

  function createLifecycle(state, requests, renderers, poller) {
    function _visibilityListener(win) {
      return function onVisibilityChange() {
        // Hidden stops the poll; visible restarts it (immediately) so a permission the owner just
        // switched on in System Settings shows up the moment they come back.
        if (win.document.visibilityState === 'visible') poller.restart(win, 'visible');
        else poller.stopPolling('hidden');
      };
    }

    function _focusListener(win) {
      return function onFocus() { poller.restart(win, 'focus'); };
    }

    function _shouldAutoOpen(snapshot) {
      const required = renderers._requiredRows(snapshot);
      if (required.some((row) => row.status === 'denied' || row.status === 'not_determined')) return true;
      const losses = (Array.isArray(snapshot.losses) ? snapshot.losses : []).filter((loss) => loss && loss.banner === true);
      return losses.length > 0;
    }

    /** Fetch the snapshot and render. `autoOpen` runs the first-run nudge decision too. */
    async function mount(w, options) {
      const win = _global(w);
      if (!win) return null;
      const opts = options || {};
      const snapshot = await requests.fetchSnapshot(win);
      if (!snapshot) return null;
      state.lastSnapshot = snapshot;
      renderers.render(win, snapshot);
      if (opts.autoOpen) _maybeAutoOpen(win, snapshot).catch(() => { /* expected: the nudge never breaks the page */ });
      if (poller._sectionVisible(win)) poller.startPolling(win, snapshot);
      return snapshot;
    }

    /**
     * Open the Setup panel on the Mac permissions tab (other banners can link here). A `snapshot` may be
     * passed by a caller that already fetched one (the auto-open path) to avoid a second round trip.
     */
    async function openMacPermissions(w, snapshot) {
      const win = _global(w);
      if (!win) return false;
      let snap = snapshot || null;
      if (!snap) {
        snap = await requests.fetchSnapshot(win);
        if (!snap) return false; // no snapshot yet -> cannot tell the platform, so create nothing
        state.lastSnapshot = snap;
      }
      if (snap.platform !== 'darwin') return false; // there is no mac-permissions tab off darwin
      // Build the tab/section and fill the rows BEFORE switching to them -- the section must exist for the
      // switch to land on it -- then show the panel so the section is visible when the poll starts.
      renderers.render(win, snap);
      const panel = win.document.getElementById('setup-panel');
      if (panel) { panel.style.display = 'flex'; panel.classList.add('active'); }
      let opened = false;
      try {
        if (typeof win.showSetupPanel === 'function') { win.showSetupPanel({ tab: 'macperms' }); opened = true; }
      } catch { /* expected: showSetupPanel may be absent in a minimal harness */ }
      try {
        if (win.SETUP && typeof win.SETUP.showTab === 'function') { win.SETUP.showTab('macperms'); opened = true; }
        else { _showOnlySection(win, 'macperms'); opened = true; }
      } catch { /* expected: a page without the setup markup still returns true */ }
      renderers.render(win, snap); // (re)render now that the panel is visible, then poll
      if (poller._sectionVisible(win)) poller.startPolling(win, snap);
      return opened;
    }

    async function _maybeAutoOpen(win, snapshot) {
      if (snapshot.platform !== 'darwin') return;
      if (_shouldAutoOpen(snapshot)) await openMacPermissions(win, snapshot);
    }

    /**
     * First-run nudge (once per browser). Fetch once after boot; if a required row is denied /
     * not_determined, or there is an undismissed banner loss, open the Setup panel on the tab. Rows that
     * are only `unavailable`/`unknown` never auto-open it. The flag is written after the decision so the
     * nudge runs at most once per browser, whether or not it opened anything.
     */
    async function initAutoOpen(w) {
      const win = _global(w);
      if (!win) return false;
      try {
        if (win.localStorage.getItem(AUTOOPEN_KEY) === '1') return false;
      } catch { /* expected: privacy mode reads as "already ran" so we never nag */ return false; }
      let snapshot = null;
      try {
        snapshot = await requests.fetchSnapshot(win);
        if (!snapshot || snapshot.platform !== 'darwin') return false;
        state.lastSnapshot = snapshot;
        // Add the tab/section to the Setup tab bar now (still hidden); open the panel only if needed.
        renderers.render(win, snapshot);
        if (_shouldAutoOpen(snapshot)) await openMacPermissions(win, snapshot);
      } finally {
        try { win.localStorage.setItem(AUTOOPEN_KEY, '1'); } catch { /* expected: privacy mode may deny the write */ }
      }
      return !!snapshot;
    }

    /** Register the boot fetch + the visibility stop once. */
    function scheduleAutoOpen(w) {
      const win = _global(w);
      if (!win || !win.document || win.__macPermsAutoOpenScheduled) return false;
      win.__macPermsAutoOpenScheduled = true;
      const run = () => { initAutoOpen(win).catch(() => { /* expected: a failed boot fetch never breaks the page */ }); };
      try {
        win.document.addEventListener('visibilitychange', _visibilityListener(win));
        // Returning to the tab/window restarts the poll immediately.
        win.addEventListener('focus', _focusListener(win));
        if (win.document.readyState === 'loading') win.document.addEventListener('DOMContentLoaded', run);
        else run();
      } catch {
        return false; /* expected: a document without listeners simply skips the nudge */
      }
      return true;
    }

    /** Patch SETUP.init so opening Setup mounts/refreshes the tab (the setup-egress.js idiom). */
    function hookSetupInit(w) {
      const win = _global(w);
      const setup = win && win.SETUP;
      if (!setup || typeof setup.init !== 'function' || setup.init.macPermissionsHooked) return false;
      const baseInit = setup.init;
      function initWithMacPermissions() {
        const result = baseInit.apply(this, arguments);
        try { mount(win); } catch { /* expected: a page without the section markup still loads */ }
        return result;
      }
      initWithMacPermissions.macPermissionsHooked = true;
      setup.init = initWithMacPermissions;
      return true;
    }

    return { mount, openMacPermissions, initAutoOpen, scheduleAutoOpen, hookSetupInit };
  }

  // --- wiring ---------------------------------------------------------------------------------------

  function createApi() {
    const state = { poll: { active: false, startedAt: 0, stoppedReason: null, restartReason: null, timer: null, ticking: false, pendingIds: [] }, lastSnapshot: null };
    const requests = createRequests();
    const renderers = createRenderers(requests, state);
    const poller = createPoller(state, requests, renderers);
    const lifecycle = createLifecycle(state, requests, renderers, poller);
    // Every row action restarts the poll when it completes. The renderers are built before the
    // poller exists, so the hook is installed here on the shared state object.
    state.afterAction = (w) => poller.restart(w, 'action');
    return {
      MAC_PERMISSIONS_COPY, SECTION_ID, TAB_ID, POLL_INTERVAL_MS, POLL_MAX_MS, AUTOOPEN_KEY, DISMISS_KEY, LAUNCHER_DISMISS_KEY,
      render: renderers.render,
      mount: lifecycle.mount,
      buildRow: renderers.buildRow,
      buildLauncherCard: renderers.buildLauncherCard,
      refreshRow: renderers.refreshRow,
      statusChipText: renderers.statusChipText,
      identityLine: renderers.identityLine,
      lossText: renderers.lossText,
      rowDescription: renderers.rowDescription,
      fetchSnapshot: requests.fetchSnapshot,
      openPermission: requests.openPermission,
      requestPermission: requests.requestPermission,
      revealPermission: requests.revealPermission,
      openMacPermissions: lifecycle.openMacPermissions,
      initAutoOpen: lifecycle.initAutoOpen,
      scheduleAutoOpen: lifecycle.scheduleAutoOpen,
      hookSetupInit: lifecycle.hookSetupInit,
      startPolling: poller.startPolling,
      stopPolling: poller.stopPolling,
      restartPolling: poller.restart,
      onSetupTabChange: poller.onSetupTabChange,
      __pollState: poller._pollState,
    };
  }

  const api = createApi();
  const root = typeof globalThis !== 'undefined' ? globalThis : this;
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) {
    root.MacPermissions = api;
    // The two bare globals other surfaces link through (exposed on `window`).
    root.openMacPermissions = api.openMacPermissions;
    root.__macPermsPollState = api.__pollState;
  }
  // index.html loads this asset right after /js/setup.js, so SETUP exists here and its first init has
  // not run yet (the setup-egress.js idiom).
  if (root && root.SETUP) api.hookSetupInit(root);
  // First-run nudge: fetch once the dashboard has booted (guarded to run at most once per browser).
  if (root && root.document) api.scheduleAutoOpen(root);
})();
