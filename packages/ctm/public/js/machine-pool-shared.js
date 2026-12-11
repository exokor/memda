// public/js/machine-pool-shared.js
//
// ONE copy of every DOM-free machine-pool presenter the desktop and the phone both need. It is a
// classic script (no module system, no bundler) and it is loaded by BOTH pages:
//
//   desktop  public/index.html   — before js/core/session-commands.js and js/app/machines-page.js
//   phone    public/m/index.html — before /m/app.js
//
// Why a shared file and not two copies: the phone is a second renderer of the same machine pool
// (ruling: phone = desktop parity), so the ORDER, the SEARCH TEXT, the GROUPS,
// the LOAD LINE, the sparkline and the pairing container must be the same
// bytes on both. Anything that touches the DOM, the network, a timer or a clock read stays in the
// surface that owns it; this file is pure and takes `now` from its caller.
//
// Nothing here reads localStorage, sessionStorage or a cookie. Nothing here calls Date.now() on a
// tested path: every presenter that needs a clock is handed one.

// ── the hub-bridge access surface ──────────────────────────────────────────────────────────
// It lives in public/js/machine-pool-hub-bridge.js, which both pages load IMMEDIATELY BEFORE this
// file (Node resolves it with the literal require below); a page or vm realm reads the classic-script
// global that file publishes. Bound once here, so every call site below — and the module.exports at
// the tail — is unchanged.
var machinePoolHubBridge = (typeof module === 'object' && module.exports && typeof require === 'function')
  ? require('./machine-pool-hub-bridge.js')
  : (typeof globalThis !== 'undefined' ? globalThis.MachinePoolHubBridge : null);
var MACHINES_PAGE_AUDIT_LIMIT = machinePoolHubBridge.MACHINES_PAGE_AUDIT_LIMIT;
var MACHINES_PAGE_TRUST_VALUES = machinePoolHubBridge.MACHINES_PAGE_TRUST_VALUES;
var MACHINES_PAGE_TRUST_DEFAULT = machinePoolHubBridge.MACHINES_PAGE_TRUST_DEFAULT;
var MACHINES_PAGE_GRANT_TTL_SEC = machinePoolHubBridge.MACHINES_PAGE_GRANT_TTL_SEC;
var HUB_BRIDGE_DENY_LABEL = machinePoolHubBridge.HUB_BRIDGE_DENY_LABEL;
var HUB_BRIDGE_REVOKE_LABEL = machinePoolHubBridge.HUB_BRIDGE_REVOKE_LABEL;
var HUB_BRIDGE_ALL_SESSIONS = machinePoolHubBridge.HUB_BRIDGE_ALL_SESSIONS;
var HUB_BRIDGE_GRANT_GROUPS = machinePoolHubBridge.HUB_BRIDGE_GRANT_GROUPS;
var HUB_BRIDGE_GRANT_CHOICES = machinePoolHubBridge.HUB_BRIDGE_GRANT_CHOICES;
var HUB_BRIDGE_TIER_VERBS = machinePoolHubBridge.HUB_BRIDGE_TIER_VERBS;
var HUB_BRIDGE_FOOT_NOTE = machinePoolHubBridge.HUB_BRIDGE_FOOT_NOTE;
var HUB_BRIDGE_LOCK_SVG = machinePoolHubBridge.HUB_BRIDGE_LOCK_SVG;
var MACHINE_ACCESS_CLASSES = machinePoolHubBridge.MACHINE_ACCESS_CLASSES;
var MACHINE_ACCESS_CLASSES_PHONE = machinePoolHubBridge.MACHINE_ACCESS_CLASSES_PHONE;
var machineAccessClasses = machinePoolHubBridge.machineAccessClasses;
var machineEscape = machinePoolHubBridge.machineEscape;
var machineAccessEsc = machinePoolHubBridge.machineAccessEsc;
var machineSpanText = machinePoolHubBridge.machineSpanText;
var machineShortId = machinePoolHubBridge.machineShortId;
var machineEffectiveTrust = machinePoolHubBridge.machineEffectiveTrust;
var machineTrustOptionsHtml = machinePoolHubBridge.machineTrustOptionsHtml;
var machineTrustSelectHtml = machinePoolHubBridge.machineTrustSelectHtml;
var machineTrustAllHtml = machinePoolHubBridge.machineTrustAllHtml;
var machineGrantRowHtml = machinePoolHubBridge.machineGrantRowHtml;
var hubBridgeTierVerb = machinePoolHubBridge.hubBridgeTierVerb;
var hubBridgeMachineName = machinePoolHubBridge.hubBridgeMachineName;
var hubBridgeGrantTitle = machinePoolHubBridge.hubBridgeGrantTitle;
var hubBridgeGrantChoicesHtml = machinePoolHubBridge.hubBridgeGrantChoicesHtml;
var machinePendingRowHtml = machinePoolHubBridge.machinePendingRowHtml;
var machineAuditRowHtml = machinePoolHubBridge.machineAuditRowHtml;
var _machineAuditOpen = machinePoolHubBridge._machineAuditOpen;
var machineAuditSummaryFields = machinePoolHubBridge.machineAuditSummaryFields;
var machineAuditCallsPart = machinePoolHubBridge.machineAuditCallsPart;
var machineAuditLastPart = machinePoolHubBridge.machineAuditLastPart;
var machineAuditSummaryText = machinePoolHubBridge.machineAuditSummaryText;
var machineAuditSectionHtml = machinePoolHubBridge.machineAuditSectionHtml;
var machineAccessBlockHtml = machinePoolHubBridge.machineAccessBlockHtml;
var machineAccessRowsFor = machinePoolHubBridge.machineAccessRowsFor;
var machinePendingBlockHtml = machinePoolHubBridge.machinePendingBlockHtml;
var machineAuditQuery = machinePoolHubBridge.machineAuditQuery;
var machineLoadAccessAudits = machinePoolHubBridge.machineLoadAccessAudits;
var MACHINES_PAGE_CLEAR_LABEL = machinePoolHubBridge.MACHINES_PAGE_CLEAR_LABEL;
var MACHINES_PAGE_CLEAR_CONFIRM = machinePoolHubBridge.MACHINES_PAGE_CLEAR_CONFIRM;
var MACHINE_AUDIT_DETAILS_HOOK = machinePoolHubBridge.MACHINE_AUDIT_DETAILS_HOOK;
var MACHINE_AUDIT_CLEAR_HOOK = machinePoolHubBridge.MACHINE_AUDIT_CLEAR_HOOK;
var machineAuditBind = machinePoolHubBridge.machineAuditBind;
var machineHubBridgeWatchPanes = machinePoolHubBridge.machineHubBridgeWatchPanes;
// The browser grant
// card, its "Add browser access" action and the Machines page's Chrome row. Bound here like every
// other sibling, so both surfaces read one copy.
var hubBridgeIsBrowserAsk = machinePoolHubBridge.hubBridgeIsBrowserAsk;
var hubBridgeBrowserOrigins = machinePoolHubBridge.hubBridgeBrowserOrigins;
var hubBridgeBrowserGrantBody = machinePoolHubBridge.hubBridgeBrowserGrantBody;
var machineBrowserPendingRowHtml = machinePoolHubBridge.machineBrowserPendingRowHtml;
var machineBrowserAddHtml = machinePoolHubBridge.machineBrowserAddHtml;
var machineBrowserNewCardHtml = machinePoolHubBridge.machineBrowserNewCardHtml;
var machineBrowserCardValues = machinePoolHubBridge.machineBrowserCardValues;
var machineBrowserBind = machinePoolHubBridge.machineBrowserBind;
var machineChromeRowHtml = machinePoolHubBridge.machineChromeRowHtml;
var machineChromeRowPaint = machinePoolHubBridge.machineChromeRowPaint;
var machineChromeDoorPaint = machinePoolHubBridge.machineChromeDoorPaint;
var machineChromeDoorReset = machinePoolHubBridge.machineChromeDoorReset;
var MACHINE_CHROME_STATUS_PATH = machinePoolHubBridge.MACHINE_CHROME_STATUS_PATH;

// The hub re-reads a box's sample at most once per 60 s, so a sample older than three
// refreshes is LABELLED, never shown as the box's current number.
var MACHINE_STATS_STALE_MS = 3 * 60000;
// "Recent": a box used within the last 14 days.
var MACHINE_RECENT_MS = 14 * 24 * 60 * 60 * 1000;
// While N = 1 + the visible (non-hidden) registry rows is at most MACHINE_PICKER_CARD_LIMIT the
// picker keeps the one-click card row; above the limit it keeps This Mac + the top three and adds a
// fifth "All machines (N)…" card (desktop) or a search sheet (phone).
var MACHINE_PICKER_CARD_LIMIT = 4;

// Verbatim: `ctmpair1:` + base64url(JSON{v,i,n,u,c}).
var MACHINES_PAGE_PAIR_PREFIX = 'ctmpair1:';
// RFC 8628 section 6.1 (lib/machine-pairing.js CODE_ALPHABET/CODE_LENGTH): the code is 8 characters out of
// this vowel-free, look-alike-free alphabet, shown as XXXX-XXXX.
var MACHINES_PAGE_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
var MACHINES_PAGE_CODE_LENGTH = 8;

// Machine health one-liners. The phone used to carry its own two copies (phoneMachineHealthLabel /
// phoneMachineLastSeen) — same wording, so they are this pair now.
function machineHealthLabel(machine) {
  var health = String((machine && machine.health) || 'unknown');
  // A planned restart is IN PROGRESS and the box is coming back — the ellipsis (and the
  // lowercase continuation) is the difference between "restarting" and a verdict on a dead box.
  if (health === 'restarting') return 'Restarting…';
  return health.charAt(0).toUpperCase() + health.slice(1);
}

// Relative age, owned here so desktop and phone say the same thing (the phone never loads
// js/core/01-util.js's timeAgo, and its own relativeAgeText is private to m/app.js). Same buckets as
// timeAgo. `at` is a timestamp or ISO string — 0 means the hub has never seen the box; `now` is
// injectable for tests.
function machineAgoText(at, now) {
  var ms = typeof at === 'string' && at && !/^\d+$/.test(at) ? Date.parse(at) : Number(at);
  if (!ms || !Number.isFinite(ms)) return 'never seen';
  // The desktop's own helper when the page has it (same buckets), so the two never drift apart.
  if (now == null && typeof timeAgo === 'function') return timeAgo(ms);
  var seconds = Math.floor(((now == null ? Date.now() : Number(now)) - ms) / 1000);
  if (seconds < 60) return 'just now';
  var minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  var hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h ago';
  var days = Math.floor(hours / 24);
  if (days < 30) return days + 'd ago';
  return Math.floor(days / 30) + 'mo ago';
}

