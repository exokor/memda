/* public/js/session-cleanup-fleet.js — fleet (cross-machine) session-cleanup helper.
 * UMD: exposes globalThis/window.SessionCleanupFleet AND module.exports.
 *
 * Trust model
 *  - The caller owns the transport (injected `request(path, body) -> {ok,status,data}`),
 *    the response validator (`normalize(data, filter)`) and the single-client epoch.
 *    Nothing here caches, retries, schedules or fetches by itself.
 *  - Selection identity is ALWAYS key(row) === JSON.stringify([row.owner || '', row.id]);
 *    a locally minted id can never collide with a remote composite id. The DOM may keep
 *    the raw id beside a separate owner attribute — selectionKey is internal only.
 *  - owner/ownerName always come from the registered source, never from the payload;
 *    remote rows get presentation.machine forced to that source so the machine is
 *    visible even when the payload sent no presentation at all.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module && module.exports) { module.exports = api; }
  if (root) { root.SessionCleanupFleet = api; }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof this !== 'undefined' ? this : null), function () {
  'use strict';

  var PREVIEW_PATH = '/api/sessions/cleanup/preview';
  var CLOSE_PATH = '/api/sessions/cleanup/close';
  var MAX_INFLIGHT = 4;
  var GLOBAL_CAP = 200;
  var LOCAL_SOURCE = { id: '', name: 'This computer' };

  function fail(message, extra) {
    var err = new Error(message);
    if (extra) { Object.keys(extra).forEach(function (k) { err[k] = extra[k]; }); }
    return err;
  }

  function label(source) {
    if (!source) { return LOCAL_SOURCE.name; }
    return source.name || source.id || LOCAL_SOURCE.name;
  }

  /* Composite selection identity. `owner` is the registered machine id ('' = local). */
  function key(row) {
    var r = row || {};
    return JSON.stringify([r.owner || '', r.id]);
  }

  function candidateKey(owner, id) {
    return key({ owner: owner, id: id });
  }

  function legPath(path, machineId) {
    return machineId ? path + '?machine=' + encodeURIComponent(machineId) : path;
  }

  function toCount(value) {
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  }

  /* Module-global admission control for the injected transport. Preview and close
   * epochs can overlap, so the in-flight bound is shared by every caller, never
   * per call. FIFO queue, no timers, no retries, no abort: a stale queued preview is
   * rejected by the controller's own epoch check before it posts. */
  var activeRequests = 0;
  var requestQueue = [];

  function drainRequests() {
    while (activeRequests < MAX_INFLIGHT && requestQueue.length) {
      const job = requestQueue.shift();
      activeRequests += 1;
      Promise.resolve()
        .then(function () { return job.run(); })
        .then(function (value) {
          activeRequests -= 1;
          drainRequests();
          job.resolve(value);
        }, function (err) {
          activeRequests -= 1;
          drainRequests();
          job.reject(err);
        });
    }
  }

  function limitedRequest(request, path, body) {
    return new Promise(function (resolve, reject) {
      requestQueue.push({
        run: function () { return request(path, body); },
        resolve: resolve,
        reject: reject,
      });
      drainRequests();
    });
  }

  /* Bounded, timer-free work pool: at most `limit` promises in flight. */
  async function runPool(items, limit, worker) {
    var results = new Array(items.length);
    var next = 0;
    var width = Math.min(limit, items.length);
    var runners = [];
    for (var i = 0; i < width; i += 1) {
      runners.push((async function () {
        for (;;) {
          var index = next;
          next += 1;
          if (index >= items.length) { return; }
          results[index] = await worker(items[index], index);
        }
      })());
    }
    await Promise.all(runners);
    return results;
  }

  /* catalog is strict: a plain object whose `machines` is an array -> else throw. Returns
   * the local entry plus every unique enabled registry machine (id + name only, no URLs).
   * The registry lists the OTHER machines; this box is never in it. */
  function sources(catalog) {
    if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) {
      throw fail('session-cleanup-fleet: catalog must be an object', { code: 'bad_catalog' });
    }
    if (!Array.isArray(catalog.machines)) {
      throw fail('session-cleanup-fleet: catalog.machines must be an array', { code: 'bad_catalog' });
    }
    var out = [{ id: LOCAL_SOURCE.id, name: LOCAL_SOURCE.name }];
    var seen = Object.create(null);
    catalog.machines.forEach(function (machine) {
      if (!machine || typeof machine !== 'object') { return; }
      var id = machine.instanceId;
      if (typeof id !== 'string' || id === '' || id === '*') { return; }
      if (machine.enabled === false || machine.enabled === 0) { return; }
      if (seen[id]) { return; }
      seen[id] = true;
      out.push({
        id: id,
        name: typeof machine.displayName === 'string' && machine.displayName.trim() ? machine.displayName : id,
      });
    });
    return out;
  }

  /* '*' -> every registered source; '' -> this computer; anything else -> exact match
   * (missing selection throws, never silently falls back to local). null/undefined is
   * not an explicit selection and means local. */
  function selectSources(list, scope) {
    var usable = list.filter(function (s) { return s && typeof s.id === 'string'; });
    if (scope === '*') { return usable; }
    if (scope === '') {
      var local = usable.filter(function (s) { return s.id === ''; });
      return local.length ? local : [LOCAL_SOURCE];
    }
    var match = usable.filter(function (s) { return s.id === scope; });
    if (!match.length) {
      throw fail('session-cleanup-fleet: unknown machine scope', { code: 'scope_not_found', scope: scope });
    }
    return match;
  }

  function decorate(candidate, source) {
    if (!candidate || typeof candidate !== 'object') { throw new Error('candidate must be an object'); }
    var row = Object.assign({}, candidate);
    row.owner = source.id;
    row.ownerName = source.name;
    if (source.id !== '') {
      var p = row.presentation && typeof row.presentation === 'object' ? row.presentation : {};
      row.presentation = {
        agentType: p.agentType || 'unknown',
        machine: { id: source.id, name: source.name },
        workspace: p.workspace || null,
      };
    }
    row.selectionKey = key(row);
    return row;
  }

  function previewWarning(source) {
    return label(source) + ': sessions could not be loaded. Refresh preview to retry.';
  }

  async function previewLeg(source, ctx) {
    var filter = { query: ctx.query, mode: ctx.mode, days: ctx.days };
    var res = null;
    try {
      res = await limitedRequest(ctx.request, legPath(PREVIEW_PATH, source.id), ctx.body);
      if (!res || !res.ok) { return { ok: false, permission: !!res && (res.status === 401 || res.status === 403), warning: previewWarning(source) }; }
      var normalized = ctx.normalize(res.data, filter);
      if (!normalized || typeof normalized !== 'object' || !Array.isArray(normalized.candidates)) {
        throw new Error('malformed normalized payload');
      }
      var rows = normalized.candidates.map(function (c) { return decorate(c, source); });
      /* Kept rows are decorated exactly like candidates: same owner, same
         forced machine presentation, same selection key. A box on an older build
         sends none — that is an empty list, never a failed leg. */
      var keptRows = (Array.isArray(normalized.kept) ? normalized.kept : []).map(function (c) { return decorate(c, source); });
      return {
        ok: true,
        candidates: rows,
        kept: keptRows,
        keptTruncated: normalized.keptTruncated === true,
        total: Math.max(toCount(normalized.total), rows.length),
        protectedCount: Math.max(0, toCount(normalized.protectedCount)),
        truncated: normalized.truncated === true,
      };
    } catch (err) {
      return { ok: false, warning: previewWarning(source) };
    }
  }

  function rowMs(row) {
    return row && Number.isFinite(row.atMs) ? row.atMs : Number.MAX_SAFE_INTEGER;
  }

  function compareRows(a, b) {
    var am = rowMs(a);
    var bm = rowMs(b);
    if (am !== bm) { return am < bm ? -1 : 1; }
    // Preserve each owner's raw-ID order: its 200-row prefix must contain
    // every row that could enter the merged prefix, even for quoted IDs.
    if (a.owner !== b.owner) return a.owner < b.owner ? -1 : 1;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  }

  /* Kept rows are merged newest-first, so the global cap keeps what the owner
     most recently worked on. A row whose recency could not be read sorts last. */
  function compareKeptRows(a, b) {
    var am = a && Number.isFinite(a.atMs) ? a.atMs : -1;
    var bm = b && Number.isFinite(b.atMs) ? b.atMs : -1;
    if (am !== bm) { return bm - am; }
    if (a.owner !== b.owner) return a.owner < b.owner ? -1 : 1;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  }

  /* preview({sources, scope, body, request, normalize}) -> merged fleet page. */
  async function preview(options) {
    var opts = options || {};
    if (!Array.isArray(opts.sources)) {
      throw fail('session-cleanup-fleet: sources must be the array from sources(catalog)', { code: 'bad_sources' });
    }
    if (typeof opts.request !== 'function') { throw fail('session-cleanup-fleet: request must be a function'); }
    if (typeof opts.normalize !== 'function') { throw fail('session-cleanup-fleet: normalize must be a function'); }

    var body = opts.body && typeof opts.body === 'object' ? opts.body : {};
    var scope = opts.scope == null ? '' : String(opts.scope);
    var query = typeof body.query === 'string' ? body.query : '';
    var mode = typeof body.mode === 'string' && body.mode ? body.mode : 'inactive';
    var days = mode === 'all' ? null : (Number.isFinite(body.days) ? body.days : null);
    var selected = selectSources(opts.sources, scope);
    var ctx = { request: opts.request, normalize: opts.normalize, body: body, query: query, mode: mode, days: days };

    var legs = await runPool(selected, MAX_INFLIGHT, function (source) { return previewLeg(source, ctx); });
    var warnings = legs.filter(function (l) { return !l.ok; }).map(function (l) { return l.warning; });
    var healthy = legs.filter(function (l) { return l.ok; });
    if (!healthy.length) {
      throw fail('session-cleanup-fleet: no machine answered the preview', { code: 'fleet_unavailable', warnings: warnings, permission: legs.length > 0 && legs.every(function (leg) { return leg.permission; }) });
    }

    var candidates = [];
    var kept = [];
    var total = 0;
    var protectedCount = 0;
    var truncated = false;
    var keptTruncated = false;
    healthy.forEach(function (leg) {
      candidates = candidates.concat(leg.candidates);
      kept = kept.concat(leg.kept);
      total += leg.total;
      protectedCount += leg.protectedCount;
      truncated = truncated || leg.truncated;
      keptTruncated = keptTruncated || leg.keptTruncated;
    });
    candidates.sort(compareRows);
    kept.sort(compareKeptRows);

    return {
      query: query,
      mode: mode,
      days: days,
      candidates: candidates.slice(0, GLOBAL_CAP),
      kept: kept.slice(0, GLOBAL_CAP),
      keptTruncated: keptTruncated || kept.length > GLOBAL_CAP,
      total: total,
      protectedCount: protectedCount,
      truncated: truncated || total > GLOBAL_CAP,
      scopeKey: scope,
      stale: false,
      warnings: warnings,
    };
  }

  /* A leg is valid only when closed + skipped + failed cover the group's selected ids
   * EXACTLY once: no extra id, no duplicate, nothing missing. */
  function parseCloseData(data, selectedIds) {
    if (!data || typeof data !== 'object') { return null; }
    if (!Array.isArray(data.closed) || !Array.isArray(data.skipped) || !Array.isArray(data.failed)) { return null; }
    var skipped = data.skipped;
    var failed = data.failed;
    var counts = new Map();
    var bad = false;
    data.closed.forEach(function (id) {
      if (typeof id !== 'string' || id === '') { bad = true; return; }
      counts.set(id, (counts.get(id) || 0) + 1);
    });
    [skipped, failed].forEach(function (list) {
      list.forEach(function (entry) {
        if (!entry || typeof entry !== 'object') { bad = true; return; }
        if (typeof entry.id !== 'string' || entry.id === '') { bad = true; return; }
        if (typeof entry.reason !== 'string' || entry.reason === '') { bad = true; return; }
        counts.set(entry.id, (counts.get(entry.id) || 0) + 1);
      });
    });
    if (bad || counts.size !== selectedIds.length) { return null; }
    var ok = selectedIds.every(function (id) { return counts.get(id) === 1; });
    if (!ok) { return null; }
    return { closed: data.closed, skipped: skipped, failed: failed };
  }

  async function closeLeg(group, ctx) {
    var selected = group.rows.map(function (row) { return row.id; });
    var payload = Object.assign({}, ctx.body, {
      selections: group.rows.map(function (row) { return { id: row.id, atMs: row.atMs }; }),
    });
    try {
      var res = await limitedRequest(ctx.request, legPath(CLOSE_PATH, group.owner), payload);
      if (!res || !res.ok) { return { ok: false }; }
      var parsed = parseCloseData(res.data, selected);
      if (!parsed) { return { ok: false }; }
      var owner = group.owner;
      return {
        ok: true,
        closed: parsed.closed.map(function (id) { return candidateKey(owner, id); }),
        skipped: parsed.skipped.map(function (s) { return { id: candidateKey(owner, s.id), reason: s.reason }; }),
        failed: parsed.failed.map(function (s) { return { id: candidateKey(owner, s.id), reason: s.reason }; }),
      };
    } catch (err) {
      // An unreadable owner receipt is reported per row as close_unconfirmed.
      return { ok: false };
    }
  }

  /* close({rows, body, request}) -> {closed, skipped, failed, unconfirmed}.
   * Rows are grouped by trusted row.owner; the close body carries the age filter only,
   * plus this group's {id, atMs} selections. One unconfirmed owner never hides another
   * owner's accepted result, and caller rows are never mutated. */
  async function close(options) {
    var opts = options || {};
    var rows = opts.rows;
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > GLOBAL_CAP) {
      throw fail('session-cleanup-fleet: close needs 1..' + GLOBAL_CAP + ' rows', { code: 'bad_rows' });
    }
    if (typeof opts.request !== 'function') { throw fail('session-cleanup-fleet: request must be a function'); }

    var body = opts.body && typeof opts.body === 'object' ? opts.body : {};
    var ageBody = body.mode === 'all' ? { mode: 'all' } : { days: body.days };

    var groups = new Map();
    var seen = Object.create(null);
    rows.forEach(function (row) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string' || row.id === '') {
        throw fail('session-cleanup-fleet: every close row needs a non-empty string id', { code: 'bad_rows' });
      }
      if (typeof row.owner !== 'string') {
        throw fail('session-cleanup-fleet: every close row needs a string owner (never a local default)', { code: 'bad_rows' });
      }
      if (!Number.isFinite(row.atMs) || row.atMs <= 0) {
        throw fail('session-cleanup-fleet: every close row needs a positive finite atMs', { code: 'bad_rows' });
      }
      var rowKey = key(row);
      if (seen[rowKey]) {
        throw fail('session-cleanup-fleet: duplicate row key ' + rowKey, { code: 'duplicate_key', key: rowKey });
      }
      seen[rowKey] = true;
      var owner = row.owner;
      if (!groups.has(owner)) { groups.set(owner, { owner: owner, rows: [] }); }
      groups.get(owner).rows.push(row);
    });

    var groupList = Array.from(groups.values());
    var legs = await runPool(groupList, MAX_INFLIGHT, function (group) {
      return closeLeg(group, { request: opts.request, body: ageBody });
    });

    var closed = [];
    var skipped = [];
    var failed = [];
    legs.forEach(function (leg, index) {
      if (!leg.ok) {
        groupList[index].rows.forEach(function (row) {
          failed.push({ id: key(row), reason: 'close_unconfirmed' });
        });
        return;
      }
      closed = closed.concat(leg.closed);
      skipped = skipped.concat(leg.skipped);
      failed = failed.concat(leg.failed);
    });

    return {
      closed: closed,
      skipped: skipped,
      failed: failed,
      unconfirmed: legs.length > 0 && legs.every(function (leg) { return !leg.ok; }),
    };
  }

  return {
    key: key,
    sources: sources,
    preview: preview,
    close: close,
    PREVIEW_PATH: PREVIEW_PATH,
    CLOSE_PATH: CLOSE_PATH,
    GLOBAL_CAP: GLOBAL_CAP,
    MAX_INFLIGHT: MAX_INFLIGHT,
  };
});
