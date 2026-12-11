// public/js/app/usage-limit-chip.js — the hub-level FLEET-WIDE usage-limit chip.
//
// Plain classic script, same globals as index.html's inline blob (`state`, `document`, `fetch`,
// `toast`); deliberately NOT strict mode, matching js/app/restart-banner.js.
//
// Shape: ONE `/api/machines` read per poll, then one `?machine=<instanceId>` episodes read per
// reachable box, each with its own short abort timeout — so a box that is down cannot stall the chip.
// It rides the EXISTING 20 s `pollServiceStatus()` cycle (public/index.html) and adds no timer of its
// own. A read still in flight makes the next call a no-op, so cycles never overlap.
//
// The normalized rows live on `window.CTMUsageLimit.state.episodes`; the AI Providers limits panel
// (public/js/app/models-tab/parts/03.js) renders from the same object, so no reader re-derives them.

var USAGE_LIMIT_BOX_TIMEOUT_MS = 4000;
var USAGE_LIMIT_CHIP_MAX_LINES = 3;
// The one health value a box must carry to be dialled — the hub's own rule (lib/fleet-hub.js:95-100,
// over lib/machine-registry.js HEALTH_STATES = reachable|unknown|unreachable|unhealthy|restarting).
// The client cannot import that module, so it repeats the literal; `unknown` is a box this hub has
// never read and is NOT dialled.
var USAGE_LIMIT_REACHABLE_HEALTH = 'reachable';

var _usageLimitState = { inFlight: false, resuming: false, fetchedAt: 0, episodes: [], signature: '', lastError: '' };

function _usageLimitToken() {
  return (typeof state !== 'undefined' && state && state.token) ? String(state.token) : '';
}

// The app's convention for a read/write call (public/js/app/machines-page.js `machinesPageUrl`): the
// token rides the query string, an extra parameter (the machine scope) rides after it.
function _usageLimitUrl(pathname, extra) {
  var query = 'token=' + encodeURIComponent(_usageLimitToken()) + (extra ? '&' + extra : '');
  return pathname + (pathname.indexOf('?') === -1 ? '?' : '&') + query;
}

// Only a box the hub reads as `reachable` is dialled — the same single rule lib/fleet-hub.js
// applies before it writes to a box (its `REACHABLE_HEALTH`), so the chip never dials a box the hub
// itself would refuse: `unknown` (never read), `unreachable`, `unhealthy` and `restarting` are skipped.
function _usageLimitBoxReachable(row) {
  if (!row || typeof row !== 'object' || !row.instanceId) return false;
  return String(row.health || '') === USAGE_LIMIT_REACHABLE_HEALTH;
}

function _usageLimitEpisodeListUrl(machineId) {
  return machineId
    ? _usageLimitUrl('/api/usage-limit/episodes', 'machine=' + encodeURIComponent(String(machineId)))
    : _usageLimitUrl('/api/usage-limit/episodes');
}

// The resume route names the KEY and scopes to the box that OWNS the episode (each box resumes
// its own sessions; the hub only forwards).
function _usageLimitResumeUrl(machineId, key) {
  return _usageLimitUrl(
    '/api/usage-limit/episodes/' + encodeURIComponent(String(key)) + '/resume',
    machineId ? 'machine=' + encodeURIComponent(String(machineId)) : '',
  );
}

/**
 * One JSON read, bounded by its own deadline. `{ok, status, data, timedOut}` — never a rejection, so
 * one dead box can only ever contribute "no episodes", and the deadline fires even on an engine with
 * no `AbortController` (the timer resolves the promise itself there), so a caller's in-flight guard is
 * always released.
 */
function _usageLimitBoundedFetchJson(url, init) {
  var controller = (typeof AbortController === 'function') ? new AbortController() : null;
  var options = init || {};
  if (controller) options.signal = controller.signal;
  return new Promise(function (resolve) {
    var done = false;
    var timedOut = false;
    /* deadline-exempt: bounded per-request abort (USAGE_LIMIT_BOX_TIMEOUT_MS) for ONE box's read/write, cleared the moment the fetch settles; not a recovery/activation deadline and it retries nothing */
    var timer = setTimeout(function () {
      timedOut = true;
      if (controller) controller.abort(); // the rejection below settles; without one, we settle here
      finish({ ok: false, status: 0, data: null, timedOut: true });
    }, USAGE_LIMIT_BOX_TIMEOUT_MS);
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    }
    function settleResponse(res, data) { finish({ ok: !!res.ok, status: res.status, data: data, timedOut: timedOut }); }
    fetch(url, options).then(
      function (res) {
        res.json().then(
          function (data) { settleResponse(res, data); },
          function () { settleResponse(res, null); /* HANDLE: a non-JSON body reads as "no data", never a thrown read */ },
        );
      },
      function () {
        // HANDLE: a timeout/abort/network failure for ONE box is that box's empty answer.
        finish({ ok: false, status: 0, data: null, timedOut: timedOut });
      },
    );
  });
}