function machineLastSeenText(machine) {
  var at = Number((machine && machine.lastSeenAt) || 0);
  if (!at) return 'never seen';
  return 'last seen ' + machineAgoText(at);
}

// Reachable is selectable; unknown/unhealthy are disabled; unreachable is absent from the
// card row. `machineIsOffline` is the popover/sheet half of that rule and is the ONE
// predicate both apps read.
function machineIsOffline(machine) {
  return String((machine && machine.health) || '').trim() !== 'reachable';
}

function machineIsFavorite(machine) {
  return !!(machine && (machine.favorite === 1 || machine.favorite === true || Number(machine.favorite) === 1));
}

// "hide from picker". Strictly the 1/true spellings: an absent field is visible.
function machineIsHidden(machine) {
  return !!(machine && (machine.hidden === 1 || machine.hidden === true || Number(machine.hidden) === 1));
}

// Order: reachable rows first, then favorite DESC, lastUsedAt DESC, displayName ASC. `hidden`
// rows ("hide from picker") are dropped here and nowhere else, so no caller can resurrect one.
function machinePickerOrder(machines) {
  var rows = (Array.isArray(machines) ? machines : []).filter(function (m) { return m && m.instanceId && !machineIsHidden(m); });
  // Reachable, then RESTARTING (it is coming back on its own, so it outranks a box the
  // hub has no good news about), then everything else. Only 'restarting' moved; the other two ranks
  // keep their previous relative order, so an existing list sorts exactly as it did.
  var reachableRank = function (m) {
    var health = String((m && m.health) || '').trim();
    if (health === 'reachable') return 0;
    return health === 'restarting' ? 1 : 2;
  };
  var favorite = function (m) { return machineIsFavorite(m) ? 1 : 0; };
  var lastUsed = function (m) { return Number((m && m.lastUsedAt) || 0); };
  var name = function (m) { return String(typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(m, CTMMachineLabel.ANOTHER) : ((m && m.displayName) || '')); };
  return rows.slice().sort(function (a, b) {
    return reachableRank(a) - reachableRank(b)
      || favorite(b) - favorite(a)
      || lastUsed(b) - lastUsed(a)
      || name(a).localeCompare(name(b));
  });
}

// Search: the fields people actually remember, lowercased and joined with ' '. Always the same
// six slots in the same order, so a field the hub did not send can never shift the ones after it.
function machineSearchText(machine) {
  if (!machine) return '';
  var sample = machine.stats && machine.stats.sample;
  var gpu = sample && sample.gpu ? sample.gpu.name : '';
  return [machine.displayName, machine.hostname, machine.os, machine.arch, machine.url, gpu]
    .map(function (value) { return String(value == null ? '' : value); })
    .join(' ')
    .toLowerCase();
}

// Load line: 'CPU 12% · 3 running' from the box's newest sample, 'stats stale' once that sample
// is older than MACHINE_STATS_STALE_MS, '' when the hub holds no sample at all. `now` is passed in
// by every caller (and by tests), so staleness is never judged against a clock read inside here.
function machineLoadLine(machine, now) {
  var stats = (machine && machine.stats) || null;
  var sample = stats && stats.sample;
  if (!stats || !sample) return '';
  var at = Number(now == null ? Date.now() : now);
  var checkedAt = Number(stats.checkedAt || 0);
  if (!checkedAt || at - checkedAt > MACHINE_STATS_STALE_MS) return 'stats stale';
  var parts = [];
  var cpu = Number(sample.cpuPct);
  if (sample.cpuPct != null && Number.isFinite(cpu)) parts.push('CPU ' + Math.round(cpu) + '%');
  var running = sample.tasks ? Number(sample.tasks.running) : NaN;
  if (sample.tasks && sample.tasks.running != null && Number.isFinite(running)) parts.push(running + ' running');
  return parts.join(' · ');
}

// Groups, as bare machine rows (the surface renders them). Favorites and Recent are filtered
// views of All (a box may legitimately appear in two groups); Offline carries the rows HUB
// keeps out of the card row. `hidden` rows are already gone: machinePickerOrder dropped them.
function machinePickerGroupRows(machines, now) {
  var at = Number(now == null ? Date.now() : now);
  var order = machinePickerOrder(machines);
  var online = order.filter(function (m) { return !machineIsOffline(m); });
  var offline = order.filter(function (m) { return machineIsOffline(m); });
  return [
    { id: 'favorites', label: 'Favorites', rows: online.filter(machineIsFavorite) },
    { id: 'recent', label: 'Recent', rows: online.filter(function (m) {
      var last = Number(m.lastUsedAt || 0);
      return last > 0 && at - last <= MACHINE_RECENT_MS;
    }) },
    { id: 'all', label: 'All', rows: order },
    { id: 'offline', label: 'Offline', rows: offline },
  ].filter(function (group) { return group.rows.length > 0; });
}

// The public https origin a phone can actually sign in to. `urls` is the dial list;
// `url` is the legacy single address. A plain-http LAN address is not a passkey origin, so
// only `https:` counts here.
function machinePoolOrigin(machine) {
  var urls = (machine && Array.isArray(machine.urls) ? machine.urls : []).slice();
  if (machine && machine.url) urls.push(machine.url);
  for (var i = 0; i < urls.length; i += 1) {
    var candidate = String(urls[i] == null ? '' : urls[i]).trim().replace(/\/+$/, '');
    if (/^https:\/\//i.test(candidate)) return candidate;
  }
  return '';
}

// "Sign in to <member> too": the origin this device has never reached. `origins` is the parsed
// ctm.pool.origins dial cache ([{ origin, lastSeenAt }]). '' when the member has no https origin or
// this device has already been there — i.e. only the unvisited members render the row.
function machinePoolSignInOrigin(machine, origins) {
  var origin = machinePoolOrigin(machine);
  if (!origin) return '';
  var seen = (Array.isArray(origins) ? origins : []).some(function (row) {
    return row && String(row.origin || '').replace(/\/+$/, '') === origin && Number(row.lastSeenAt || 0) > 0;
  });
  return seen ? '' : origin;
}

// ── Sparkline ─────────────────────────────────────────────────────────────────────────────
// ONE <path> per metric. A null sample (a minute the box was off, or the purge gap) CLOSES the run
// and the next value opens a new one with `M`, so the element count never grows with the data: 1440
// samples with two gaps is one <path> with three `M` segments.
function sparklineSvg(values, opts) {
  var options = opts || {};
  var width = Number(options.width || 120) || 120;
  var height = Number(options.height || 28) || 28;
  var inset = 2;
  var raw = Array.isArray(values) ? values : [];
  var nums = raw.map(function (value) {
    if (value == null || value === '') return null;
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  });
  var present = nums.filter(function (n) { return n != null; });
  var attrs = 'class="machine-spark" width="' + width + '" height="' + height +
    '" viewBox="0 0 ' + width + ' ' + height + '"';
  if (!present.length) {
    var emptyText = machineEscape(['Loading…', 'Unavailable', 'No samples'].indexOf(options.emptyLabel) >= 0 ? options.emptyLabel : 'No samples');
    return '<svg ' + attrs + ' role="img" aria-label="' + emptyText + '" focusable="false">' +
      '<text class="machine-spark-empty" x="' + (width / 2).toFixed(2) + '" y="' + (height / 2).toFixed(2) +
      // The label is real text a
      // user reads, so it meets the phone 12 px floor (measured as getComputedStyle().fontSize).
      // Every call site draws this sparkline at the default height 28, where 12 px + dy="0.35em"
      // centred at y=14 does not clip.
      '" font-size="12" dy="0.35em" text-anchor="middle" fill="currentColor" stroke="none">' + emptyText + '</text></svg>';
  }
  var open = '<svg ' + attrs + ' aria-hidden="true" focusable="false">';
  var min = Math.min.apply(null, present);
  var max = Math.max.apply(null, present);
  var span = max - min;
  var count = nums.length;
  var innerWidth = Math.max(0, width - inset * 2);
  var innerHeight = Math.max(0, height - inset * 2);
  function x(index) {
    return count <= 1 ? width / 2 : inset + (index / (count - 1)) * innerWidth;
  }
  function y(value) {
    return span > 0 ? (height - inset) - ((value - min) / span) * innerHeight : height / 2;
  }
  var d = '';
  var run = [];
  function flush() {
    if (!run.length) return;
    var segment;
    if (run.length === 1) {
      segment = 'M' + run[0][0].toFixed(2) + ' ' + run[0][1].toFixed(2) +
        ' L' + (run[0][0] + 0.01).toFixed(2) + ' ' + run[0][1].toFixed(2);
    } else {
      segment = run.map(function (point, index) {
        return (index === 0 ? 'M' : 'L') + point[0].toFixed(2) + ' ' + point[1].toFixed(2);
      }).join(' ');
    }
    d += (d ? ' ' : '') + segment;
    run = [];
  }
  for (var i = 0; i < count; i += 1) {
    if (nums[i] == null) { flush(); continue; }
    run.push([x(i), y(nums[i])]);
  }
  flush();
  var fallback = 'M' + (width / 2).toFixed(2) + ' ' + (height / 2).toFixed(2);
  return open + '<path d="' + (d || fallback) + '"/></svg>';
}

// ── Pairing container (the member side, client-only) ────────────────────────────────────────
// Verbatim: uppercase, then drop every character outside the alphabet — hyphens and spaces are
// formatting, not content. Mirrors lib/machine-pairing.js normalizeCode.
function machinesNormalizeCode(value) {
  var out = '';
  var raw = String(value == null ? '' : value).toUpperCase();
  for (var i = 0; i < raw.length; i += 1) {
    if (MACHINES_PAGE_CODE_ALPHABET.indexOf(raw.charAt(i)) !== -1) out += raw.charAt(i);
  }
  return out;
}

function machinesFormatCode(value) {
  var code = machinesNormalizeCode(value);
  if (code.length !== MACHINES_PAGE_CODE_LENGTH) return code;
  return code.slice(0, 4) + '-' + code.slice(4);
}

// base64url -> UTF-8. atob() is the browser's decoder; the escape/decodeURIComponent pair is the
// standard way to recover the UTF-8 bytes it produced (and both exist in a bare vm realm, unlike
// TextDecoder).
function machinesBase64UrlDecode(text) {
  var padded = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4) padded += '=';
  var binary = atob(padded);
  return decodeURIComponent(escape(binary));
}

