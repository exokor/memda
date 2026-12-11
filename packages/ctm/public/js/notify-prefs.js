'use strict';

// Top-bar speaker button: two master switches for how CTM interrupts you.
//
//   sounds        — notification sounds (playNotificationSound in index.html)
//   notifications — the session-wait toast, browser Notifications and the
//                   document.title flash
//
// Prefs live in localStorage under `ctm.notifyPrefs.v1` as
// {"sounds":boolean,"notifications":boolean,"rev":number}; both switches
// default to true and a missing rev reads as 0. Every storage read/write is
// wrapped: a blocked, missing or corrupt store degrades to the defaults plus
// this tab's in-memory state, never to an exception out of this module.
// `soundsEnabled()` is `notifications && sounds`, so turning all notifications
// off also silences sounds.
//
// localStorage is only
// this tab's cache. The truth is the server setting `ui_notify_prefs`
// (SETTING_KEY, shared by every tab/browser of one CTM server). index.html
// writes through the page's global savePref (setPersist() overrides it); applyServer() is the single entry point
// for the boot hydrate and for the live ui-prefs-changed broadcast. Higher rev
// wins; a cache with a higher rev is written back to the server once.
//
// Loaded as a plain <script> by public/index.html before the modules that call
// it, and require()d directly by tests/notify-prefs.test.js — so loading this
// file must not touch document/window/localStorage. The DOM (button icon +
// popover) is bound on DOMContentLoaded and stays in this module; only the
// popover's CSS lives in public/css/app.css.
//
// Every call site guards with `typeof window.CtmNotifyPrefs`, so if this
// script fails to load they behave exactly as they did before.