/** The read path's own name for it — one bounded GET. */
function _usageLimitFetchJson(url) {
  return _usageLimitBoundedFetchJson(url, { cache: 'no-store' });
}

// One episode row, normalized once, over exactly the shape `service.list()` serves:
// key, providerId, providerLabel, accountKey, accountLabel, limitKind, resetsAtMs, resetDisplay,
// sessions. No raw identity ever arrives and none is invented — the rename control is addressed by
// the served `accountKey`, the first-seen ordinal the reader already sees as "Account N".
function _usageLimitNormalizeEpisode(raw, machineId, machineLabel) {
  var e = raw && typeof raw === 'object' ? raw : {};
  var sessions = Array.isArray(e.sessions) ? e.sessions : [];
  var resetsAtMs = Number(e.resetsAtMs);
  return {
    machineId: String(machineId || ''),
    machineLabel: String(machineLabel || ''),
    isSelf: !machineId,
    key: String(e.key || ''),
    providerId: String(e.providerId || ''),
    providerLabel: String(e.providerLabel || ''),
    // '' when the account is unaddressable ("Unknown account") — the panel then offers no rename.
    accountKey: String(e.accountKey == null ? '' : e.accountKey),
    accountLabel: String(e.accountLabel || 'Unknown account'),
    limitKind: String(e.limitKind || 'unknown'),
    resetsAtMs: Number.isFinite(resetsAtMs) && resetsAtMs > 0 ? resetsAtMs : null,
    resetText: String(e.resetDisplay || ''),
    sessions: sessions,
    sessionCount: sessions.length,
  };
}

// "Sun 11:00 AM" — the VIEWER's own zone, named by its abbreviation (never the box's zone).
function _usageLimitLocalResetText(resetsAtMs) {
  var ms = Number(resetsAtMs);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  var at = new Date(ms);
  try {
    return at.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'shortGeneric' });
  } catch (error) {
    // HANDLE: an engine without 'shortGeneric' still names a local day and time.
    return at.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  }
}

function _usageLimitProviderName(episode) {
  return String((episode && (episode.providerLabel || episode.providerId)) || 'unknown provider');
}

// "<provider> <limit kind> · resets <local time>" — the reset clause is dropped when the server could
// not parse a reset time, never invented.
function _usageLimitEpisodeLine(episode) {
  if (!episode) return '';
  var reset = _usageLimitLocalResetText(episode.resetsAtMs) || String(episode.resetText || '');
  return _usageLimitProviderName(episode) + ' ' + String(episode.limitKind || 'unknown')
    + (reset ? ' · resets ' + reset : '');
}

function _usageLimitSessionCount(episodes) {
  var list = Array.isArray(episodes) ? episodes : [];
  var total = 0;
  for (var i = 0; i < list.length; i++) total += Math.max(0, Number(list[i] && list[i].sessionCount) || 0);
  return total;
}

// The chip's whole sentence: the count, then up to three episode lines, then "+N more".
function _usageLimitChipText(episodes) {
  var list = (Array.isArray(episodes) ? episodes : []).filter(Boolean);
  if (!list.length) return '';
  var sessions = _usageLimitSessionCount(list);
  var head = sessions + ' session' + (sessions === 1 ? '' : 's') + ' paused on a usage limit';
  var lines = list.slice(0, USAGE_LIMIT_CHIP_MAX_LINES).map(_usageLimitEpisodeLine).filter(function (line) { return !!line; });
  if (list.length > lines.length) lines.push('+' + (list.length - lines.length) + ' more');
  return [head].concat(lines).join(' · ');
}

// One box's episodes: `machineId === ''` is THIS box (the local handler), a non-empty id rides the
// hub's `?machine=` peer leg.
function _usageLimitReadMachine(machineId, machineLabel) {
  return _usageLimitFetchJson(_usageLimitEpisodeListUrl(machineId)).then(function (result) {
    var rows = (result.ok && result.data && Array.isArray(result.data.episodes)) ? result.data.episodes : [];
    return rows.map(function (row) { return _usageLimitNormalizeEpisode(row, machineId, machineLabel); });
  });
}