// A hand-edited or truncated string is null, never a throw, so the dialog can render its
// refusal. One copy: the desktop Add dialog and the phone Add sheet both read this.
function decodePairingStringClient(value) {
  var raw = String(value == null ? '' : value).trim();
  if (raw.indexOf(MACHINES_PAGE_PAIR_PREFIX) !== 0) return null;
  var parsed = null;
  try {
    parsed = JSON.parse(machinesBase64UrlDecode(raw.slice(MACHINES_PAGE_PAIR_PREFIX.length)));
  } catch (error) {
    return null; // expected: a corrupted container is a client error, not a fault to report
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return null;
  var code = machinesNormalizeCode(parsed.c);
  if (code.length !== MACHINES_PAGE_CODE_LENGTH) return null;
  var urls = (Array.isArray(parsed.u) ? parsed.u : [])
    .map(function (url) { return String(url == null ? '' : url).trim().replace(/\/+$/, ''); })
    .filter(Boolean);
  var instanceId = String(parsed.i || '').trim();
  if (!instanceId && !urls.length) return null;
  return {
    version: 1,
    instanceId: instanceId,
    displayName: String(parsed.n || ''),
    urls: urls,
    code: code,
    codeDisplay: machinesFormatCode(code),
  };
}

// What an Add dialog shows while the user pastes: the box's OWN name (`n`) and its first
// candidate address (`u[0]`) BEFORE Confirm is enabled; a string that does not decode is refused
// with the same wording the server uses. Shared, so the phone refuses exactly what the desktop does.
function machinesAddPreview(pairingText, codeText, urlText) {
  var raw = String(pairingText == null ? '' : pairingText).trim();
  if (raw) {
    var parsed = decodePairingStringClient(raw);
    if (!parsed) {
      return { ok: false, mode: 'string', message: 'pairing_string_invalid', name: '', url: '', code: '' };
    }
    return {
      ok: true,
      mode: 'string',
      message: '',
      name: typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(parsed, CTMMachineLabel.ANOTHER) : (parsed.displayName || ''),
      url: parsed.urls[0] || '',
      code: parsed.codeDisplay,
      instanceId: parsed.instanceId,
      pairingString: raw,
    };
  }
  var code = machinesNormalizeCode(codeText);
  var url = String(urlText == null ? '' : urlText).trim().replace(/\/+$/, '');
  if (!code && !url) {
    return { ok: false, mode: 'manual', message: '', name: '', url: '', code: '' };
  }
  if (code.length !== MACHINES_PAGE_CODE_LENGTH) {
    return { ok: false, mode: 'manual', message: 'pairing_code_invalid', name: '', url: url, code: code };
  }
  if (!/^https?:\/\/.+/i.test(url)) {
    return { ok: false, mode: 'manual', message: 'address_required', name: '', url: url, code: code };
  }
  // A complete manual pair IS redeemable — this is the Advanced path (and the whole Upgrade
  // connection flow), so Confirm must be enabled here. `addressOnly` only changes the PREVIEW text:
  // there is no pre-join name over code + address, because the box does not answer its identity
  // until it is dialled, and the name arrives with the pair response.
  return { ok: true, mode: 'manual', message: '', name: '', url: url, code: code, addressOnly: true };
}


// ── card fact formatters ────────────────────────────────────────────────────────────────────────
// The Machines page on both apps renders the same facts from the same sample; these are that
// rendering. They were two copies (machinesCpuSeries/machinesFormatBytes/… in machines-page.js and
// again in the phone card) — this is the one copy, and both surfaces delegate to it.
function machineHistoryRows(history) {
  if (Array.isArray(history)) return history;
  if (history && Array.isArray(history.samples)) return history.samples;
  return [];
}

function machineCpuSeries(history) {
  return machineHistoryRows(history).map(function (sample) {
    if (!sample || sample.cpuPct == null) return null;
    var value = Number(sample.cpuPct);
    return Number.isFinite(value) ? value : null;
  });
}

// No mixed-basis series. The in-use-v2 basis counts active + wired + compressed, the legacy one
// folded inactive pages in, so a sample from the other basis is a GAP, never a cliff from 93% to 60%.
// The newest row names the basis; a row that carries no `memBasis` at all (a legacy sample, or every
// row before the upgrade) is its own basis — so an all-legacy history still draws exactly as before.
function machineMemSeries(history) {
  var rows = machineHistoryRows(history);
  var newest = rows.length ? rows[rows.length - 1] : null;
  var newestBasis = newest ? newest.memBasis : undefined;
  return rows.map(function (sample) {
    if (!sample) return null;
    if (sample.memBasis !== newestBasis) return null;
    return machineMemoryPct(sample);
  });
}

function machineLastValue(series) {
  if (!Array.isArray(series)) return null;
  for (var i = series.length - 1; i >= 0; i -= 1) {
    if (series[i] != null) return series[i];
  }
  return null;
}

// A snapshot headline is independent of whether a trend was returned. Never turn missing bytes into zero.
function machineMemoryPct(sample, fallbackSeries) {
  var used = sample ? sample.memUsedBytes : null;
  var total = sample ? sample.memTotalBytes : null;
  var usedNum = used == null || used === '' ? null : Number(used);
  var totalNum = total == null || total === '' ? null : Number(total);
  if (usedNum != null && (!Number.isFinite(usedNum) || usedNum < 0)) usedNum = null;
  if (totalNum != null && (!Number.isFinite(totalNum) || totalNum <= 0)) totalNum = null;
  if (usedNum != null && totalNum != null) {
    var ratio = (usedNum / totalNum) * 100;
    if (Number.isFinite(ratio)) return ratio;
  }
  if (!Array.isArray(fallbackSeries)) return null;
  for (var i = fallbackSeries.length - 1; i >= 0; i -= 1) {
    var value = fallbackSeries[i];
    if (value == null || value === '') continue;
    var n = Number(value);
    if (!Number.isFinite(n) || n < 0) continue;
    return n;
  }
  return null;
}

function machineFormatBytes(value) {
  var bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  var units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var index = 0;
  var scaled = bytes;
  while (scaled >= 1024 && index < units.length - 1) { scaled /= 1024; index += 1; }
  return (scaled >= 10 || index === 0 ? Math.round(scaled) : scaled.toFixed(1)) + ' ' + units[index];
}

// ── The Memory and CTM facts ───────────────────────────────────────────────────────────────
// The headline is `in-use` (active + wired + compressed), which is NOT "total − free": the kernel
// keeps inactive/cache pages that hold no app data. The fact prints the in-use pair and, when the host
// could say, the kernel's own pressure verdict. Every part is missing-safe — a field the row does not
// carry renders NOTHING (never "0 B"), so an old sample draws a shorter line instead of a false zero.
function machineMemoryText(sample) {
  var s = sample || null;
  if (!s || s.memUsedBytes == null || s.memTotalBytes == null) return '';
  var used = machineFormatBytes(s.memUsedBytes);
  var total = machineFormatBytes(s.memTotalBytes);
  if (!used || !total) return '';
  var text = used + ' / ' + total;
  // Only the kernel's own warn/critical verdict is a word worth printing.
  var pressure = String(s.memPressure || '');
  if (pressure === 'warn' || pressure === 'critical') text += ' · pressure ' + pressure;
  return text;
}

/** The Memory fact's tooltip: what the number counts, and what it deliberately leaves out. */
function machineMemoryTitle(sample) {
  var base = 'In use by apps and the kernel (macOS: active + wired + compressed; Linux: total − available).';
  var s = sample || null;
  var reclaimable = s ? machineFormatBytes(s.memReclaimableBytes) : '';
  if (s == null || s.memReclaimableBytes == null || !reclaimable) return base;
  return base + ' ' + reclaimable + ' reclaimable (inactive/cache) is not counted.';
}

// CTM's own share, read from the host sample's deduplicated process rollup. Cores are null when
// the sampler could not attribute them (the RSS number still stands, so the line keeps its shape).
function machineCtmText(sample) {
  var s = sample || null;
  var ctm = s && s.ctm;
  if (!ctm || typeof ctm !== 'object' || ctm.rssBytes == null) return '';
  var rss = machineFormatBytes(ctm.rssBytes);
  if (!rss) return '';
  var cores = Number(ctm.cores);
  return (ctm.cores == null || !Number.isFinite(cores) ? '—' : cores.toFixed(1)) + ' cores · ' + rss;
}

/** The Memory + CTM fact pair, rendered through the calling surface's own fact builder. */
function machineMemoryCtmFactsHtml(sample, factFn, esc) {
  return factFn('Memory', esc(machineMemoryText(sample)), machineMemoryTitle(sample))
    + factFn('CTM', esc(machineCtmText(sample)), machineCtmTitle(sample));
}

/** The CTM fact's tooltip: the per-role core split, then the one caveat RSS needs (shared pages). */
function machineCtmTitle(sample) {
  var s = sample || null;
  var ctm = s && s.ctm;
  if (!ctm || typeof ctm !== 'object') return '';
  var tail = 'RSS sum over CTM + session process trees';
  var by = ctm.coresBy;
  if (!by || typeof by !== 'object') return tail;
  var core = function (value) {
    var n = Number(value);
    return Number.isFinite(n) ? n.toFixed(1) : '0.0';
  };
  return 'agents ' + core(by.agents) + ' · tests ' + core(by.tests) + ' · dev ' + core(by.dev)
    + ' · server ' + core(by.server) + ' cores; ' + tail;
}

function machineFormatPct(value) {
  // No sample is no number: Number(null) is 0, which would paint a fake "0%".
  if (value == null || value === '') return '';
  var n = Number(value);
  if (!Number.isFinite(n)) return '';
  return Math.round(n) + '%';
}

// A reachable box whose Claude/Codex CLI is signed out says so on its card. Same labels on both
// surfaces. The DeepSeek Harness label has no CTM sign-in, so it is listed
// from the box's own presence verdict instead of a sign-in state.
var MACHINE_AGENT_LABELS = { claude: 'Claude', codex: 'Codex', dsh: 'DeepSeek Harness' };

// `presence` is the registry row's `agentPresence` ({ dsh: true|false|null }) — the box's own answer
// to "do you have the DeepSeek Harness". dsh has no sign-in state, so it is named
// ONLY when the box explicitly said it has it (`=== true`); false and null (unknown / never read)
// add nothing, exactly as an unknown sign-in state adds nothing above. claude/codex output is
// byte-identical to its previous version whether or not `presence` is passed.
function machineAgentText(agents, presence) {
  if (!agents || typeof agents !== 'object') return '';
  var parts = [];
  ['claude', 'codex'].forEach(function (key) {
    var state = String(agents[key] || '');
    if (state === 'signed_in') parts.push(MACHINE_AGENT_LABELS[key] + ' signed in');
    else if (state === 'signed_out') parts.push(MACHINE_AGENT_LABELS[key] + ' signed out');
  });
  if (presence && presence.dsh === true) parts.push(MACHINE_AGENT_LABELS.dsh);
  return parts.join(' · ');
}

function machineTaskLine(tasks) {
  if (!tasks || typeof tasks !== 'object') return '';
  var parts = [];
  if (tasks.running != null) parts.push((Number(tasks.running) || 0) + ' running');
  if (tasks.needsYou != null) parts.push((Number(tasks.needsYou) || 0) + ' needs you');
  if (tasks.idle != null) parts.push((Number(tasks.idle) || 0) + ' idle');
  return parts.join(' · ');
}

function machineGpuText(gpu) {
  if (!gpu || typeof gpu !== 'object') return '';
  var parts = [String(gpu.name || 'GPU')];
  if (gpu.utilPct != null) parts.push(Math.round(Number(gpu.utilPct)) + '%');
  if (gpu.tempC != null) parts.push(Math.round(Number(gpu.tempC)) + '°C');
  if (gpu.powerW != null) parts.push(Math.round(Number(gpu.powerW)) + 'W');
  return parts.join(' · ');
}

// The Power fact — what the kernel
// actually did. On battery the box WILL sleep when the lid closes, so say so before the count matters;
// on AC (or an unknown source) report how many DISTINCT times it slept in the last 24 h and how long
// ago the last one was. history is the oldest-first sample list; now is the caller's clock (never read
// here, matching machineLoadLine). The 24 h window is half-open on the far edge (> now - 24h) and
// inclusive of now, so a sleep exactly 24 h ago has aged out.
function machinePowerText(sample, history, now) {
  if (sample == null || sample.power == null) return '';
  var power = sample.power;
  if (power.onAC === false) return 'On battery — lid close will sleep it';
  var prefix = power.onAC === true ? 'AC · ' : '';
  var nowMs = Number(now);
  var windowStart = nowMs - 24 * 60 * 60 * 1000;
  var rows = machineHistoryRows(history).concat([sample]);
  var seen = {};
  var count = 0;
  var last = null;
  for (var i = 0; i < rows.length; i += 1) {
    var row = rows[i];
    var value = row && row.power ? Number(row.power.lastSleepAt) : NaN;
    if (!Number.isFinite(value) || value <= windowStart || value > nowMs) continue;
    var key = String(value);
    if (seen[key]) continue;
    seen[key] = true;
    count += 1;
    if (last == null || value > last) last = value;
  }
  if (count === 0) return prefix + 'no sleep in 24 h';
  return prefix + 'slept ' + count + '× in 24 h (last ' + machineAgoText(last, nowMs) + ')';
}

// ── Fleet line ─────────────────
// ONE line per machine row saying what the hub's reconciler last decided about that box. `null` is
// a real answer — say nothing — when no reconciler pass has run for this instance (`fleet` is null)
// or when the health line already carries the state (`unreachable`): a status is never invented.
// The desktop card ("mpc-fleet") and the phone card ("mp-fleet") render these same bytes. Short
// shas are the first 7 characters; a missing one is the literal "unknown", never an empty string.
var MACHINE_FLEET_UNKNOWN_SHA = 'unknown';

function machineFleetSha7(value) {
  var sha = String(value == null ? '' : value).trim();
  return sha ? sha.slice(0, 7) : MACHINE_FLEET_UNKNOWN_SHA;
}

// `already_attempted` reads the hub's own record of the attempt it already made on this box.
// A verdict the hub has not taught us yet is NOT a proven success: it stays muted.
function machineFleetVerdictLine(lastVerdict, buildSha7) {
  var verdict = String((lastVerdict && lastVerdict.verdict) || '');
  var reason = String((lastVerdict && lastVerdict.reason) || '');
  var suffix = reason ? ': ' + reason : '';
  if (verdict === 'updated') return { text: 'Up to date · ' + buildSha7, tone: 'ok' };
  if (verdict === 'rolled_back') return { text: 'Update rolled back' + suffix, tone: 'warn' };
  if (verdict === 'manual_intervention') return { text: 'Update failed — needs a manual fix' + suffix, tone: 'warn' };
  if (verdict === 'refused') return { text: 'Update refused' + suffix, tone: 'warn' };
  if (verdict === 'timeout') return { text: 'Update timed out', tone: 'warn' };
  return { text: 'Behind — waits for the next hub commit', tone: 'muted' };
}

// The `origin_sync` line.
// The box syncs itself from origin (the hub never bundles to it), so the only facts worth showing are
// the box's OWN: is the new build running yet, and where does its main stand against origin.
// `n` is printed raw — ahead/behind are integers from `git rev-list --left-right --count`, and the
// "—" keeps a null (no tracking ref yet) from reading as 0.
function machineOriginCount(value) {
  return (value === null || value === undefined || value === '') ? '—' : String(value);
}

// The last sync verdict plus WHEN (relative, via machineAgoText; the ISO string when the stamp is not
// a time we can read; "never" when the box has never recorded one).
function machineOriginLastSync(lastSync) {
  if (!lastSync || typeof lastSync !== 'object') return 'never';
  var verdict = String(lastSync.verdict || '') || 'unknown';
  var at = lastSync.at;
  var ms = Date.parse(String(at == null ? '' : at));
  if (Number.isFinite(ms)) return verdict + ' ' + machineAgoText(ms);
  return verdict + ' ' + (at == null || at === '' ? 'never' : String(at));
}

// `origin_sync` reads the box's own head/runningSha/originSync (the hub row carries them verbatim).
// First match wins; an unknown count is never 0, so "In sync" needs BOTH known.
function machineOriginSyncLine(fleet) {
  var runSha7 = machineFleetSha7(fleet.runningSha);
  var os = fleet.originSync && typeof fleet.originSync === 'object' ? fleet.originSync : {};
  var title = 'running ' + runSha7 + ' · origin ahead/behind '
    + machineOriginCount(os.ahead) + '/' + machineOriginCount(os.behind)
    + ' · last sync ' + machineOriginLastSync(os.lastSync);
  var head = fleet.head == null ? '' : String(fleet.head);
  var running = fleet.runningSha == null ? '' : String(fleet.runningSha);
  var line;
  if (head && running && head !== running) line = { text: 'New build on disk — restarts when idle', tone: 'pending' };
  else if (Number.isInteger(os.behind) && os.behind > 0) line = { text: os.behind + ' behind origin — pulls within 15 min', tone: 'pending' };
  else if (Number.isInteger(os.ahead) && os.ahead > 0) line = { text: os.ahead + ' unpublished — land sync publishes them', tone: 'pending' };
  else line = Number.isInteger(os.ahead) && Number.isInteger(os.behind) ? { text: 'In sync with origin · ' + runSha7, tone: 'ok' } : { text: 'origin position unknown · ' + runSha7, tone: 'muted' };
  return { text: line.text, tone: line.tone, title: title };
}

// Rules in precedence order, first match wins (FLEET_HUB_REASONS, lib/fleet-hub.js). An unknown
// reason falls through to null rather than guessing.
function machineFleetLine(machine) {
  var fleet = machine && machine.fleet;
  if (!fleet || typeof fleet !== 'object') return null;
  var reason = String(fleet.reason || '');
  if (reason === 'unreachable') return null;
  // A self-syncing box has its own line (and its own tooltip) — the hub's `target` is not what
  // its card should be comparing against.
  if (reason === 'origin_sync') return machineOriginSyncLine(fleet);
  var buildSha7 = machineFleetSha7(machine.build && machine.build.sha);
  var targetSha7 = machineFleetSha7(fleet.target);
  var title = 'running ' + buildSha7 + ' · hub ' + targetSha7;
  if (fleet.lastVerdict) {
    var lastReason = String(fleet.lastVerdict.reason || '');
    title += ' · last: ' + String(fleet.lastVerdict.verdict || '') + (lastReason ? ' ' + lastReason : '');
  }
  var line;
  if (reason === 'current') line = { text: 'Up to date · ' + buildSha7, tone: 'ok' };
  else if (reason === 'sending' || reason === 'updating' || fleet.inFlight) line = { text: 'Updating to ' + targetSha7 + '…', tone: 'pending' };
  else if (reason === 'restart_pending') line = { text: 'New build on disk — restarts when idle', tone: 'pending' };
  else if (reason === 'busy') line = { text: 'Behind — waits for idle sessions', tone: 'pending' };
  else if (reason === 'cooldown') line = { text: 'Behind — next update after the 3 h cooldown', tone: 'pending' };
  else if (reason === 'behind' || reason === 'another_box_updating') line = { text: 'Behind — queued', tone: 'pending' };
  else if (reason === 'already_attempted') line = machineFleetVerdictLine(fleet.lastVerdict, buildSha7);
  else if (reason === 'not_git') line = { text: 'Not a git checkout — not auto-updated', tone: 'muted' };
  else if (reason === 'not_main') line = { text: 'Not on main — not auto-updated', tone: 'muted' };
  else if (reason === 'dirty') line = { text: 'Local changes — not auto-updated', tone: 'muted' };
  else if (reason === 'diverged') line = { text: 'Has commits the hub lacks — not auto-updated', tone: 'muted' };
  else return null;
  return { text: line.text, tone: line.tone, title: title };
}
// ── The approval banner ─────────────────────────────────────────────────────────────
/**
 * "This session on <machineName> wants to <verb> on this Mac" — the ONE banner sentence. The
 * summary is NOT part of it: the prompt shows it on its own monospace detail line, so the sentence
 * stays readable and nothing has to fit inside parentheses.
 */
function hubBridgeBannerText(row) {
  var r = row || {};
  return 'This session on ' + hubBridgeMachineName(r) + ' wants to ' + hubBridgeTierVerb(r.tier) + ' on this computer';
}

function hubBridgeBannerHtml(row, opts) {
  // The ruling phrase ("worker
  // asks surface on the lead's tab"): a BROWSER ask is answered per ORIGIN — its own card — never by
  // the read/exec ask's four scope×duration buttons, which would POST a browser grant with no origins
  // at all. The ask surfaces on the lead's own tab on BOTH surfaces (the desktop session pane's
  // `.hub-bridge-banner`, the phone's session-detail `.mp-approval-banner`), so this is the ONE place
  // the shared banner has to route: `machinePendingRowHtml` is the same router the Machines page's
  // pending list uses, and both stylesheets already dress the card inside those two hosts.
  //
  // It also makes the card reachable at all on this machine: a door refusal records its ask against
  // the machine that RUNS the door (this one), and the Machines page renders a block for MEMBER rows
  // only — its own card carries the "1 waiting" badge but no list — so the tab is where the owner
  // answers a local ask.
  if (hubBridgeIsBrowserAsk(row)) return machinePendingRowHtml(row, opts);
  var esc = machineAccessEsc(opts);
  var classes = machineAccessClasses(opts && opts.classes);
  var r = row || {};
  var id = String(r.id || '');
  var summary = String(r.summary || '');
  return '<div class="' + esc(classes.bannerHead) + '">'
    + '<span class="' + esc(classes.icon) + '">' + HUB_BRIDGE_LOCK_SVG + '</span>'
    + '<span class="hub-bridge-banner-text">This session on <b>' + esc(hubBridgeMachineName(r)) + '</b>'
    + ' wants to <b>' + esc(hubBridgeTierVerb(r.tier)) + '</b> on this computer</span>'
    + '<span class="' + esc(classes.tier) + '">' + esc(String(r.tier || '')) + '</span>'
    + '</div>'
    + (summary ? '<code class="' + esc(classes.detail) + '">' + esc(summary) + '</code>' : '')
    + hubBridgeGrantChoicesHtml(r, opts)
    + '<div class="' + esc(classes.foot) + '">'
    + '<span class="' + esc(classes.note) + '">' + esc(HUB_BRIDGE_FOOT_NOTE) + '</span>'
    + '<button type="button" class="' + esc(classes.deny) + '" data-hub-bridge="deny"'
    + ' data-pending-id="' + esc(id) + '">' + esc(HUB_BRIDGE_DENY_LABEL) + '</button>'
    + '</div>';
}

// ── the request bodies ────────────────────────────────────────────────────────────────────
function hubBridgeTrustBody(instanceId, value) {
  var body = { machines: {} };
  body.machines[String(instanceId || '')] = String(value || '');
  return body;
}

function hubBridgeTrustAllBody(on) {
  return { default: on ? 'always' : 'ask' };
}

/**
 * The ask's OWN machine/session/tier is what is granted — never the card's id — and the answer key says
 * which scope and duration. A machine-scope answer carries `'*'` as the caller session; an
 * `always` answer carries `always: true` and no ttl; the 1 h answers carry the clamped ttl. An unknown
 * or missing key is the narrowest grant, so a stale button can never widen a permission.
 */
function hubBridgeGrantBody(row, fallbackMachineId, key) {
  var r = row || {};
  var choice = HUB_BRIDGE_GRANT_CHOICES[key] || HUB_BRIDGE_GRANT_CHOICES['session-hour'];
  var body = {
    machineId: String(r.machineId || fallbackMachineId || ''),
    callerSessionId: choice.scope === 'machine' ? HUB_BRIDGE_ALL_SESSIONS : String(r.callerSessionId || ''),
    tier: String(r.tier || ''),
  };
  if (choice.always) body.always = true;
  else body.ttlSec = MACHINES_PAGE_GRANT_TTL_SEC;
  return body;
}

/**
 * public/js/machine-remote-asks.js — the ask rule,
 * loaded by public/index.html IMMEDIATELY AFTER this file; resolved at CALL time, so no load-order
 * accident can hide it and a realm without it (a bare harness) keeps the local route.
 */
function machineRemoteAsks() {
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    try { return require('./machine-remote-asks.js'); }
    catch (error) { return null; /* expected: the page realm loads it as a classic script, not a require */ }
  }
  return (typeof globalThis === 'object' && globalThis && globalThis.MachineRemoteAsks) || null;
}

