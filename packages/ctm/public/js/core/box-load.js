//@provides: CtmBoxLoad
// The ONE
// client copy of "is that box overloaded, and what do we say about it". It exists because a worker
// ran ~40 CPU burners on a 20-core machine and a Queue Builder send to a session on that machine
// sat at "confirming..." for 10 minutes with no reason: the transport was fine, the machine's agents and
// PTYs were starved. This module names that cause.
//
//   verdict: `load1 / cores >= 2` from a host sample younger than 3 min (the Machines page stale
//       window); clears below 1.5 (the MAINLOOP_DESCHED_LOAD band) so a verdict cannot flicker.
//   Honest send: the sentence a parked submission shows, and the record flag the queue chip reads.
//   Visible alert: RETIRED -- the session list's "overloaded · N/C" chip and its tooltip are
//       gone. The module now only names the cause on a slow send.
//
// The invariant: WORDS ONLY. Nothing here refuses, delays or retries a send, touches a
// record's status/timers, or blocks a caller. Every read is fire-and-forget and every failure
// degrades to today's text -- an unreadable box is "unknown load", never an error surface.
//
// Dual mode, exactly like its js/core/* siblings: a classic script the page loads with a <script>
// tag (publishing `CtmBoxLoad` on the global object) and a CommonJS module the Node tests require.
// No bundler, no Node builtin, no DOM/timer/network work at load.
(function (root) {
  'use strict';

  var BOX_OVERLOADED_PER_CORE = 2;       // lib/perf-tracker.js _OVERSUBSCRIBED_LOAD_PER_CORE
  var BOX_OVERLOAD_CLEAR_PER_CORE = 1.5; // lib/perf-tracker.js MAINLOOP_DESCHED_LOAD
  var BOX_LOAD_STALE_MS = 180000;        // js/machine-pool-shared.js MACHINE_STATS_STALE_MS
  var BOX_LOAD_CACHE_MS = 60000;         // lib/host-stats.js samples once per 60 s: one GET per box per window

  // machineId -> { at, sample, promise, overloaded }. `overloaded` is the hysteresis state: the box's
  // own last verdict, so the clear threshold only applies to a box this page has already seen loaded.
  var boxes = new Map();

  function num(value, fallback) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function nowOf(deps) {
    if (!deps || typeof deps.now !== 'function') return Date.now();
    return num(deps.now(), Date.now());
  }

  function entryFor(machineId) {
    var entry = boxes.get(machineId);
    if (!entry) { entry = { at: null, sample: null, promise: null, overloaded: false }; boxes.set(machineId, entry); }
    return entry;
  }

  // The verdict for ONE host sample. `wasOverloaded` is this box's previous verdict, which is how
  // the 2 -> 1.5 hysteresis band is expressed without a second state store. A missing, malformed or
  // stale (> 3 min) sample is `null` -- unknown is never "overloaded", and never a clear either.
  function boxLoadVerdict(sample, now, wasOverloaded) {
    if (!sample || typeof sample !== 'object') return null;
    var at = num(sample.at, NaN);
    var current = num(now, Date.now());
    if (!Number.isFinite(at) || current - at > BOX_LOAD_STALE_MS) return null;
    var load1 = num(sample.load1, NaN);
    if (!Number.isFinite(load1) || load1 < 0) return null;
    var cores = Math.trunc(num(sample.cores, 0));
    if (!Number.isFinite(cores) || cores < 1) cores = 1;
    var loadPerCore = load1 / cores;
    var threshold = wasOverloaded === true ? BOX_OVERLOAD_CLEAR_PER_CORE : BOX_OVERLOADED_PER_CORE;
    return {
      overloaded: loadPerCore >= threshold,
      load1: load1,
      cores: cores,
      loadPerCore: loadPerCore,
      text: 'load ' + Math.round(load1) + ' on ' + cores + ' cores',
    };
  }

  // The verdict for a box whose sample is already cached, carrying the hysteresis forward. Never fetches.
  function verdictFor(machineId, sample, now) {
    var entry = entryFor(machineId);
    var verdict = boxLoadVerdict(sample, now, entry.overloaded);
    if (verdict) entry.overloaded = verdict.overloaded === true;
    return verdict;
  }

  function sampleUrl(machineId, deps) {
    var url = '/api/host/stats?latest=1&machine=' + encodeURIComponent(String(machineId));
    var token = deps && typeof deps.token === 'function' ? String(deps.token() || '') : '';
    return token ? url + '&token=' + encodeURIComponent(token) : url;
  }

  function request(deps, url) {
    var impl = deps && typeof deps.fetchImpl === 'function'
      ? deps.fetchImpl : (root && typeof root.fetch === 'function' ? root.fetch : null);
    if (!impl) return Promise.reject(new Error('fetch unavailable'));
    return impl(url, { credentials: 'same-origin', cache: 'no-store' });
  }

  function latestOf(body) {
    return body && typeof body === 'object' && body.latest ? body.latest : null;
  }

  // GET /api/host/stats?latest=1&machine=<id> -> the box's latest host sample | null, cached 60 s
  // per machine (the sampler's own cadence) and de-duplicated while in flight, so however many rows a
  // box has, it is read once per window. Never rejects: an unreadable box is cached as "no
  // sample" like any other answer, so a dead box cannot be polled harder than a live one.
  function fetchBoxLoad(machineId, deps) {
    var id = String(machineId || '');
    if (!id) return Promise.resolve(null);
    var at = nowOf(deps);
    var entry = entryFor(id);
    if (entry.at !== null && at - entry.at < BOX_LOAD_CACHE_MS) {
      return entry.promise || Promise.resolve(entry.sample);
    }
    entry.at = at;
    entry.promise = Promise.resolve()
      .then(function () { return request(deps, sampleUrl(id, deps)); })
      .then(function (res) {
        if (!res || typeof res.json !== 'function') return null;
        return Promise.resolve(res.json()).then(latestOf, function () {
          return null; // expected: a non-JSON answer is "no sample", exactly like a failed read
        });
      })
      .then(function (sample) {
        var resolved = sample || null;
        // Called for its hysteresis side effect only (it advances this box's `overloaded` state), so a
        // later decorateSubmission verdict applies the clear threshold to a box already seen loaded.
        verdictFor(id, resolved, at);
        entry.sample = resolved;
        entry.promise = null;
        return resolved;
      }, function () {
        // expected: a box that cannot be read is an unknown load, never an error surface
        entry.sample = null;
        entry.promise = null;
        return null;
      });
    return entry.promise;
  }

  // The honest sentence. '' for a calm or unknown box, so the caller keeps today's text verbatim.
  function boxOverloadMessage(boxName, verdict) {
    if (!verdict || verdict.overloaded !== true) return '';
    var name = String(boxName == null || boxName === '' ? 'That box' : boxName);
    return name + ' is overloaded (' + verdict.text + ') — delivery is slow. The prompt is kept and safe to retry.';
  }

  // Machine facts off either a `sessions`-frame row or a client session object -- the same fields
  // js/core/session-commands.js#machineChipPresentation reads ('' machine = local session).
  function sessionMachineFacts(row) {
    var meta = (row && row.meta) || row || {};
    return {
      machine: String(meta.machine || '').trim(),
      name: String(meta.machineName || meta.machine_name || '').trim(),
      self: meta.machineSelf === true || meta.machine_self === true,
    };
  }

  function pageRows() {
    var sessions = root && root._ctmState ? root._ctmState.sessions : null;
    if (!sessions) return [];
    if (Array.isArray(sessions)) return sessions;
    if (typeof sessions.values === 'function') {
      var rows = [];
      sessions.forEach(function (value) { rows.push(value); });
      return rows;
    }
    return [];
  }

  // Every dependency can be injected; the defaults read the running page. Only `now`, `fetchImpl`,
  // `token` (the ?token= convention js/app/machines-page.js uses) and `rows` (the session rows a
  // lookup resolves against) exist -- nothing else here touches the page.
  function normalizeDeps(deps) {
    deps = deps || {};
    return {
      now: typeof deps.now === 'function' ? deps.now : function () { return Date.now(); },
      token: typeof deps.token === 'function' ? deps.token
        : function () { return root && root._ctmState ? String(root._ctmState.token || '') : ''; },
      fetchImpl: typeof deps.fetchImpl === 'function' ? deps.fetchImpl : null,
      rows: typeof deps.rows === 'function' ? deps.rows : pageRows,
      ownedElsewhere: typeof deps.ownedElsewhere === 'function' ? deps.ownedElsewhere
        : function (session) {
          return typeof root._ctmSessionOwnedElsewhere === 'function' ? root._ctmSessionOwnedElsewhere(session) === true : false;
        },
    };
  }

  function findSession(deps, sessionId) {
    var rows = deps.rows() || [];
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      if (!row) continue;
      var id = String(row.sessionId || row.session_id || row.id || (row.meta && (row.meta.sessionId || row.meta.id)) || '');
      if (id && id === String(sessionId)) return row;
    }
    return null;
  }

  // The words for a submission parked at `unconfirmed` (and again at `needs_attention`)
  // for a session owned by ANOTHER machine whose box is overloaded. Resolves to
  // { message, boxOverloaded: {machine, name, load1, cores} } | null (local session, calm box, no
  // sample, unreadable page). The caller publishes it; this function never touches status, timers or
  // retransmits, and never rejects.
  function decorateSubmission(record, deps) {
    if (!record || !record.sessionId) return Promise.resolve(null);
    var resolved = normalizeDeps(deps);
    var session = findSession(resolved, record.sessionId);
    var facts = sessionMachineFacts(session);
    if (!facts.machine || facts.self) return Promise.resolve(null);
    if (resolved.ownedElsewhere(session) !== true) return Promise.resolve(null);
    return fetchBoxLoad(facts.machine, resolved).then(function (sample) {
      var verdict = verdictFor(facts.machine, sample, nowOf(resolved));
      if (!verdict || verdict.overloaded !== true) return null;
      repaintQueuePanel();
      var lib = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel : null;
      var name = facts.name || (lib ? lib.nameOf((session && session.meta) || session || {}, lib.ANOTHER) : 'another machine');
      return {
        message: boxOverloadMessage(name, verdict),
        boxOverloaded: { machine: facts.machine, name: name, load1: verdict.load1, cores: verdict.cores },
      };
    }, function () {
      return null; // expected: the honest-send wording is advisory; the send path keeps its own text
    });
  }

  // The queue item's chip text, or '' to keep today's "confirming...". The item's
  // submission id is READ (`_submissionClientMessageId`; qpItemClientMessageId MINTS one, so it is
  // never called here) and the manager's record is the one place the flag lives.
  function submissionChipText(item) {
    var id = String(item && item._submissionClientMessageId || '');
    if (!id) return '';
    var manager = root && root.CTMPromptSubmission;
    var records = manager && manager.records;
    var record = records && typeof records.get === 'function' ? records.get(id) : null;
    return record && record.boxOverloaded ? 'box overloaded' : '';
  }

  // The queue panel's item chip reads the record flag behind submissionChipText, so the words
  // only reach it on the panel's next render. One guarded repaint when the decoration lands keeps an
  // item that is stuck at "confirming..." from waiting for an unrelated render to say why. Decoration
  // only: a page without the panel is a no-op and a throwing renderer is not this module's failure.
  function repaintQueuePanel() {
    if (!root || typeof root.renderQpItems !== 'function') return false;
    try {
      root.renderQpItems.call(root);
      return true;
    } catch (_) {
      return false; // expected: the panel keeps its last render; the chip is fixed by the next one
    }
  }

  // Test seam: forget every cached sample and hysteresis state.
  function resetCache() {
    boxes.clear();
  }

  var api = {
    BOX_OVERLOADED_PER_CORE: BOX_OVERLOADED_PER_CORE,
    BOX_OVERLOAD_CLEAR_PER_CORE: BOX_OVERLOAD_CLEAR_PER_CORE,
    BOX_LOAD_STALE_MS: BOX_LOAD_STALE_MS,
    BOX_LOAD_CACHE_MS: BOX_LOAD_CACHE_MS,
    boxLoadVerdict: boxLoadVerdict,
    fetchBoxLoad: fetchBoxLoad,
    boxOverloadMessage: boxOverloadMessage,
    decorateSubmission: decorateSubmission,
    submissionChipText: submissionChipText,
    resetCache: resetCache,
  };

  // The global the page reads. `const CtmBoxLoad` is what client-globals-lint.js looks for as this
  // module's declaration of the name it @provides.
  const CtmBoxLoad = api;

  if (typeof module !== 'undefined' && module && module.exports) module.exports = CtmBoxLoad;
  if (root) root.CtmBoxLoad = CtmBoxLoad;
}(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this)));