(function (root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CtmNotifyPrefs = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  const PREFS_ITEM_NAME = 'ctm.notifyPrefs.v1';
  const SETTING_KEY = 'ui_notify_prefs';
  const DEFAULTS = Object.freeze({ sounds: true, notifications: true });
  const BUTTON_ID = 'topbar-notify-btn';
  const POPOVER_ID = 'notify-prefs-popover';

  // In-memory mirror, used whenever localStorage is unavailable (blocked,
  // sandboxed, private mode) so the switches still work for this tab.
  let memory = { sounds: DEFAULTS.sounds, notifications: DEFAULTS.notifications, rev: 0 };
  const listeners = [];
  let bound = false;
  // Injected by index.html once savePref exists: (value) => savePref(SETTING_KEY, value).
  let persistFn = null;

  function readStorage() {
    try {
      const ls = root && root.localStorage;
      return ls && typeof ls.getItem === 'function' && typeof ls.setItem === 'function' ? ls : null;
    } catch (_) {
      return null; /* expected: sandboxed/blocked storage access can throw */
    }
  }

  function pickBoolean(value, fallback) {
    return typeof value === 'boolean' ? value : fallback;
  }

  // An old cache written before this version has no rev; that counts as 0.
  function pickRev(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  }

  // The public prefs shape (what subscribers, set()'s return and the popover
  // see). `rev` is replication bookkeeping and never leaks into it.
  function prefView(value) {
    const source = value || read();
    return { sounds: !!source.sounds, notifications: !!source.notifications };
  }

  function defaultsSnapshot() {
    return { sounds: DEFAULTS.sounds, notifications: DEFAULTS.notifications, rev: 0 };
  }

  function read() {
    const ls = readStorage();
    if (!ls) return Object.assign({}, memory);
    let raw;
    try {
      raw = ls.getItem(PREFS_ITEM_NAME);
    } catch (_) {
      return Object.assign({}, memory); /* expected: a blocked store throws on read */
    }
    if (raw == null || raw === '') return defaultsSnapshot();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return defaultsSnapshot(); /* expected: corrupt JSON degrades to the defaults */
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaultsSnapshot();
    memory = {
      sounds: pickBoolean(parsed.sounds, DEFAULTS.sounds),
      notifications: pickBoolean(parsed.notifications, DEFAULTS.notifications),
      rev: pickRev(parsed.rev),
    };
    return Object.assign({}, memory);
  }

  function write(next) {
    memory = { sounds: !!next.sounds, notifications: !!next.notifications, rev: pickRev(next.rev) };
    const ls = readStorage();
    if (!ls) return;
    try {
      ls.setItem(PREFS_ITEM_NAME, JSON.stringify(memory));
    } catch (_) {
      /* expected: quota/blocked storage keeps this tab's prefs in memory only */
    }
  }

  // Push the value to the server-backed setting (the real owner of the pref).
  // Absent, this module is cache-only, exactly as before.
  function persist(value) {
    // The writer: an injected one (tests), else the page's global savePref (savePrefs adds the ui_
    // prefix) — public/index.html no longer injects it, so its file-size freeze holds.
    const writer = typeof persistFn === 'function' ? persistFn
      : (root && typeof root.savePref === 'function' ? (v) => root.savePref('notify_prefs', v) : null);
    if (!writer) return;
    writer({ sounds: !!value.sounds, notifications: !!value.notifications, rev: pickRev(value.rev) });
  }

  // This tab's cache wins: push it to the server. A cache at
  // rev 0 is ambiguous — an untouched default (nothing to migrate) or a real
  // click that a later write already outranked. Only a cache whose
  // switches DIFFER from the defaults is a choice worth migrating, and it gets
  // a real rev first: persisting several untouched tabs at rev 0 would leave
  // the rev-LWW reconciler with a permanent tie and the mute would never spread.
  function persistLocalCache(current) {
    const rev = pickRev(current.rev);
    if (rev === 0 && current.sounds === DEFAULTS.sounds && current.notifications === DEFAULTS.notifications) return;
    const local = { sounds: !!current.sounds, notifications: !!current.notifications, rev: rev === 0 ? Math.max(Date.now(), 1) : rev };
    if (local.rev !== rev) write(local);
    persist(local);
  }

  function emit(prefs) {
    const snapshot = prefView(prefs);
    for (const fn of listeners.slice()) {
      try {
        fn(snapshot);
      } catch (_) {
        /* expected: one broken subscriber must not break the pref write */
      }
    }
  }

  function notificationsEnabled() {
    return read().notifications;
  }

  // Sounds off OR all notifications off both mean silence.
  function soundsEnabled() {
    const prefs = read();
    return prefs.notifications && prefs.sounds;
  }

  function set(partial) {
    const current = read();
    const next = {
      sounds: pickBoolean(partial && partial.sounds, current.sounds),
      notifications: pickBoolean(partial && partial.notifications, current.notifications),
      // A browser clock that jumps backwards must not let a newer click lose.
      rev: Math.max(Date.now(), pickRev(current.rev) + 1),
    };
    write(next);
    persist(next);
    emit(next);
    render(next);
    return prefView(next);
  }

  // One entry point for the server value, from the boot hydrate
  // (loadPrefs) and from the live ui-prefs-changed broadcast
  // (applyRemotePrefs). Rules:
  //   valid and rev > local rev  → adopt it (cache + subscribers + popover);
  //   null (or undefined), or rev < local rev → this tab's cache is newer; push
  //     it once through persistLocalCache (which refuses untouched defaults);
  //   valid and rev === local rev → the server is the truth on a tie, so adopt
  //     when the switches differ and do nothing when they already match;
  //   invalid → nothing.
  function applyServer(value) {
    const current = read();
    if (value == null) {
      persistLocalCache(current);
      return;
    }
    const valid = typeof value === 'object' && !Array.isArray(value)
      && typeof value.sounds === 'boolean' && typeof value.notifications === 'boolean'
      && typeof value.rev === 'number' && Number.isFinite(value.rev) && value.rev >= 0;
    if (!valid) return;
    const localRev = pickRev(current.rev);
    if (value.rev < localRev) {
      persistLocalCache(current);
      return;
    }
    const sameSwitches = value.sounds === !!current.sounds && value.notifications === !!current.notifications;
    if (value.rev > localRev || !sameSwitches) {
      const adopted = { sounds: value.sounds, notifications: value.notifications, rev: value.rev };
      write(adopted);
      emit(adopted);
      render(adopted);
    }
  }

  function setPersist(fn) {
    persistFn = typeof fn === 'function' ? fn : null;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return function unsubscribe() {};
    listeners.push(fn);
    return function unsubscribe() {
      const index = listeners.indexOf(fn);
      if (index >= 0) listeners.splice(index, 1);
    };
  }

  // ---- DOM: the topbar button, its icon state and the popover ---------------

  function doc() {
    return (root && root.document) || null;
  }

  function button() {
    const d = doc();
    return d ? d.getElementById(BUTTON_ID) : null;
  }

  function popover() {
    const d = doc();
    return d ? d.getElementById(POPOVER_ID) : null;
  }

  function buildRow(d, spec) {
    const row = d.createElement('label');
    row.className = 'notify-prefs-row';
    row.setAttribute('for', spec.id);
    const input = d.createElement('input');
    input.type = 'checkbox';
    input.id = spec.id;
    const text = d.createElement('span');
    text.textContent = spec.label;
    row.appendChild(input);
    row.appendChild(text);
    input.addEventListener('change', function onRowChange() {
      const partial = {};
      partial[spec.key] = input.checked;
      set(partial);
    });
    return { row: row, input: input };
  }

  function ensurePopover(d) {
    let pop = popover();
    if (pop) return pop;
    pop = d.createElement('div');
    pop.id = POPOVER_ID;
    pop.className = 'notify-prefs-popover';
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Notification settings');
    pop._soundsRow = buildRow(d, { id: POPOVER_ID + '-sounds', key: 'sounds', label: 'Notification sounds' });
    pop._notifyRow = buildRow(d, { id: POPOVER_ID + '-notifications', key: 'notifications', label: 'Notifications' });
    pop.appendChild(pop._soundsRow.row);
    pop.appendChild(pop._notifyRow.row);
    d.body.appendChild(pop);
    return pop;
  }

  function iconStateLabel(prefs) {
    if (!prefs.notifications) return 'Notification settings: notifications off';
    return prefs.sounds ? 'Notification settings: sounds on' : 'Notification settings: sounds off';
  }

  function render(prefs) {
    const d = doc();
    if (!d) return;
    const state = prefs || read();
    const soundsOn = !!(state.notifications && state.sounds);
    const btn = button();
    if (btn) {
      btn.classList.toggle('is-muted', !soundsOn);
      btn.setAttribute('aria-label', iconStateLabel(state));
    }
    const pop = popover();
    if (pop && pop._soundsRow && pop._notifyRow) {
      // The stored sounds value is kept while notifications are off, but the row
      // reads unchecked-dimmed so the popover never claims a live sound state.
      pop._soundsRow.input.checked = soundsOn;
      pop._soundsRow.input.disabled = !state.notifications;
      pop._soundsRow.row.classList.toggle('is-disabled', !state.notifications);
      pop._notifyRow.input.checked = !!state.notifications;
    }
  }

  function positionPopover(pop, btn) {
    if (typeof btn.getBoundingClientRect !== 'function') return;
    const rect = btn.getBoundingClientRect();
    const viewWidth = Number(root && root.innerWidth) || 0;
    pop.style.top = Math.round(rect.bottom + 6) + 'px';
    pop.style.right = Math.max(8, Math.round(viewWidth - rect.right)) + 'px';
    pop.style.left = 'auto';
  }

  function openPopover() {
    const d = doc();
    const btn = button();
    if (!d || !btn) return;
    const pop = ensurePopover(d);
    render();
    pop.hidden = false;
    positionPopover(pop, btn);
    btn.setAttribute('aria-expanded', 'true');
  }

  function closePopover() {
    const pop = popover();
    if (pop) pop.hidden = true;
    const btn = button();
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function togglePopover() {
    const pop = popover();
    if (pop && !pop.hidden) closePopover();
    else openPopover();
  }

  function onDocumentClick(event) {
    const pop = popover();
    if (!pop || pop.hidden) return;
    const target = event.target;
    const btn = button();
    if (btn && (target === btn || btn.contains(target))) return;
    if (pop.contains(target)) return;
    closePopover();
  }

  function onDocumentKeydown(event) {
    if (!event || event.key !== 'Escape') return;
    const pop = popover();
    if (!pop || pop.hidden) return;
    closePopover();
    const btn = button();
    if (btn && typeof btn.focus === 'function') btn.focus();
  }

  // Another tab changed the pref: re-read it and repaint this tab.
  function onStorageEvent(event) {
    if (event && event.key && event.key !== PREFS_ITEM_NAME) return;
    const prefs = read();
    emit(prefs);
    render(prefs);
  }

  function onWindowResize() {
    const pop = popover();
    const btn = button();
    if (pop && !pop.hidden && btn) positionPopover(pop, btn);
  }

  function bindUi() {
    const d = doc();
    if (!d || bound) return;
    const btn = button();
    if (!btn) return;
    bound = true;
    ensurePopover(d);
    btn.addEventListener('click', function onButtonClick(event) {
      event.preventDefault();
      event.stopPropagation();
      togglePopover();
    });
    d.addEventListener('click', onDocumentClick);
    d.addEventListener('keydown', onDocumentKeydown);
    if (typeof root.addEventListener === 'function') {
      root.addEventListener('storage', onStorageEvent);
      root.addEventListener('resize', onWindowResize);
    }
    render();
  }

  function init() {
    try {
      bindUi();
    } catch (_) {
      /* expected: the topbar button is optional; a hostile DOM must not break the page */
    }
  }

  if (doc()) {
    if (doc().readyState === 'loading') doc().addEventListener('DOMContentLoaded', init);
    else init();
  }

  return {
    PREFS_ITEM_NAME: PREFS_ITEM_NAME,
    SETTING_KEY: SETTING_KEY,
    soundsEnabled: soundsEnabled,
    notificationsEnabled: notificationsEnabled,
    set: set,
    subscribe: subscribe,
    setPersist: setPersist,
    applyServer: applyServer,
  };
});