/** The merged owner-ask view the need-you inbox holds (GET /api/owner-asks): the ONE list that names a
 * REMOTE machine's asks. No inbox on the page, or an unreadable frame: no rows. */
function hubBridgeOwnerAsks() {
  var inbox = (typeof globalThis === 'object' && globalThis) ? globalThis.CtmOwnerAsks : null;
  var merged = (inbox && typeof inbox.currentMerged === 'function') ? inbox.currentMerged() : null;
  return (merged && Array.isArray(merged.asks)) ? merged.asks : [];
}

/** The merged view's row with this id, or null — the one lookup every surface's own hook id resolves through. */
function hubBridgeOwnerAskRow(id) {
  var module = machineRemoteAsks();
  return (module && typeof module.remoteAskRow === 'function') ? module.remoteAskRow(hubBridgeOwnerAsks(), id) : null;
}

/**
 * The ONE call that answers an ask, as [path, init]. A REMOTE ask row — one from the merged owner-ask
 * view, which names the machine that CHECKS it — is answered by pending id through
 * /api/owner-asks/decide, the route that forwards the owner's answer to that machine. This box's
 * OWN pending ask (the grant store's, whose machineId is the CALLER) keeps the grant route exactly as it
 * was; either answer grants the ask's own tier, so neither changes policy or mesh membership.
 */