// The fleet read: one machines list, then one bounded episodes read per reachable box (this one
// included). An unreadable machines list still reads this box rather than showing nothing.
function _usageLimitReadFleet() {
  return _usageLimitFetchJson(_usageLimitUrl('/api/machines')).then(function (result) {
    var rows = (result.ok && result.data && Array.isArray(result.data.machines)) ? result.data.machines : [];
    var jobs = [_usageLimitReadMachine('', 'this box')];
    rows.forEach(function (row) {
      if (!_usageLimitBoxReachable(row)) return;
      var id = String(row.instanceId);
      jobs.push(_usageLimitReadMachine(id, String(row.displayName || id)));
    });
    return Promise.all(jobs);
  }, function () {
    // HANDLE: a refused machines list is "no known peers", never a missing self read.
    return Promise.all([_usageLimitReadMachine('', 'this box')]);
  }).then(function (groups) {
    var out = [];
    groups.forEach(function (group) { if (Array.isArray(group)) out = out.concat(group); });
    return out;
  });
}

// A stable fingerprint of the open episode set: what the chip and the AI Providers panel both render.
// An unchanged signature means two polls would paint the same thing, so the panel is left alone (a
// label being typed into it survives the 20 s cycle).
function _usageLimitSignature(episodes) {
  return (Array.isArray(episodes) ? episodes : []).map(function (e) {
    return [e.machineId, e.key, e.providerId, e.accountLabel, e.limitKind, e.resetsAtMs, e.sessionCount].join('|');
  }).join('\n');
}

// Rides pollServiceStatus()'s 20 s cycle. A read already in flight makes this a no-op, so a slow fleet
// read skips a cycle instead of stacking a second one.
function pollUsageLimitEpisodes() {
  if (_usageLimitState.inFlight) return Promise.resolve(_usageLimitState.episodes);
  _usageLimitState.inFlight = true;
  return _usageLimitReadFleet().then(function (episodes) {
    _usageLimitState.inFlight = false;
    var signature = _usageLimitSignature(episodes);
    var changed = signature !== _usageLimitState.signature;
    _usageLimitState.episodes = episodes;
    _usageLimitState.signature = signature;
    _usageLimitState.fetchedAt = Date.now();
    _usageLimitState.lastError = '';
    renderUsageLimitChip();
    if (changed) _usageLimitRefreshModelsPanel();
    return episodes;
  }, function (error) {
    // HANDLE: a failed fleet read keeps the last chip; the next cycle retries.
    _usageLimitState.inFlight = false;
    _usageLimitState.lastError = String((error && error.message) || error || 'usage-limit read failed');
    return _usageLimitState.episodes;
  });
}

// Same visibility idiom as #global-incident-banner (inline `display` toggled by its renderer): the
// chip's styles ride its own element in index.html, so no stylesheet edit is needed.
//
// The chip's × is
// mounted here from JS (index.html is frozen) and routes through the shared CtmNoticeDismiss store,
// keyed on the episode signature the chip already computes — a changed episode set is new content
// and re-shows the chip. The id is fixed; the key is the signature.
function _usageLimitDismissId() { return 'usage-limit-chip'; }

function _usageLimitMountDismiss(host, text, key) {
  var existing = typeof host.querySelector === 'function' ? host.querySelector('[data-notice-dismiss]') : null;
  if (existing && typeof existing.remove === 'function') existing.remove();
  var store = (typeof window !== 'undefined' && window.CtmNoticeDismiss) || null;
  if (!store || !text || typeof store.closeButton !== 'function') return;
  var button = store.closeButton({
    id: _usageLimitDismissId(), key: key, label: text,
    onDismiss: function () { host.style.display = 'none'; },
  });
  if (button && button.style) button.style.marginLeft = 'auto';
  host.appendChild(button);
}

function renderUsageLimitChip() {
  var host = document.getElementById('usage-limit-chip');
  if (!host) return null;
  var text = _usageLimitChipText(_usageLimitState.episodes);
  var msg = document.getElementById('usage-limit-chip-msg');
  if (msg) { msg.textContent = text; msg.title = text; }
  var resume = document.getElementById('usage-limit-chip-resume');
  if (resume) { resume.style.display = text ? 'inline-block' : 'none'; resume.disabled = !text; }
  var store = (typeof window !== 'undefined' && window.CtmNoticeDismiss) || null;
  _usageLimitMountDismiss(host, text, _usageLimitState.signature);
  var dismissed = !!text && !!store && store.isDismissed(_usageLimitDismissId(), _usageLimitState.signature);
  host.style.display = (text && !dismissed) ? 'flex' : 'none';
  return text || null;
}

