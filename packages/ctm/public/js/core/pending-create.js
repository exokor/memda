//@provides: PendingCreate
//@needs: toast, clearToastByKey, send, activateTab
//
// The incident: the New Session flow sent `create` with no id, so when the hub's
// 15 s phase-A wait expired and reported `machine_unreachable` "timeout" the client had no way to
// match the box's later, successful session to the click — the tab is activated only inside
// onCreated, and the orphaned success never opened one. This module owns the client half of the
// fix: the id the client mints and the pending entry that reconciles the click with whatever
// arrives later — a `created`, an `error`, the session appearing in a sessions list, or the TTL.
// Adoption from a list is deliberately restricted to entries whose `created` cannot be coming
// ('unconfirmed' / 'orphaned'): a list can race ahead of the `created` frame, and adopting a
// still-'pending' entry would activate its lazy stub and then let onCreated activate the id again.
//
// The incident added two outcomes the earlier design never had. A create whose `send()` returned false
// (the websocket was not open) never left the page — `notSent()` settles it at once with an error.
// A create that DID leave but gets no answer at all within ANSWER_DEADLINE_MS (30 s = push <=10 s +
// phase A 15 s + slack) stops claiming "Starting…" — `checkDeadlines()` turns its toast into a
// warning and its state to 'unanswered', and the entry is kept so a late answer still wins.
//
// It reads the global `state` object (public/index.html:3627) at CALL time only, and calls the
// page's toast / clearToastByKey / send / activateTab globals, so loading it right after
// 02-toast.js is enough. `_now` is the clock seam the unit tests pin.
var PendingCreate = (function buildCtmPendingCreate() {
  const TTL_MS = 600000;
  // The longest bounded wait before
  // the hub owes this click an answer is the bundle push (<=10 s) + phase A (15 s); 5 s of slack on
  // top. An entry still 'pending' at this point stops claiming "Starting..." and admits it may never
  // have left — it is KEPT, so a late `created` still opens the tab and a late `error` still clears it.
  const ANSWER_DEADLINE_MS = 30000;
  // id -> { id, machine, machineName, label, activeTabAtClick, clickedAt, acceptedAt, state }
  const entries = new Map();

  const createKey = (id) => 'create-pending:' + id;
  const readyKey = (id) => 'create-ready:' + id;
  const nowMs = () => Number(PendingCreate._now()) || 0;
  const machineClause = (entry) => (entry.machine ? ' on ' + entry.machineName : '');

  // A New Session create that
  // FOLLOWS a worktree job spends its click-to-send time waiting for that job. `_wtCreateWithProgress`
  // records the latest job here just before it resolves; the NEXT `begin()` on the same machine,
  // within WORKTREE_TTL_MS of the observed success, attaches the three numbers to its entry and
  // consumes the record (so it can never be reused). Anything else leaves them -1.
  const WORKTREE_TTL_MS = 60000;
  const NO_WORKTREE = { worktreeMs: -1, worktreeJobMs: -1, worktreeToSendMs: -1 };
  let worktree = null;

  /** The three worktree numbers for a create beginning at `beganAt` on `machine`, or null. */
  function takeWorktree(machine, beganAt) {
    const rec = worktree;
    worktree = null; // used once, matched or not
    if (!rec || rec.machine !== machine) return null;
    if (!(Math.abs(beganAt - rec.observedAt) <= WORKTREE_TTL_MS)) return null;
    const ms = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : -1);
    return {
      worktreeMs: ms(rec.observedAt - rec.startedAt),
      worktreeJobMs: ms(rec.jobMs),
      worktreeToSendMs: ms(beganAt - rec.observedAt),
    };
  }

  function showToast(type, text, key, duration) {
    if (typeof toast !== 'function') return;
    const opts = { type: type, key: key };
    if (duration) opts.duration = duration;
    toast(text, opts);
  }

  function clearPendingToast(id) {
    if (typeof clearToastByKey === 'function') clearToastByKey(createKey(id));
  }

  function settleTimings(entry, settledAt) {
    return {
      clickToAcceptedMs: entry.acceptedAt >= 0 ? Math.max(0, entry.acceptedAt - entry.clickedAt) : -1,
      clickToSettledMs: Math.max(0, settledAt - entry.clickedAt),
    };
  }

  const HEX = '0123456789abcdef';

  // RFC 4122 section 4.4: version 4 in the high nibble of byte 6, variant 10 in the top bits of byte 8.
  function formatUuidV4(bytes) {
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let out = '';
    for (let i = 0; i < 16; i += 1) {
      out += HEX[(bytes[i] >> 4) & 0x0f] + HEX[bytes[i] & 0x0f];
      if (i === 3 || i === 5 || i === 7 || i === 9) out += '-';
    }
    return out;
  }

  // One `client-diag` / `create-ready` row per settled entry. The server's
  // lib/client-diag-handler.js turns it into one `[create-client]` line.
  function emitDiag(entry, outcome) {
    if (typeof send !== 'function') return;
    const timings = settleTimings(entry, nowMs());
    send({
      type: 'client-diag',
      event: 'create-ready',
      id: entry.id,
      details: {
        machine: entry.machine,
        outcome: outcome,
        clickToAcceptedMs: timings.clickToAcceptedMs,
        clickToSettledMs: timings.clickToSettledMs,
        // -1 when this create followed no worktree job (the common case).
        worktreeMs: entry.worktreeMs,
        worktreeJobMs: entry.worktreeJobMs,
        worktreeToSendMs: entry.worktreeToSendMs,
      },
    });
  }

  function drop(id) {
    entries.delete(id);
  }

  return {
    TTL_MS: TTL_MS,
    ANSWER_DEADLINE_MS: ANSWER_DEADLINE_MS,
    // Test seam: the unit tests replace this with a fake clock. Nothing else may.
    _now: function () { return Date.now(); },

    /** The create id the client mints. `crypto.randomUUID` is SECURE-CONTEXT ONLY, so a hub
     *  opened over plain http on a LAN address has no such function — it falls back to
     *  `crypto.getRandomValues`, which is available in every context, and a sandbox with no crypto
     *  at all falls back to Math.random. Always the 36-char 8-4-4-4-12 lowercase v4 form. */
    newId: function () {
      const cryptoApi = (typeof crypto === 'object' && crypto) ? crypto : null;
      if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return String(cryptoApi.randomUUID());
      const bytes = new Array(16);
      if (cryptoApi && typeof cryptoApi.getRandomValues === 'function' && typeof Uint8Array === 'function') {
        const seed = new Uint8Array(16);
        cryptoApi.getRandomValues(seed);
        for (let i = 0; i < 16; i += 1) bytes[i] = seed[i];
      } else {
        for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
      }
      return formatUuidV4(bytes);
    },

    /** Called by _doCreate before send(). Shows toast(info) key 'create-pending:'+id,
     *  text "Starting <label> on <machineName>…" (or "Starting <label>…" for a local create),
     *  duration TTL_MS. */
    begin: function (opts) {
      const options = opts || {};
      const id = String(options.id || '');
      if (!id) return null;
      const machine = String(options.machine || '');
      const clickedAt = nowMs();
      // The wait on the worktree job this create followed, or the three -1 sentinels.
      const wt = takeWorktree(machine, clickedAt) || NO_WORKTREE;
      const entry = {
        id: id,
        machine: machine,
        machineName: String(options.machineName || (typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf({ instanceId: machine }, 'This Mac') : 'This Mac')),
        label: String(options.label || '').trim() || 'New session',
        activeTabAtClick: options.activeTabAtClick === undefined ? null : options.activeTabAtClick,
        clickedAt: clickedAt,
        acceptedAt: -1,
        state: 'pending',
        worktreeMs: wt.worktreeMs,
        worktreeJobMs: wt.worktreeJobMs,
        worktreeToSendMs: wt.worktreeToSendMs,
      };
      entries.set(id, entry);
      showToast('info', 'Starting ' + entry.label + machineClause(entry) + '…', createKey(id), TTL_MS);
      // One single-shot deadline per begin — no interval, no polling. The timer only
      // downgrades a still-'pending' entry's toast; settling normally during the 30 s is untouched.
      if (typeof setTimeout === 'function') {
        setTimeout(() => PendingCreate.checkDeadlines(), ANSWER_DEADLINE_MS);
      }
      return entry;
    },

    /** The caller's `send()` returned false — the websocket is not open, so the frame was
     *  dropped and no answer will ever come. `id` is the id `begin()` registered for THIS click: drop
     *  the entry, replace the "Starting…" toast with the truth under the same key, and return true.
     *  No diag frame: the socket is closed, so a diag would be dropped too. False for an unknown id
     *  (a page that loaded without this module, or a create already settled). */
    notSent: function (id) {
      const key = id === undefined || id === null ? '' : String(id);
      const entry = key ? entries.get(key) : null;
      if (!entry) return false;
      drop(key);
      // clearToastByKey FIRST: toast() rate-limits a keyed error/warning within 30 s of the key's
      // last show (02-toast.js:34-62), so the normal case — begin()'s info toast seconds ago — would
      // otherwise only swap that toast's text, keeping its info icon and its 600 s dismiss timer
      // instead of the 6 s an error toast gets. Clearing makes the error toast real, not a mutation.
      clearPendingToast(key);
      showToast('error', 'Not connected to CTM — ' + entry.label + ' was not started. Try again.', createKey(key));
      return true;
    },

    /** The caller's `send()` returned false: the socket was not OPEN, so the frame never left this
     * page (the tab was mid-reconnect 0.8 s after the hub restart). Keep the
     *  exact frame and send it from `flushUnsent` once the next socket has sent its client-info.
     *  Resending cannot double-launch: nothing was ever written to a socket. Returns false for an
     *  unknown id (the caller then has nothing to hold). */
    holdUnsent: function (msg) {
      const entry = msg ? entries.get(String(msg.id || '')) : null;
      if (!entry) return false;
      entry.state = 'unsent';
      entry.unsentMsg = msg;
      showToast('info', 'Reconnecting to CTM — ' + entry.label + ' will start as soon as it is back…', createKey(entry.id), TTL_MS);
      return true;
    },

    /** Called right after a new socket sent its client-info (public/index.html _sendClientBuildInfo):
     *  sends every held create on THAT socket, in click order, and re-arms its answer deadline. */
    flushUnsent: function (socket) {
      if (!socket || typeof socket.send !== 'function') return 0;
      let sent = 0;
      for (const entry of entries.values()) {
        if (entry.state !== 'unsent' || !entry.unsentMsg) continue;
        socket.send(JSON.stringify(entry.unsentMsg));
        entry.unsentMsg = null;
        entry.state = 'pending';
        entry.clickedAt = nowMs(); // the answer deadline counts from the real send
        showToast('info', 'Starting ' + entry.label + machineClause(entry) + '…', createKey(entry.id), TTL_MS);
        sent += 1;
      }
      if (sent && typeof setTimeout === 'function') setTimeout(() => PendingCreate.checkDeadlines(), ANSWER_DEADLINE_MS);
      return sent;
    },

    /** The answer deadline, scheduled once per `begin()` and also callable directly.
     *  Every entry still in state 'pending' with no answer after ANSWER_DEADLINE_MS turns its toast
     *  into a warning and emits one 'unanswered' diag. The entry is KEPT — a late `created` still
     *  activates it and a late `error` still clears it — so this is idempotent per entry: once the
     *  state is 'unanswered' the next tick skips it. A create still held 'unsent' at the deadline
     *  (no socket came back) is dropped with the "Not connected" error, so it can never start late. */
    checkDeadlines: function () {
      const now = nowMs();
      for (const entry of Array.from(entries.values())) {
        if (entry.state === 'unsent' && now - entry.clickedAt >= ANSWER_DEADLINE_MS) { PendingCreate.notSent(entry.id); continue; }
        if (entry.state !== 'pending') continue;
        if (now - entry.clickedAt < ANSWER_DEADLINE_MS) continue;
        entry.state = 'unanswered';
        showToast('warning',
          'No answer yet for ' + entry.label + machineClause(entry)
            + ' — it may not have been sent. Check Sessions before starting it again.',
          createKey(entry.id), TTL_MS);
        emitDiag(entry, 'unanswered');
      }
    },

    /** `public/js/app/worktrees-panel.js` calls this the moment its worktree job
     *  reports success, so the create it is about to send can report how long the click waited on
     *  that job. Only the latest call is kept; the next `begin()` on the same machine within
     *  WORKTREE_TTL_MS consumes it. Never throws — a malformed record degrades to -1s. */
    noteWorktree: function (record) {
      const r = record || {};
      const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
      worktree = {
        startedAt: num(r.startedAt, 0),
        observedAt: num(r.observedAt, nowMs()),
        jobMs: num(r.jobMs, -1),
        machine: String(r.machine || ''),
      };
      return worktree;
    },

    /** 'create-accepted' with a pending id: replaces the toast text with
     *  "Starting <label> on <machineName> (load <load1> on <cores> cores)…"; records acceptedAt.
     *  Returns true if pending. An 'unanswered' entry is treated exactly like 'pending' — an
     *  answer that arrives after the deadline is still the answer to this click. */
    accepted: function (msg) {
      const entry = msg ? entries.get(String(msg.id || '')) : null;
      if (!entry) return false;
      entry.state = 'accepted';
      if (entry.acceptedAt < 0) entry.acceptedAt = nowMs();
      const hasLoad = msg.load1 !== undefined && msg.load1 !== null && msg.cores !== undefined
        && msg.cores !== null && Number.isFinite(Number(msg.load1)) && Number.isFinite(Number(msg.cores));
      const loadClause = hasLoad ? ' (load ' + Number(msg.load1) + ' on ' + Number(msg.cores) + ' cores)' : '';
      showToast('info', 'Starting ' + entry.label + machineClause(entry) + loadClause + '…',
        createKey(entry.id), TTL_MS);
      return true;
    },

    /** 'created' with a pending id: clears toast + entry, emits diag outcome 'created'. Returns true
     *  if it was pending (or 'unanswered' — a create that answered late still opens its tab).
     *  Activation stays in onCreated, unchanged. */
    settleCreated: function (msg) {
      const id = msg ? String(msg.id || '') : '';
      const entry = id ? entries.get(id) : null;
      if (!entry) return false;
      drop(id);
      clearPendingToast(id);
      emitDiag(entry, 'created');
      return true;
    },

    /** 'error' with a pending id. code === 'machine_create_unconfirmed': toast(warning) key
     *  'create-pending:'+id, "<label> is still starting on <machineName>; it will open when ready",
     *  keeps the entry, returns true (caller skips the Machine error toast). Any other code: clears
     *  entry + pending toast, emits diag 'failed', returns false (caller's existing toast runs).
     *
     *  An id-less `machine_*` error naming a machine is the OLD hub's shape (its phase-A timeout
     *  carries no id, "new client, old hub"): every entry still waiting on that machine becomes
     *  'orphaned', which is what lets the next sessions list adopt it. Always returns false, so the
     *  caller's existing Machine error toast still runs. */
    settleError: function (msg) {
      const id = msg ? String(msg.id || '') : '';
      const entry = id ? entries.get(id) : null;
      if (entry) {
        if (msg.code === 'machine_create_unconfirmed') {
          entry.state = 'unconfirmed';
          showToast('warning',
            entry.label + ' is still starting' + machineClause(entry) + '; it will open when ready',
            createKey(id));
          return true;
        }
        drop(id);
        clearPendingToast(id);
        emitDiag(entry, 'failed');
        return false;
      }
      if (!id && msg && typeof msg.machine === 'string' && msg.machine !== ''
        && /^machine_/.test(String(msg.code || ''))) {
        for (const candidate of entries.values()) {
          // 'unanswered' is a waiting state exactly like 'pending'/'accepted' — an entry whose
          // deadline passed has not been given up on, so an id-less machine error still orphans it.
          if (candidate.machine === msg.machine
            && (candidate.state === 'pending' || candidate.state === 'accepted'
              || candidate.state === 'unanswered')) {
            candidate.state = 'orphaned';
          }
        }
      }
      return false;
    },

    /** Adopts only an entry whose `created` is known not to be coming — state 'unconfirmed'
     *  (machine_create_unconfirmed) or 'orphaned' (an id-less machine error). An entry that is still
     *  'pending'/'accepted'/'unanswered' is left alone even when the list already carries its id: the server can
     *  broadcast a sessions list BEFORE the `created` frame, and adopting it here would activate the
     *  lazy stub and then let onCreated activate the same id again.
     *
     *  For each adoptable id present in sessions: if state.activeTab === entry.activeTabAtClick →
     *  activateTab(id), else toast(info) "<label> is ready on <machineName>" key 'create-ready:'+id;
     *  clears entry, emits diag 'adopted'. Also drops entries older than TTL_MS (diag 'expired'). */
    adoptFromList: function (sessions) {
      const list = Array.isArray(sessions) ? sessions : [];
      const present = new Set();
      for (const row of list) {
        if (row && row.id !== undefined && row.id !== null && row.id !== '') present.add(String(row.id));
      }
      const settledAt = nowMs();
      const ttl = Number(PendingCreate.TTL_MS) || 0;
      for (const id of Array.from(entries.keys())) {
        const entry = entries.get(id);
        if (!entry) continue;
        if (present.has(id) && (entry.state === 'unconfirmed' || entry.state === 'orphaned')) {
          // Drop the entry BEFORE activating: activation happens once, ever, even if activateTab
          // synchronously provokes another sessions list.
          drop(id);
          clearPendingToast(id);
          const activeTab = (typeof state === 'object' && state) ? state.activeTab : undefined;
          if (activeTab === entry.activeTabAtClick) {
            if (typeof activateTab === 'function') activateTab(id);
          } else {
            showToast('info', entry.label + ' is ready on ' + entry.machineName, readyKey(id));
          }
          emitDiag(entry, 'adopted');
          continue;
        }
        // A 'pending'/'accepted'/'unanswered' entry is never adopted, so its TTL is the other way out.
        if (settledAt - entry.clickedAt > ttl) {
          // Dropped silently — the session, if any, is already a normal list row by now.
          drop(id);
          clearPendingToast(id);
          emitDiag(entry, 'expired');
        }
      }
    },
  };
})();