function hubBridgeAnswerCall(row, fallbackMachineId, key, selfId) {
  var module = machineRemoteAsks();
  var remote = (module && typeof module.remoteAskAnswerCall === 'function')
    ? module.remoteAskAnswerCall(row, selfId, key) : null;
  return remote || ['/api/hub-bridge/grants', { method: 'POST', body: hubBridgeGrantBody(row, fallbackMachineId, key) }];
}

function hubBridgeRevokeBody(instanceId, callerSessionId, tier) {
  return {
    machineId: String(instanceId || ''),
    callerSessionId: String(callerSessionId || ''),
    tier: String(tier || ''),
  };
}

function hubBridgeDenyPath(pendingId) {
  return '/api/hub-bridge/pending/' + encodeURIComponent(String(pendingId || '')) + '/deny';
}

/** The same rule for Deny — the decide route for an ask row (so a surface holding a pending id
 * never has to know which store it belongs to), the grant store's own deny path for everything else. */
function hubBridgeDenyCall(id, selfId) {
  var module = machineRemoteAsks();
  var row = hubBridgeOwnerAskRow(id);
  var remote = (module && row) ? module.remoteAskAnswerCall(row, selfId, { decision: 'deny' }) : null;
  return remote || [hubBridgeDenyPath(id), { method: 'POST', body: {} }];
}

/** The local-store grant heading (the rows under it live in THIS box's store, keyed by the calling
 * machine — lib/hub-bridge-access.js). Pure; the caller passes its escaper. */
function hubBridgeLocalGrantsHeadingHtml(machineName, esc) {
  var e = machineAccessEsc({ esc: esc });
  var name = String(machineName == null ? '' : machineName).trim() || 'this machine';
  return '<div class="hub-bridge-local-grants" data-local-grants-for="' + e(name) + '">'
    + 'What ' + e(name) + ' may do on this box</div>';
}

/** One card's access body — the local-store heading, the grants block the page already
 * built, then "Waiting on <machine>" for that machine's OWN asks from the merged view. */
function hubBridgeCardAccessHtml(machine, blockHtml, asks, esc) {
  var m = machine || {};
  var id = String(m.instanceId || '');
  var name = typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(m, CTMMachineLabel.ANOTHER) : (String(m.displayName || '').trim() || id);
  var module = machineRemoteAsks();
  var section = (module && typeof module.remoteAsksSectionHtml === 'function' && typeof module.remoteAsksFor === 'function')
    ? module.remoteAsksSectionHtml(name, module.remoteAsksFor(id, asks), esc) : '';
  return hubBridgeLocalGrantsHeadingHtml(name, esc) + String(blockHtml || '') + section;
}

// "machine folders" helpers:
// one DOM-free copy of "recency-ordered folders of a machine" and "default folder for a machine",
// shared by the desktop picker and the phone. Pure — no DOM, network, timer or clock read.