// The refusal vocabulary of POST /api/usage-limit/episodes/:key/resume (lib/api/usage-limit.js):
// 404 episode_not_found, 409 episode_cleared, 409 resume_in_progress, 503 usage_limit_unavailable.
// A request that never answered names the BOX it was sent to, rather than a generic failure.
function _usageLimitPlainMessage(result, episode) {
  if (result && result.timedOut) return 'No answer from ' + _usageLimitBoxName(episode) + '.';
  var status = result && result.status;
  var code = String((result && result.data && result.data.error) || '');
  if (code === 'episode_not_found' || status === 404) return 'That usage limit is no longer open.';
  if (code === 'episode_cleared') return 'The usage limit already cleared on its own.';
  if (code === 'resume_in_progress') return 'A resume is already running for that limit.';
  if (code === 'usage_limit_unavailable' || status === 503) return 'Usage-limit resume is unavailable on that box.';
  if (result && result.ok) return 'Resuming the paused sessions…';
  return 'Could not resume the paused sessions.';
}

/** How a message names the box an episode lives on: its roster label, else "this box". */
function _usageLimitBoxName(episode) {
  return String((episode && episode.machineLabel) || '') || 'this box';
}

// The write is bounded by the SAME per-box deadline as the read path, so a box that accepts the
// connection and never answers releases the button and the in-flight guard instead of hanging forever.
function _usageLimitPostResume(episode) {
  return _usageLimitBoundedFetchJson(_usageLimitResumeUrl(episode.machineId, episode.key), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signal: 'owner' }),
  });
}

function _usageLimitToast(message, ok) {
  if (typeof toast === 'function') toast(message, { type: ok ? 'success' : 'error', duration: 4000, key: 'usage-limit-resume' });
  return message;
}

// One episode's "Resume all" — `{signal:'owner'}` to the box that owns it.
function resumeUsageLimitEpisode(episode, btn) {
  if (!episode || !episode.key) return Promise.resolve(null);
  var prior = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Resuming…'; }
  return _usageLimitPostResume(episode).then(function (result) {
    if (btn) { btn.disabled = false; btn.textContent = prior || 'Resume all'; }
    _usageLimitToast(_usageLimitPlainMessage(result, episode), result.ok);
    return result;
  });
}

// The chip's "Resume all": every open episode, one POST at a time, then one re-read so a refusal or a
// self-cleared episode is reflected immediately.
//
// The whole chain is guarded by `_usageLimitState.resuming`, so a double-click (or a click plus a
// keyboard activation) posts ONE chain, never two. The guard is released when the chain settles — and
// because every POST is bounded and the re-read is a no-op while one is in flight, "settles" is
// something a stuck box cannot postpone forever.
function resumeAllUsageLimitEpisodes(btn) {
  if (_usageLimitState.resuming) return Promise.resolve(_usageLimitState.lastResumeResults || []);
  var episodes = (_usageLimitState.episodes || []).slice();
  if (!episodes.length) return Promise.resolve([]);
  _usageLimitState.resuming = true;
  var prior = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Resuming…'; }
  // Each entry keeps its episode, so a failure can name the BOX it came from.
  var results = [];
  var chain = Promise.resolve();
  episodes.forEach(function (episode) {
    chain = chain.then(function () {
      return _usageLimitPostResume(episode).then(function (result) { results.push({ episode: episode, result: result }); });
    });
  });
  var done = function () {
    _usageLimitState.resuming = false;
    _usageLimitState.lastResumeResults = results;
    if (btn) { btn.disabled = false; btn.textContent = prior || 'Resume all'; }
    var failed = results.filter(function (entry) { return !entry.result.ok; });
    if (failed.length) _usageLimitToast(_usageLimitPlainMessage(failed[0].result, failed[0].episode), false);
    else if (results.length) _usageLimitToast('Resuming ' + results.length + ' usage-limit episode' + (results.length === 1 ? '' : 's') + '…', true);
    return pollUsageLimitEpisodes();
  };
  return chain.then(done, done).then(function () { return results; });
}

// The AI Providers panel renders from this same state; the models page owns what (if anything) it
// repaints, so the chip only raises the seam.
function _usageLimitRefreshModelsPanel() {
  if (typeof _modelsUsageLimitRefreshCard !== 'function') return;
  try {
    _modelsUsageLimitRefreshCard();
  } catch (error) {
    /* expected: a models page mid-teardown has nothing to repaint */
  }
}

window.CTMUsageLimit = {
  state: _usageLimitState,
  poll: pollUsageLimitEpisodes,
  render: renderUsageLimitChip,
  resumeAll: resumeAllUsageLimitEpisodes,
  // Pure helpers (unit- and render-tested).
  chipText: _usageLimitChipText,
  episodeLine: _usageLimitEpisodeLine,
  localResetText: _usageLimitLocalResetText,
  normalizeEpisode: _usageLimitNormalizeEpisode,
  boxReachable: _usageLimitBoxReachable,
  readFleet: _usageLimitReadFleet,
  readMachine: _usageLimitReadMachine,
};