// Activity ms of one recent-sessions row or mirror-session meta. Field order mirrors
// server.js _recentSessionActivityMs (lastMessageAt, lastActivityAt, activityAt, modifiedAt,
// fileModifiedAt, timestamp) plus lastActivity for hub mirror-session meta. A finite number > 0
// is ms as-is; a non-empty string is Date.parse'd; the first usable wins; none -> 0.
function machineFolderActivityMs(row) {
  if (!row || typeof row !== 'object') return 0;
  var fields = ['lastMessageAt', 'lastActivityAt', 'activityAt', 'modifiedAt', 'fileModifiedAt', 'timestamp', 'lastActivity'];
  for (var i = 0; i < fields.length; i++) {
    var value = row[fields[i]];
    if (typeof value === 'number') {
      if (Number.isFinite(value) && value > 0) return value;
      continue;
    }
    if (typeof value === 'string' && value) {
      var ms = Date.parse(value);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  }
  return 0;
}

// Recency-ordered distinct folders of ONE machine.
//   recentRows: rows from GET /api/recent-sessions?…&machine=M&owner=self (path = row.cwd || row.project)
//   mirrorMetas: meta objects of hub state.sessions with meta.machine === M (path = meta.cwd)
// Paths are normalized by stripping trailing '/' (a lone '/' stays '/'); duplicates keep the max
// activity. Rows without a non-empty string path are skipped. Non-array input is treated as [].
// Returns [{ path, latest, worktree }] sorted latest desc, then path asc.
function machineRecentFolders(recentRows, mirrorMetas) {
  var byPath = new Map();
  function add(rawPath, row) {
    if (typeof rawPath !== 'string' || !rawPath) return;
    var path = rawPath.replace(/\/+$/, '');
    if (!path) path = '/';
    var latest = machineFolderActivityMs(row);
    var current = byPath.get(path);
    if (current && current.latest >= latest) return;
    byPath.set(path, { path: path, latest: latest });
  }
  (Array.isArray(recentRows) ? recentRows : []).forEach(function(row) {
    if (!row || typeof row !== 'object') return;
    add(row.cwd || row.project, row);
  });
  (Array.isArray(mirrorMetas) ? mirrorMetas : []).forEach(function(meta) {
    if (!meta || typeof meta !== 'object') return;
    add(meta.cwd, meta);
  });
  var worktreeRe = /\/\.(?:claude|memda)\/worktrees\//;
  var folders = Array.from(byPath.values()).map(function(entry) {
    return { path: entry.path, latest: entry.latest, worktree: worktreeRe.test(entry.path) };
  });
  folders.sort(function(a, b) {
    if (b.latest !== a.latest) return b.latest - a.latest;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  return folders;
}

// First non-worktree folder's path, else the first folder's path, else ''.
function machineLastUsedFolder(folders) {
  if (!Array.isArray(folders) || !folders.length) return '';
  for (var i = 0; i < folders.length; i++) {
    var entry = folders[i];
    if (entry && entry.worktree === false) return entry.path || '';
  }
  return (folders[0] && folders[0].path) || '';
}

// Longest-prefix project key for cwd (moved verbatim from session-commands.js:1576-1586,
// localProjectKeyFor; the desktop keeps calling it by the same global name).
function localProjectKeyFor(cwd, keyPath) {
  var target = String(cwd || '').replace(/\/+$/, '');
  var best = '';
  var bestLen = -1;
  Object.keys(keyPath || {}).forEach(function(key) {
    var root = String(keyPath[key] || '').replace(/\/+$/, '');
    if (!root || (target !== root && target.indexOf(root + '/') !== 0)) return;
    if (root.length > bestLen) { best = key; bestLen = root.length; }
  });
  return best;
}

// The box row whose gitRemoteKey === localKey ('' localKey never matches). Returns its path or ''.
function machineSameRepoPath(localKey, boxRows) {
  if (!localKey) return '';
  var rows = Array.isArray(boxRows) ? boxRows : [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i] || {};
    if (String(row.gitRemoteKey || '') !== localKey) continue;
    var path = row.path || row.cwd;
    if (typeof path === 'string' && path) return path;
  }
  return '';
}

// Returns { path, reason } with reason 'same-repo' | 'last-used' | ''.
//   localKey: '' when no local project / unknown; boxRows: box /api/projects rows; folders: machineRecentFolders(...)
function machineDefaultFolder(opts) {
  var o = opts || {};
  var same = machineSameRepoPath(o.localKey, o.boxRows);
  if (same) return { path: same, reason: 'same-repo' };
  var last = machineLastUsedFolder(o.folders);
  if (last) return { path: last, reason: 'last-used' };
  return { path: '', reason: '' };
}

// The hint text for a decided default (desktop and phone use the same words); null when no reason.
function machineDefaultFolderHint(result, name, localKey) {
  var reason = result && result.reason;
  if (reason === 'same-repo') return 'Same repository found on ' + name + '.';
  if (reason === 'last-used') {
    if (localKey) return "No checkout on " + name + " carries this project's git remote — showing the folder you last used there.";
    return 'Last folder used on ' + name + '.';
  }
  return null;
}

// The keys one surface binds for the delegated listeners above: the trust select and the page switch
// are `change`, the three actions are `click`.
var HUB_BRIDGE_TRUST_HOOK = '[data-hub-bridge-trust], [data-hub-bridge-trust-all]';
var HUB_BRIDGE_ACTION_HOOK = '[data-hub-bridge]';

// History observations survive failed or out-of-order reads, while their window keeps moving.
function machineHistoryResult(previous, next, now) {
  if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError('history clock must be positive integer milliseconds');
  var valid = function (row) {
    return row && typeof row === 'object' && Number.isSafeInteger(row.at) && row.at > 0 && row.at <= now && row.at >= now - 86400000;
  };
  var before = (previous && previous.history) || {};
  var incoming = (next && next.history) || {};
  var previousStamp = Number.isFinite(before.checkedAt) && before.checkedAt >= 0 ? before.checkedAt : 0;
  var nextStamp = Number.isFinite(incoming.checkedAt) && incoming.checkedAt >= 0 ? incoming.checkedAt : now;
  var previousRows = machineHistoryRows(previous).filter(valid);
  var nextRows = machineHistoryRows(next).filter(valid);
  var older = !!next && nextStamp < previousStamp;
  var ordered = older ? nextRows.concat(previousRows) : previousRows.concat(nextRows);
  var byAt = Object.create(null);
  ordered.forEach(function (row) { byAt[row.at] = row; });
  var samples = Object.keys(byAt).map(function (key) { return byAt[key]; }).sort(function (a, b) { return a.at - b.at; }).slice(-1440);
  var state;
  if (!next || incoming.state === 'unavailable') state = samples.length ? 'cached' : 'unavailable';
  else if (!nextRows.length) state = samples.length ? 'cached' : 'empty';
  else state = older ? (before.state || 'cached') : (incoming.state === 'cached' ? 'cached' : 'live');
  var base = next || previous || {};
  var latest = samples.length ? samples[samples.length - 1] : null;
  if (valid(base.latest) && (!latest || base.latest.at > latest.at)) latest = base.latest;
  return Object.assign({}, base, { samples: samples, latest: latest, history: Object.assign({}, incoming, {
    state: state, checkedAt: next ? Math.max(previousStamp, nextStamp) : previousStamp,
    lastSampleAt: samples.length ? samples[samples.length - 1].at : 0
  }) });
}

function machineHistorySparkline(values, history) {
  var meta = (history && history.history) || {};
  return sparklineSvg(values, { emptyLabel: history == null ? 'Loading…' : (meta.state === 'unavailable' ? 'Unavailable' : 'No samples') });
}

/**
 * The chart-history
 * notice as a TOOLTIP LINE, not a chip. The reader used to meet "History delayed" as a third
 * always-visible freshness text on a stale card; the card now carries one ⓘ whose tooltip lists it.
 * Returns '' unless the host sample history is the cached copy; the name is kept for its callers.
 */
function machineHistoryNoteHtml(history) {
  var meta = (history && history.history) || {};
  if (meta.state !== 'cached') return '';
  var date = Number.isFinite(meta.lastSampleAt) && meta.lastSampleAt > 0 ? new Date(meta.lastSampleAt) : null;
  if (!date || !Number.isFinite(date.getTime())) return 'Chart history is cached; live updates are delayed.';
  return 'Chart history cached through ' + date.toISOString() + '.';
}

/**
 * The ONE info icon shared by the card (desktop + phone). A focusable ⓘ trigger
 * whose tooltip carries `lines`, shown by CSS on :hover / :focus-within of the `.machine-info`
 * wrapper, or '' when there is nothing to say — a healthy card grows nothing. The lines are PLAIN
 * TEXT and are escaped here; the caller names the tooltip (`id`) and counts its lines (`label`).
 * @param {string[]} lines
 * @param {{id?: string, label?: string}} [opts]
 */
function machineInfoIconHtml(lines, opts) {
  var list = (Array.isArray(lines) ? lines : []).map(function (line) { return String(line == null ? '' : line); })
    .filter(function (line) { return line !== ''; });
  if (!list.length) return '';
  var options = opts || {};
  var id = String(options.id || 'machine-info-tip');
  var label = String(options.label || (list.length + ' machine notice' + (list.length === 1 ? '' : 's')));
  return '<span class="machine-info">'
    + '<button type="button" class="machine-info-icon" aria-describedby="' + machineEscape(id) + '" aria-label="' + machineEscape(label) + '">ⓘ</button>'
    + '<span class="machine-info-tip" id="' + machineEscape(id) + '" role="tooltip">'
    + list.map(function (line) { return '<div class="machine-info-line">' + machineEscape(line) + '</div>'; }).join('')
    + '</span></span>';
}

// ── Correction (lead browser check): the ONE tooltip positioner/dismisser ─────
// The tooltip is `position: fixed` and placed by JS, because `position: absolute` inside the card or
// the sidebar runs off the viewport: on the card the ⓘ sits at the far LEFT of the Details block (the
// text ran off the left edge), and in the Recent Sessions header the sidebar clipped the bottom line.
// Fixed coordinates are computed from the trigger's own rect when the tooltip opens, clamped 8px inside
// the viewport horizontally, and flipped above the icon when there is no room below.
//
// ONE delegated watcher owns both surfaces (the card, desktop and phone, and the Recent pane's own ⓘ):
// it is installed once per document and attaches nothing per element, so a re-render can never stack a
// second listener. It installs ITSELF at load on both pages — every page that renders a `.machine-info`
// loads this file — so no call site has to remember it.
var MACHINE_INFO_TIP_MARGIN = 8;
var MACHINE_INFO_TIP_GAP = 4;
var MACHINE_INFO_DISMISSED_CLASS = 'machine-info-dismissed';

/**
 * The placement math, on its own so it can be tested without a browser: where a fixed-position tooltip
 * goes for a trigger rect. Left-aligned with the trigger, clamped so the tooltip keeps `margin` px inside
 * the viewport on both sides; below the trigger, flipped above it when the space below cannot hold it
 * and the space above can. A viewport dimension of 0 (unknown) skips that axis' clamping.
 * @param {{left:number, top:number, right:number, bottom:number}} trigger  the trigger's rect
 * @param {{width:number, height:number}} tip  the tooltip's measured size
 * @param {{width:number, height:number}} viewport  the window's inner size
 * @param {number} [margin]  px kept clear of the viewport edges (default 8)
 * @returns {{left:number, top:number, placement:'below'|'above'}}
 */
function machineInfoTipPlacement(trigger, tip, viewport, margin) {
  var m = Number.isFinite(Number(margin)) ? Number(margin) : MACHINE_INFO_TIP_MARGIN;
  var rect = trigger || {};
  var size = tip || {};
  var view = viewport || {};
  var tipW = Math.max(0, Number(size.width) || 0);
  var tipH = Math.max(0, Number(size.height) || 0);
  var vw = Math.max(0, Number(view.width) || 0);
  var vh = Math.max(0, Number(view.height) || 0);
  var left = Number(rect.left) || 0;
  var below = (Number(rect.bottom) || 0) + MACHINE_INFO_TIP_GAP;
  var above = (Number(rect.top) || 0) - tipH - MACHINE_INFO_TIP_GAP;
  var placement = 'below';
  var top = below;
  if (vh > 0 && below + tipH > vh - m && above >= m) {
    placement = 'above';
    top = above;
  }
  if (vw > 0) left = Math.min(Math.max(left, m), Math.max(m, vw - tipW - m));
  if (vh > 0) top = Math.min(Math.max(top, m), Math.max(m, vh - tipH - m));
  return { left: left, top: top, placement: placement };
}

/** The `.machine-info` wrapper a node sits in, or null — the delegation seam for every event below. */
function machineInfoTipHost(node) {
  return node && typeof node.closest === 'function' ? node.closest('.machine-info') : null;
}

/**
 * Place ONE wrapper's tooltip. A `display:none` tooltip measures 0×0, so it is measured visible but
 * not painted and handed straight back to the CSS rule that decides whether it shows (`:hover` /
 * `:focus-within`) — JS owns coordinates only, never visibility, except the dismissal class Escape adds.
 */
function machineInfoTipPlace(host) {
  if (!host || typeof host.querySelector !== 'function') return;
  var tip = host.querySelector('.machine-info-tip');
  var btn = host.querySelector('.machine-info-icon');
  var doc = host.ownerDocument;
  if (!tip || !btn || !doc || typeof tip.getBoundingClientRect !== 'function' || typeof btn.getBoundingClientRect !== 'function') return;
  var view = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  if (!view) return;
  var display = tip.style.display;
  tip.style.display = 'block';
  tip.style.visibility = 'hidden';
  var size = tip.getBoundingClientRect();
  var rect = btn.getBoundingClientRect();
  var where = machineInfoTipPlacement(rect, size, { width: view.innerWidth, height: view.innerHeight });
  tip.style.display = display;
  tip.style.visibility = '';
  tip.style.left = where.left + 'px';
  tip.style.top = where.top + 'px';
  tip.setAttribute('data-placement', where.placement);
}

/**
 * The wrapper the reader is currently ON: the focused one first, then the hovered one. Escape must
 * never touch a wrapper the reader is not on — the tooltip is only VISIBLE on one of them, and hiding
 * the others left their cards unable to show a tooltip again until the pointer left.
 * `:hover` needs a real matcher, so the pointer branch is best-effort and never throws.
 */
function machineInfoTipOpenHost(doc) {
  if (!doc) return null;
  var focused = machineInfoTipHost(doc.activeElement);
  if (focused) return focused;
  if (typeof doc.querySelectorAll !== 'function') return null;
  var hosts = doc.querySelectorAll('.machine-info');
  for (var i = 0; i < hosts.length; i++) {
    var host = hosts[i];
    if (host && typeof host.matches === 'function' && host.matches(':hover')) return host;
  }
  return null;
}

/** Documents already carrying the watcher — a second call (or a re-render) never stacks one. */
var machineInfoTipWatched = [];

/**
 * WCAG 1.4.13 dismissible + hoverable: Escape hides the tooltip the reader is on (hover-opened ones
 * have no focus to key off, so this is a document listener), and the dismissal is released the moment
 * the pointer or the focus leaves that wrapper — moving between the icon and the tooltip itself does
 * not release it, so the pointer may travel onto the text.
 */
function machineInfoTipWatch(doc) {
  if (!doc || typeof doc.addEventListener !== 'function' || machineInfoTipWatched.indexOf(doc) !== -1) return;
  machineInfoTipWatched.push(doc);
  doc.addEventListener('mouseover', function (event) {
    var host = machineInfoTipHost(event && event.target);
    if (host) machineInfoTipPlace(host);
  });
  doc.addEventListener('focusin', function (event) {
    var host = machineInfoTipHost(event && event.target);
    if (host) machineInfoTipPlace(host);
  });
  function release(event) {
    var host = machineInfoTipHost(event && event.target);
    if (!host || !host.classList) return;
    var to = event.relatedTarget;
    if (to && typeof host.contains === 'function' && host.contains(to)) return;
    host.classList.remove(MACHINE_INFO_DISMISSED_CLASS);
  }
  doc.addEventListener('mouseout', release);
  doc.addEventListener('focusout', release);
  doc.addEventListener('keydown', function (event) {
    if (!event || event.key !== 'Escape') return;
    var open = machineInfoTipOpenHost(doc);
    if (open && open.classList) open.classList.add(MACHINE_INFO_DISMISSED_CLASS);
  });
}

// Self-install: both pages (public/index.html, public/m/index.html) load this file, so the watcher
// exists wherever a `.machine-info` can be rendered. A DOM-less load (node) is a no-op.
if (typeof document !== 'undefined' && document) machineInfoTipWatch(document);

// ── "memory and history sync paused" ──────────────────────────────────────────────────────
// A peer on another BUILD FAMILY refuses every memory / conversation / population-history exchange
// (`packages/shared/storage-brand.js` answers 409 storage_brand_mismatch), so the hub keeps the row it serves
// its last sync verdict as `memorySync.state` (`lib/api/machines/parts/01-self-hub.js`, read from
// `lib/memory-sync.js`'s per-member module state). The row is otherwise healthy — online, probed, up
// to date — while its memory and history never move, so this is the ONE plain line that says why.
//
// Display only: it reads the row, renders text and nothing else — no fetch, no write, no clock, no
// storage. `data-machine-sync-paused` is the hook a spec (or the phone's own delegated listener) finds
// it by; the desktop card's `data-el` census id is the caller's to place, exactly as for the away note.
var MACHINE_SYNC_PAUSED_STATE = 'brand_mismatch';
var MACHINE_SYNC_PAUSED_TEXT = 'Memory and history sync paused: this machine runs a different build family.';

/** The row's own sync verdict, or ''. */
function machineMemorySyncState(machine) {
  var sync = machine && machine.memorySync && typeof machine.memorySync === 'object' ? machine.memorySync : null;
  return String((sync && sync.state) || '');
}

/** True only for a row whose own sync verdict is the cross-family refusal. */
function machineMemorySyncPaused(machine) {
  return machineMemorySyncState(machine) === MACHINE_SYNC_PAUSED_STATE;
}

// The CONVERSATION leg's window exclusion — a SECOND paused-style state, with its own line.
// A peer the open brand window names is refused on the conversation leg only (`lib/memory-sync.js`
// reports 'excluded_window'), while memory sync to the same peer goes on as normal. Saying "memory and
// history sync paused" here would be a false statement about the row, so the two states stay distinct:
// this one names the conversation leg, and only it.
var MACHINE_CONVERSATION_EXCLUDED_STATE = 'excluded_window';
var MACHINE_CONVERSATION_EXCLUDED_TEXT = 'Conversation history is paused: this machine is excluded during a brand window.';

/** True only for a row whose own sync verdict is the conversation leg's window exclusion. */
function machineConversationExcluded(machine) {
  return machineMemorySyncState(machine) === MACHINE_CONVERSATION_EXCLUDED_STATE;
}

// The THIRD paused-style state —
// the replication alarm. A peer whose own sync direction (this box -> the peer, or the primary's feed
// to it) has failed for a day reads `state: 'stalled'` from its row (`lib/api/machines/parts/01-self-hub.js`,
// fed by `lib/replication-outcomes.js`), with `since` naming the instant the stall is measured from:
// its last success, or its first failure when it has never succeeded. A member's upload to the
// primary can fail on every attempt while the row still reads healthy; the point of
// this line is that the row now says so AND says for how long.
//
// Display only, and CLOCK-FREE BY DEFAULT: the hours come from the caller's `now` when it passes one, and
// with no `now` the line stays the bare "sync stalled" — a presenter never reads the clock behind a
// spec's back. `data-machine-sync-stalled` is the hook a spec (or the phone's delegated listener) finds it by.
var MACHINE_SYNC_STALLED_STATE = 'stalled';
var MACHINE_SYNC_STALLED_TEXT = 'sync stalled';
var MACHINE_SYNC_STALLED_HOUR_MS = 60 * 60 * 1000;

/** True only for a row whose own sync verdict is the replication stall alarm. */
function machineMemorySyncStalled(machine) {
  return machineMemorySyncState(machine) === MACHINE_SYNC_STALLED_STATE;
}

/** Whole hours the row names as stalled — `Math.floor` of the elapsed hours, never negative — or null
 *  when the row names no readable `since` or the caller passed no clock. */
function machineMemorySyncStalledHours(machine, now) {
  var sync = machine && machine.memorySync && typeof machine.memorySync === 'object' ? machine.memorySync : null;
  var since = sync && typeof sync.since === 'string' ? sync.since : '';
  if (!since) return null;
  var started = Date.parse(since);
  var at = Number(now);
  if (!Number.isFinite(started) || !Number.isFinite(at) || at < started) return null;
  return Math.floor((at - started) / MACHINE_SYNC_STALLED_HOUR_MS);
}

/** The row's stalled line: "sync stalled 26 h" when the caller passes a clock and the row names `since`,
 *  else the bare "sync stalled". */
function machineMemorySyncStalledLabel(machine, now) {
  var hours = machineMemorySyncStalledHours(machine, now);
  return hours === null ? MACHINE_SYNC_STALLED_TEXT : MACHINE_SYNC_STALLED_TEXT + ' ' + hours + ' h';
}

/** The Machines card status for a paused, excluded or stalled row (the card's "Online" rung asks this
 *  first), else null. Clock-free: the stalled line here is the bare one; the row's own note html carries
 *  the hours when the caller passes a clock. */
function machineMemorySyncPausedStatus(machine) {
  if (machineMemorySyncPaused(machine)) return { text: MACHINE_SYNC_PAUSED_TEXT, tone: 'warn', section: '' };
  if (machineConversationExcluded(machine)) return { text: MACHINE_CONVERSATION_EXCLUDED_TEXT, tone: 'warn', section: '' };
  if (machineMemorySyncStalled(machine)) return { text: MACHINE_SYNC_STALLED_TEXT, tone: 'warn', section: '' };
  return null;
}

/** The line itself, or '' for every other row. `opts` is `{ esc, className, now }` (all optional). */
function machineMemorySyncNoteHtml(machine, opts) {
  var o = opts || {};
  var hook = '';
  var line = '';
  if (machineMemorySyncPaused(machine)) {
    line = MACHINE_SYNC_PAUSED_TEXT;
    hook = 'data-machine-sync-paused="true"';
  } else if (machineConversationExcluded(machine)) {
    line = MACHINE_CONVERSATION_EXCLUDED_TEXT;
    hook = 'data-machine-conversation-excluded="true"';
  } else if (machineMemorySyncStalled(machine)) {
    line = machineMemorySyncStalledLabel(machine, o.now);
    hook = 'data-machine-sync-stalled="true"';
  }
  if (!line) return '';
  var esc = machineAccessEsc(o);
  var className = typeof o.className === 'string' && o.className ? o.className : 'mpc-note mp-note';
  return '<div class="' + esc(className) + '" ' + hook + '>' + esc(line) + '</div>';
}

// The ONE "am I in a pool" fact, per page — 'd' desktop, 'm' phone — kept
// here so the card note, the Leave predicate and the member list are one call each. The pool FILE
// decides (status.hasPool), never the registry row count; the chip prefix is the only per-page difference.
var machinePoolStatusByPage = { d: null, m: null };
function machinePoolSetStatus(page, status) { machinePoolStatusByPage[page] = (status && typeof status.hasPool === 'boolean') ? status : null; }
function machinePoolHasPool(page) { var s = machinePoolStatusByPage[page]; return !!(s && s.hasPool); }
function machinePoolMembers(page) { var s = machinePoolStatusByPage[page]; return ((s && s.members) || []).filter(function (m) { return m && m.kind === 'pool'; }); }
function machinePoolNoteText(page) { if (!machinePoolHasPool(page)) return 'Not in a pool yet'; var n = machinePoolMembers(page).length; return 'In a pool with ' + n + ' other machine' + (n === 1 ? '' : 's'); }
function machinePoolListHtml(page, esc) {
  var members = machinePoolMembers(page), p = page === 'm' ? 'mp' : 'mpc';
  if (!machinePoolHasPool(page) || !members.length) return '';
  return '<div class="' + p + '-pool-list" role="list">' + members.map(function (m) {
    return '<div class="' + p + '-pool-member" data-member-id="' + esc(m.instanceId) + '" role="listitem"><span class="' + p + '-pool-name">' + esc(typeof CTMMachineLabel !== 'undefined' ? CTMMachineLabel.nameOf(m, CTMMachineLabel.ANOTHER) : (m.name || '')) + '</span>' + [m.kind, m.credential, m.route && m.route.kind, m.trustHere].concat(m.problems || []).filter(Boolean).map(function (c) { return '<span class="' + p + '-cred">' + esc(c) + '</span>'; }).join('') + '</div>';
  }).join('') + '</div>';
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    machinePoolSetStatus: machinePoolSetStatus, machinePoolHasPool: machinePoolHasPool, machinePoolMembers: machinePoolMembers,
    machinePoolNoteText: machinePoolNoteText, machinePoolListHtml: machinePoolListHtml,
    MACHINE_STATS_STALE_MS: MACHINE_STATS_STALE_MS,
    MACHINE_RECENT_MS: MACHINE_RECENT_MS,
    MACHINE_PICKER_CARD_LIMIT: MACHINE_PICKER_CARD_LIMIT,
    MACHINES_PAGE_PAIR_PREFIX: MACHINES_PAGE_PAIR_PREFIX,
    MACHINES_PAGE_CODE_ALPHABET: MACHINES_PAGE_CODE_ALPHABET,
    MACHINES_PAGE_CODE_LENGTH: MACHINES_PAGE_CODE_LENGTH,
    machineHealthLabel: machineHealthLabel,
    machineAgoText: machineAgoText,
    machineLastSeenText: machineLastSeenText,
    machineIsOffline: machineIsOffline,
    machineIsFavorite: machineIsFavorite,
    machineIsHidden: machineIsHidden,
    machinePickerOrder: machinePickerOrder,
    machineSearchText: machineSearchText,
    machineLoadLine: machineLoadLine,
    machinePickerGroupRows: machinePickerGroupRows,
    machinePoolOrigin: machinePoolOrigin,
    machinePoolSignInOrigin: machinePoolSignInOrigin,
    sparklineSvg: sparklineSvg,
    machineHistoryResult: machineHistoryResult,
    machineHistorySparkline: machineHistorySparkline,
    machineHistoryNoteHtml: machineHistoryNoteHtml,
    machineInfoIconHtml: machineInfoIconHtml,
    machineInfoTipPlacement: machineInfoTipPlacement,
    machineInfoTipWatch: machineInfoTipWatch,
    MACHINE_INFO_TIP_MARGIN: MACHINE_INFO_TIP_MARGIN,
    MACHINE_INFO_DISMISSED_CLASS: MACHINE_INFO_DISMISSED_CLASS,
    machineMemorySyncState: machineMemorySyncState,
    machineMemorySyncPaused: machineMemorySyncPaused,
    machineMemorySyncNoteHtml: machineMemorySyncNoteHtml,
    machineMemorySyncPausedStatus: machineMemorySyncPausedStatus,
    machineConversationExcluded: machineConversationExcluded,
    machineMemorySyncStalled: machineMemorySyncStalled,
    machineMemorySyncStalledHours: machineMemorySyncStalledHours,
    machineMemorySyncStalledLabel: machineMemorySyncStalledLabel,
    MACHINE_SYNC_STALLED_STATE: MACHINE_SYNC_STALLED_STATE,
    MACHINE_SYNC_STALLED_TEXT: MACHINE_SYNC_STALLED_TEXT,
    MACHINE_SYNC_PAUSED_STATE: MACHINE_SYNC_PAUSED_STATE,
    MACHINE_SYNC_PAUSED_TEXT: MACHINE_SYNC_PAUSED_TEXT,
    MACHINE_CONVERSATION_EXCLUDED_STATE: MACHINE_CONVERSATION_EXCLUDED_STATE,
    MACHINE_CONVERSATION_EXCLUDED_TEXT: MACHINE_CONVERSATION_EXCLUDED_TEXT,
    machinesNormalizeCode: machinesNormalizeCode,
    machinesFormatCode: machinesFormatCode,
    machinesBase64UrlDecode: machinesBase64UrlDecode,
    decodePairingStringClient: decodePairingStringClient,
    machinesAddPreview: machinesAddPreview,
    // The machine-access presenters moved to public/js/machine-access-shared.js (this file's
    // 1500-line cap); they are loaded after this file and consume its helpers, never the other way.
    MACHINE_AGENT_LABELS: MACHINE_AGENT_LABELS,
    machineHistoryRows: machineHistoryRows,
    machineCpuSeries: machineCpuSeries,
    machineMemSeries: machineMemSeries,
    machineMemoryPct: machineMemoryPct,
    machineLastValue: machineLastValue,
    machineFormatBytes: machineFormatBytes,
    machineFormatPct: machineFormatPct,
    machineMemoryText: machineMemoryText,
    machineMemoryTitle: machineMemoryTitle,
    machineCtmText: machineCtmText,
    machineCtmTitle: machineCtmTitle,
    machineMemoryCtmFactsHtml: machineMemoryCtmFactsHtml,
    machineAuditQuery: machineAuditQuery,
    machineLoadAccessAudits: machineLoadAccessAudits,
    machineAgentText: machineAgentText,
    machineTaskLine: machineTaskLine,
    machineGpuText: machineGpuText,
    machinePowerText: machinePowerText,
    MACHINE_FLEET_UNKNOWN_SHA: MACHINE_FLEET_UNKNOWN_SHA,
    machineFleetSha7: machineFleetSha7,
    machineFleetVerdictLine: machineFleetVerdictLine,
    machineFleetLine: machineFleetLine,
    // hub-bridge access
    MACHINES_PAGE_AUDIT_LIMIT: MACHINES_PAGE_AUDIT_LIMIT,
    MACHINES_PAGE_TRUST_VALUES: MACHINES_PAGE_TRUST_VALUES,
    MACHINES_PAGE_TRUST_DEFAULT: MACHINES_PAGE_TRUST_DEFAULT,
    MACHINES_PAGE_GRANT_TTL_SEC: MACHINES_PAGE_GRANT_TTL_SEC,
    HUB_BRIDGE_ALL_SESSIONS: HUB_BRIDGE_ALL_SESSIONS,
    HUB_BRIDGE_GRANT_GROUPS: HUB_BRIDGE_GRANT_GROUPS,
    HUB_BRIDGE_GRANT_CHOICES: HUB_BRIDGE_GRANT_CHOICES,
    HUB_BRIDGE_TIER_VERBS: HUB_BRIDGE_TIER_VERBS,
    HUB_BRIDGE_FOOT_NOTE: HUB_BRIDGE_FOOT_NOTE,
    HUB_BRIDGE_DENY_LABEL: HUB_BRIDGE_DENY_LABEL,
    HUB_BRIDGE_REVOKE_LABEL: HUB_BRIDGE_REVOKE_LABEL,
    MACHINE_ACCESS_CLASSES: MACHINE_ACCESS_CLASSES,
    MACHINE_ACCESS_CLASSES_PHONE: MACHINE_ACCESS_CLASSES_PHONE,
    HUB_BRIDGE_TRUST_HOOK: HUB_BRIDGE_TRUST_HOOK,
    HUB_BRIDGE_ACTION_HOOK: HUB_BRIDGE_ACTION_HOOK,
    machineAccessClasses: machineAccessClasses,
    machineEscape: machineEscape,
    machineSpanText: machineSpanText,
    machineShortId: machineShortId,
    machineEffectiveTrust: machineEffectiveTrust,
    machineTrustOptionsHtml: machineTrustOptionsHtml,
    machineTrustSelectHtml: machineTrustSelectHtml,
    machineTrustAllHtml: machineTrustAllHtml,
    machineGrantRowHtml: machineGrantRowHtml,
    machinePendingRowHtml: machinePendingRowHtml,
    // The browser grant card, its own actions, and the Chrome row's reader/painter.
    hubBridgeIsBrowserAsk: hubBridgeIsBrowserAsk,
    hubBridgeBrowserOrigins: hubBridgeBrowserOrigins,
    hubBridgeBrowserGrantBody: hubBridgeBrowserGrantBody,
    machineBrowserPendingRowHtml: machineBrowserPendingRowHtml,
    machineBrowserAddHtml: machineBrowserAddHtml,
    machineBrowserNewCardHtml: machineBrowserNewCardHtml,
    machineBrowserCardValues: machineBrowserCardValues,
    machineBrowserBind: machineBrowserBind,
    machineChromeRowHtml: machineChromeRowHtml,
    machineChromeRowPaint: machineChromeRowPaint,
    machineChromeDoorPaint: machineChromeDoorPaint,
    machineChromeDoorReset: machineChromeDoorReset,
    MACHINE_CHROME_STATUS_PATH: MACHINE_CHROME_STATUS_PATH,
    machineAuditRowHtml: machineAuditRowHtml,
    machineAuditSummaryFields: machineAuditSummaryFields,
    machineAuditSummaryText: machineAuditSummaryText,
    machineAuditSectionHtml: machineAuditSectionHtml,
    machineAuditBind: machineAuditBind,
    machineHubBridgeWatchPanes: machineHubBridgeWatchPanes,
    MACHINES_PAGE_CLEAR_LABEL: MACHINES_PAGE_CLEAR_LABEL,
    MACHINE_AUDIT_DETAILS_HOOK: MACHINE_AUDIT_DETAILS_HOOK,
    MACHINE_AUDIT_CLEAR_HOOK: MACHINE_AUDIT_CLEAR_HOOK,
    machineAccessBlockHtml: machineAccessBlockHtml,
    machineAccessRowsFor: machineAccessRowsFor,
    machinePendingBlockHtml: machinePendingBlockHtml,
    hubBridgeBannerText: hubBridgeBannerText,
    hubBridgeTierVerb: hubBridgeTierVerb,
    hubBridgeMachineName: hubBridgeMachineName,
    hubBridgeGrantTitle: hubBridgeGrantTitle,
    hubBridgeGrantChoicesHtml: hubBridgeGrantChoicesHtml,
    hubBridgeBannerHtml: hubBridgeBannerHtml,
    hubBridgeTrustBody: hubBridgeTrustBody,
    hubBridgeTrustAllBody: hubBridgeTrustAllBody,
    hubBridgeGrantBody: hubBridgeGrantBody,
    hubBridgeAnswerCall: hubBridgeAnswerCall,
    hubBridgeRevokeBody: hubBridgeRevokeBody,
    hubBridgeDenyPath: hubBridgeDenyPath,
    // The remote-ask rule both surfaces
    // share. The rule itself is public/js/machine-remote-asks.js, resolved at call time.
    machineRemoteAsks: machineRemoteAsks, hubBridgeOwnerAsks: hubBridgeOwnerAsks,
    hubBridgeOwnerAskRow: hubBridgeOwnerAskRow, hubBridgeDenyCall: hubBridgeDenyCall,
    hubBridgeLocalGrantsHeadingHtml: hubBridgeLocalGrantsHeadingHtml, hubBridgeCardAccessHtml: hubBridgeCardAccessHtml,
    // Machine folders
    machineFolderActivityMs: machineFolderActivityMs,
    machineRecentFolders: machineRecentFolders,
    machineLastUsedFolder: machineLastUsedFolder,
    localProjectKeyFor: localProjectKeyFor,
    machineSameRepoPath: machineSameRepoPath,
    machineDefaultFolder: machineDefaultFolder,
    machineDefaultFolderHint: machineDefaultFolderHint,
  };
}
