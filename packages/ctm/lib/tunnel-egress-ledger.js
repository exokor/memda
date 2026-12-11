'use strict';

/**
 * Tunnel egress ledger (Dev Tunnels quota truth).
 *
 * The Dev Tunnels account was blocked with HTTP 429 (`x-ms-ratelimit-limit: 0`) after
 * exhausting what is most likely the documented 5 GB/user bandwidth quota, and CTM had
 * NO record of how many bytes it pushed through the tunnel. This module is that record:
 * for every HTTP request and every WebSocket that arrives THROUGH the tunnel, it counts
 * the response bytes CTM wrote back (socket `bytesWritten` delta, headers included) plus
 * the request count, keyed by UTC hour and route class.
 *
 * The caller decides what "through the tunnel" means via the classification
 * (`classifyTunnelRequest`, lib/transport-security.js): the OBSERVED production shape is a
 * loopback socket carrying forwarded headers while `req.headers.host` is the on-box value,
 * so the earlier `isMicrosoftDevTunnelHost(req.headers.host)` gate never fired. Local
 * traffic is never counted. A non-`tunnel` classification is counted under a `fwd:` prefix
 * so a forwarded-shaped request is visibly distinct from a direct-Host one, and CTM's own
 * probes (`x-ctm-self-probe: 1`) land in `self-probe`.
 *
 * A ledger that reads zero while Microsoft's own meter moves is the
 * failure this file exists to prevent, so it also stores one `vendor_samples[]` entry per
 * `devtunnel show -j` read (35-day retention) and `reconcile()` compares the vendor's download
 * delta over the trailing window against the bytes counted here. An unaccounted delta above
 * max(20 MiB, 25%) is what connection-health turns into a warning.
 *
 * The first WITNESS_MAX tracked requests of each boot are also recorded as a witness —
 * `{ at, kind, hostSeen, xfh, proto, cls }`, where hostSeen is the CLASS of the arriving
 * Host hostname, never its value — and `snapshot()` reports the majority class as
 * `host_header_observed`. That is the only way to answer "what did Dev Tunnels actually
 * deliver?" on the next real request.
 *
 * Dependency-injected core: fs/timer functions are injected so tests never touch the real
 * filesystem or timers, and no env flag gates anything. The boot load is ASYNC (a new sync
 * fs API on the main thread is lint-forbidden): construction starts `fs.promises.readFile`,
 * the ledger exposes `ready` (a Promise), and any flush awaits it before writing.
 */

const fs = require('fs');
const path = require('path');

// Dev Tunnels limits page: 5 GB per user (bandwidth quota), reset monthly.
const TUNNEL_BANDWIDTH_QUOTA_BYTES = 5 * 1024 * 1024 * 1024; // 5368709120
// The whole ledger is written at most once per minute while there are unflushed changes.
const LEDGER_FLUSH_MS = 60_000;
// 35 days of hourly buckets retained (35 * 24 hours) on load and on every flush.
const LEDGER_RETENTION_HOURS = 35 * 24;
// WS sockets are long-lived: bytes are sampled off ws._socket.bytesWritten at this cadence
// and once more at close, so a multi-hour phone connection is not lost to a crash.
const WS_SAMPLE_MS = 60_000;
// The header witness keeps the first N tracked requests of each boot (per boot by
// construction — the file's witness is ignored on load and always replaced by this boot's).
const WITNESS_MAX = 16;
// The ledger is verified against Microsoft's OWN
// per-tunnel meter (`devtunnel show -j`), read at most every 30 min. One sample per read is kept
// for VENDOR_SAMPLE_RETENTION_HOURS and reconciled over a trailing window: a ledger that reads
// zero while the vendor meter moves 300 MB in 3 h must raise its hand, not stay silent.
const VENDOR_SAMPLE_RETENTION_HOURS = 35 * 24;
const VENDOR_SAMPLE_RETENTION_MS = VENDOR_SAMPLE_RETENTION_HOURS * 3600_000;
const RECONCILE_WINDOW_MS = 6 * 3600_000;
const RECONCILE_MIN_SPAN_MS = 2 * 3600_000;
const RECONCILE_FLOOR_BYTES = 20 * 1024 * 1024; // 20 MiB
const RECONCILE_RATIO = 0.25;
// The classification a caller that predates the classifier (or a test calling straight in) implies:
// "this is tunnel traffic, Host class unknown".
const DEFAULT_TUNNEL_CLASSIFICATION = Object.freeze({ kind: 'tunnel', hostSeen: 'other' });

const HOUR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}$/;

// Route class for a request pathname. Deterministic and total - every path lands in a
// class so the ledger can answer "which class spent the quota".
function routeClass(pathname) {
  const p = String(pathname || '');
  if (p === '/m' || p === '/m/' || p === '/m/index.html') return 'm-html';
  // Static assets: the shared asset roots plus files under /m/ with an extension.
  if (/^\/(?:js|css|fonts)\//.test(p)) return 'static';
  if (/^\/m\/[^/]+\.[A-Za-z0-9]+$/.test(p)) return 'static';
  const apiMatch = p.match(/^\/api\/([^/?#]+)/);
  if (apiMatch) {
    const segment = apiMatch[1].toLowerCase();
    return /^[a-z0-9-]+$/.test(segment) ? `api:${segment}` : 'other';
  }
  return 'other';
}

// Is a header present with a non-blank value? Same rule as the proxy-marker test in
// packages/shared/request-provenance (array values count when any entry is non-blank).
function _headerPresent(headers, name) {
  if (!headers || !Object.prototype.hasOwnProperty.call(headers, name)) return false;
  const value = headers[name];
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.some((entry) => String(entry || '').trim() !== '');
  return String(value).trim() !== '';
}

// First comma-separated value, trimmed and length-capped (a header is attacker-controlled
// text; the witness only ever needs the scheme/ip prefix).
function _firstHeaderValue(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw === undefined || raw === null ? '' : raw).split(',')[0].trim().slice(0, 40);
}

// The class a tracked HTTP request lands in. CTM's own probe keeps the unprefixed
// `self-probe` class (its bytes are the point); every other request is prefixed `fwd:`
// unless the classifier proved a direct managed tunnel Host.
function httpClass(req, classification) {
  if (_firstHeaderValue(req && req.headers && req.headers['x-ctm-self-probe']) === '1') return 'self-probe';
  const tc = classification || DEFAULT_TUNNEL_CLASSIFICATION;
  let cls = 'other';
  try {
    cls = routeClass(new URL(String((req && req.url) || ''), 'http://base.invalid').pathname);
  } catch {
    cls = 'other'; // expected: malformed request line - still countable, class unknown
  }
  return `${tc.kind === 'tunnel' ? '' : 'fwd:'}${cls}`;
}

function wsClass(classification) {
  const tc = classification || DEFAULT_TUNNEL_CLASSIFICATION;
  return tc.kind === 'tunnel' ? 'ws' : 'fwd:ws';
}

// The majority Host class across the witness; 'none' when nothing was witnessed, and a
// tie (no class holds the majority) reports 'other' rather than a coin flip.
function majorityHostSeen(witness) {
  const counts = { public: 0, loopback: 0, other: 0 };
  for (const entry of Array.isArray(witness) ? witness : []) {
    const cls = entry && entry.hostSeen;
    if (cls === 'public' || cls === 'loopback' || cls === 'other') counts[cls] += 1;
  }
  const total = counts.public + counts.loopback + counts.other;
  if (!total) return 'none';
  const best = Math.max(counts.public, counts.loopback, counts.other);
  const winners = ['public', 'loopback', 'other'].filter((key) => counts[key] === best);
  return winners.length === 1 ? winners[0] : 'other';
}

// "<fmt>" for the shared wording on both clients: MB with 0 decimals below 1 GiB,
// GB with 1 decimal at/above (1 GB = 1024^3 bytes). The phone renders server-built text,
// so one formatter here is the truth; public/js/setup.js carries an identical copy
// because browser code cannot require server libs.
function formatTunnelBytes(bytes) {
  const n = Number(bytes);
  const value = Number.isFinite(n) && n > 0 ? n : 0;
  const GB = 1024 ** 3;
  if (value >= GB) return `${(value / GB).toFixed(1)} GB`;
  return `${Math.floor(value / (1024 ** 2))} MB`;
}

function _hourKey(ms, now = Date.now) {
  const at = Number.isFinite(ms) ? ms : (typeof now === 'function' ? now() : Date.now());
  return new Date(at).toISOString().slice(0, 13);
}

function _socketBytesWritten(socket) {
  const n = Number(socket && socket.bytesWritten);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// Drop hours older than LEDGER_RETENTION_HOURS from the in-memory map.
function _pruneHours(hours, nowMs) {
  const cutoffKey = _hourKey(Number(nowMs) - LEDGER_RETENTION_HOURS * 3600_000);
  for (const key of Object.keys(hours)) {
    if (!HOUR_RE.test(key) || key < cutoffKey) delete hours[key];
  }
}

// Keep only samples newer than the retention window (35 days) — the same horizon as the
// hourly buckets, so the file can never grow without bound.
function _pruneVendorSamples(samples, nowMs) {
  const cutoffMs = Number(nowMs) - VENDOR_SAMPLE_RETENTION_MS;
  return samples.filter((sample) => {
    const atMs = Date.parse(sample && sample.at || '');
    return Number.isFinite(atMs) && atMs >= cutoffMs;
  });
}

// One sample as persisted / handed back: exactly the three design fields, never a raw CLI blob.
function _normalizeVendorSample(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const atMs = Date.parse(sample.at || '');
  const download = Number(sample.download_bytes);
  const upload = Number(sample.upload_bytes);
  if (!Number.isFinite(atMs)) return null;
  if (!Number.isFinite(download) || download < 0) return null;
  if (!Number.isFinite(upload) || upload < 0) return null;
  return {
    at: new Date(atMs).toISOString(),
    download_bytes: Math.round(download),
    upload_bytes: Math.round(upload),
  };
}

function createTunnelEgressLedger({
  filePath,
  now = Date.now,
  writeFile = (...args) => fs.promises.writeFile(...args),
  readFile = (...args) => fs.promises.readFile(...args),
  mkdir = (...args) => fs.promises.mkdir(...args),
  rename = (...args) => fs.promises.rename(...args),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  warn = console.warn,
} = {}) {
  const state = { hours: {}, witness: [], vendor_samples: [] };
  let flushInFlight = null;
  // Set by _add, cleared when a write is taken, re-armed by a failed write: a flush with
  // nothing new is a no-op (no mkdir, no write), so an idle server does zero fs work.
  let dirty = false;
  const flushTimer = typeof setIntervalFn === 'function' ? setIntervalFn(() => { void _flush(); }, LEDGER_FLUSH_MS) : null;
  if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();

  const warned = new Set();
  function report(message) {
    const text = String(message || 'tunnel egress ledger error');
    if (warned.has(text)) return;
    warned.add(text);
    if (typeof warn === 'function') warn(`[tunnel-egress-ledger] ${text}`);
  }

  function _bucket(cls, hourMs) {
    const key = _hourKey(hourMs, now);
    let hour = state.hours[key];
    if (!hour) {
      hour = {};
      state.hours[key] = hour;
    }
    let bucket = hour[cls];
    if (!bucket) {
      bucket = [0, 0]; // [bytes, requests]
      hour[cls] = bucket;
    }
    return bucket;
  }

  function _add(cls, hourMs, bytes, requests) {
    const safeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
    const safeRequests = Number.isFinite(requests) && requests > 0 ? requests : 0;
    if (!safeBytes && !safeRequests) return;
    const bucket = _bucket(cls, hourMs);
    bucket[0] += safeBytes;
    bucket[1] += safeRequests;
    dirty = true;
  }

  // witness: append ONE entry per tracked request, capped at WITNESS_MAX per boot. The
  // raw Host VALUE is never stored — only its class. The witness is per boot by
  // construction: the file's copy is ignored on load (below) and this boot's copy replaces it.
  function _witness(entry) {
    if (state.witness.length >= WITNESS_MAX) return;
    state.witness.push({
      at: new Date(typeof now === 'function' ? now() : Date.now()).toISOString(),
      kind: entry.kind === 'tunnel' || entry.kind === 'forwarded' ? entry.kind : 'local',
      hostSeen: entry.hostSeen === 'public' || entry.hostSeen === 'loopback' ? entry.hostSeen : 'other',
      xfh: !!entry.xfh,
      proto: String(entry.proto || ''),
      cls: String(entry.cls || 'other'),
    });
    dirty = true;
  }

  // Async boot load (main-thread-lint forbids a new sync fs API on the main thread).
  // `ready` starts at construction; a flush AWAITS it first, so no write can ever land
  // before the load resolves and erase the file. When the load resolves, the file's hours
  // are MERGED into the in-memory state — counts recorded before the load finished are
  // ADDED to the persisted counts, never overwritten (and merging does NOT arm `dirty`:
  // the persisted data is already on disk). Missing file -> empty, no warn; corrupt file ->
  // the unparseable data is discarded + ONE warn, while this boot's live counts survive.
  // A file WITHOUT `witness` is normal (files written before the field, and every file whose boot
  // tracked nothing): the field is simply not read here — the witness is per boot, so this
  // boot always starts empty and its own entries replace whatever the file holds.
  const ready = (async () => {
    if (typeof readFile !== 'function' || !filePath) return;
    let raw = null;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      raw = null; // expected: first boot has no ledger file yet
    }
    if (raw === null) return;
    try {
      const parsed = JSON.parse(raw);
      const hours = parsed && typeof parsed === 'object' && parsed.hours && typeof parsed.hours === 'object'
        ? parsed.hours
        : null;
      if (!hours) throw new Error('ledger file has no hours map');
      for (const [key, classes] of Object.entries(hours)) {
        if (!HOUR_RE.test(key) || !classes || typeof classes !== 'object') continue;
        for (const [cls, pair] of Object.entries(classes)) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          const bytes = Number(pair[0]);
          const requests = Number(pair[1]);
          let hour = state.hours[key];
          if (!hour) {
            hour = {};
            state.hours[key] = hour;
          }
          let bucket = hour[cls];
          if (!bucket) {
            bucket = [0, 0]; // [bytes, requests]
            hour[cls] = bucket;
          }
          // MERGE: add the persisted counts to whatever this boot already recorded before
          // the load finished — a pre-load request in the same hour lands on the same bucket.
          bucket[0] += Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
          bucket[1] += Number.isFinite(requests) && requests > 0 ? requests : 0;
        }
      }
      _pruneHours(state.hours, typeof now === 'function' ? now() : Date.now());
      // The vendor samples DO load back (unlike the per-boot witness) — reconciliation needs
      // the trailing 6 h across restarts. Merged by timestamp so a sample recorded before the
      // load finished is never duplicated.
      for (const raw of (Array.isArray(parsed.vendor_samples) ? parsed.vendor_samples : [])) {
        const sample = _normalizeVendorSample(raw);
        if (sample && !state.vendor_samples.some((existing) => existing.at === sample.at)) {
          state.vendor_samples.push(sample);
        }
      }
      state.vendor_samples = _pruneVendorSamples(state.vendor_samples, typeof now === 'function' ? now() : Date.now());
    } catch (err) {
      report(`discarding corrupt egress ledger ${filePath}: ${err && err.message ? err.message : err}`);
    }
  })();

  // HTTP: baseline = req.socket.bytesWritten at call; on the FIRST of res 'finish'/'close'
  // add the delta and 1 request. bytesWritten may be undefined on fake sockets (-> 0) and a
  // reused keep-alive socket may report a LOWER counter than the baseline (-> 0, never negative).
  // `classification` is the classifier result; omitted (older callers, tests) it means "tunnel".
  function trackHttp(req, res, classification) {
    const tc = classification || DEFAULT_TUNNEL_CLASSIFICATION;
    const cls = httpClass(req, tc);
    const headers = (req && req.headers) || {};
    _witness({
      kind: tc.kind,
      hostSeen: tc.hostSeen,
      xfh: _headerPresent(headers, 'x-forwarded-host'),
      proto: _firstHeaderValue(headers['x-forwarded-proto']),
      cls,
    });
    const baseline = _socketBytesWritten(req && req.socket);
    let recorded = false;
    const record = () => {
      if (recorded) return;
      recorded = true;
      _add(cls, typeof now === 'function' ? now() : Date.now(),
        _socketBytesWritten(req && req.socket) - baseline, 1);
    };
    if (res && typeof res.once === 'function') {
      res.once('finish', record);
      res.once('close', record);
    }
  }

  // WS: class 'ws' (or 'fwd:ws' for a forwarded-shaped socket); 1 request counted at track
  // time; bytes sampled from ws._socket.bytesWritten every WS_SAMPLE_MS (unref'd timer) and
  // once at close.
  function trackWs(ws, req, classification) {
    const tc = classification || DEFAULT_TUNNEL_CLASSIFICATION;
    const cls = wsClass(tc);
    const headers = (req && req.headers) || {};
    _witness({
      kind: tc.kind,
      hostSeen: tc.hostSeen,
      xfh: _headerPresent(headers, 'x-forwarded-host'),
      proto: _firstHeaderValue(headers['x-forwarded-proto']),
      cls,
    });
    const atMs = typeof now === 'function' ? now() : Date.now();
    let lastSample = _socketBytesWritten(ws && ws._socket);
    let closed = false;
    let sampleTimer = null;
    const sample = () => {
      if (closed) return;
      const current = _socketBytesWritten(ws && ws._socket);
      const delta = current - lastSample;
      lastSample = current;
      if (delta > 0) _add(cls, typeof now === 'function' ? now() : Date.now(), delta, 0);
    };
    const onClose = () => {
      if (closed) return;
      closed = true;
      if (sampleTimer && typeof clearIntervalFn === 'function') clearIntervalFn(sampleTimer);
      const current = _socketBytesWritten(ws && ws._socket);
      const delta = current - lastSample;
      lastSample = current;
      if (delta > 0) _add(cls, typeof now === 'function' ? now() : Date.now(), delta, 0);
    };
    _add(cls, atMs, 0, 1);
    if (ws && typeof ws.on === 'function') ws.on('close', onClose);
    if (typeof setIntervalFn === 'function') {
      sampleTimer = setIntervalFn(sample, WS_SAMPLE_MS);
      if (sampleTimer && typeof sampleTimer.unref === 'function') sampleTimer.unref();
    }
  }

  // Every byte this ledger recorded at/after `sinceMs` (hour granularity, like snapshot()).
  function _sumBytesSince(sinceMs) {
    if (!Number.isFinite(sinceMs)) return 0;
    const fromKey = _hourKey(sinceMs, now);
    let total = 0;
    for (const key of Object.keys(state.hours)) {
      if (key < fromKey) continue;
      const hour = state.hours[key];
      for (const cls of Object.keys(hour)) total += hour[cls][0] || 0;
    }
    return total;
  }

  // One sample per vendor read (`devtunnel show -j`), persisted beside `hours` with the same
  // 35-day retention. Idempotent on the read's own timestamp: the same read observed twice (the
  // watchdog tick writes managed-tunnel.json, health re-reads it) appends exactly one sample, so a
  // caller may record unconditionally. Returns the stored sample, or null for unusable input.
  function recordVendorSample({ atMs, downloadBytes, uploadBytes } = {}) {
    const sample = _normalizeVendorSample({
      at: new Date(Number.isFinite(atMs) ? atMs : (typeof now === 'function' ? now() : Date.now())).toISOString(),
      download_bytes: downloadBytes,
      upload_bytes: uploadBytes,
    });
    if (!sample) return null;
    const existing = state.vendor_samples.find((entry) => entry.at === sample.at);
    if (existing) return { ...existing };
    state.vendor_samples.push(sample);
    state.vendor_samples = _pruneVendorSamples(state.vendor_samples, typeof now === 'function' ? now() : Date.now());
    dirty = true;
    return { ...sample };
  }

  // Reconcile the vendor's own download delta over the trailing window against what this
  // ledger counted in the same window. null when there is nothing to compare (fewer than two
  // samples, or a sample span under 2 h — a 30 min-apart pair proves nothing). `flagged` is the
  // design's threshold: unaccounted > max(20 MiB, 25% of the vendor delta).
  function reconcile({ nowMs, windowMs = RECONCILE_WINDOW_MS } = {}) {
    const at = Number.isFinite(nowMs) ? nowMs : (typeof now === 'function' ? now() : Date.now());
    const span = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : RECONCILE_WINDOW_MS;
    const from = at - span;
    const samples = state.vendor_samples
      .map((entry) => ({ ...entry, ms: Date.parse(entry.at) }))
      .filter((entry) => Number.isFinite(entry.ms) && entry.ms >= from && entry.ms <= at)
      .sort((a, b) => a.ms - b.ms);
    if (samples.length < 2) return null;
    const first = samples[0];
    const last = samples[samples.length - 1];
    const spanMs = last.ms - first.ms;
    if (spanMs < RECONCILE_MIN_SPAN_MS) return null;
    const vendorDelta = Math.max(0, last.download_bytes - first.download_bytes);
    const ledgerBytes = _sumBytesSince(first.ms);
    const unaccounted = Math.max(0, vendorDelta - ledgerBytes);
    const floor = Math.max(RECONCILE_FLOOR_BYTES, RECONCILE_RATIO * vendorDelta);
    return {
      vendor_delta_bytes: vendorDelta,
      ledger_bytes: ledgerBytes,
      unaccounted_bytes: unaccounted,
      ratio: vendorDelta > 0 ? ledgerBytes / vendorDelta : null,
      samples: samples.length,
      span_ms: spanMs,
      window_ms: span,
      flagged: unaccounted > floor,
    };
  }

  // Sum only hours at/after sinceMs (no sinceMs -> the whole retained ledger).
  function snapshot({ sinceMs, nowMs } = {}) {
    const atMs = Number.isFinite(nowMs) ? nowMs : (typeof now === 'function' ? now() : Date.now());
    let fromKey = '';
    if (Number.isFinite(sinceMs)) fromKey = _hourKey(sinceMs, now);
    const byClass = {};
    let periodBytes = 0;
    let periodRequests = 0;
    let periodStart = '';
    for (const key of Object.keys(state.hours).sort()) {
      if (fromKey && key < fromKey) continue;
      const hour = state.hours[key];
      if (!periodStart) periodStart = `${key}:00:00.000Z`;
      for (const cls of Object.keys(hour)) {
        const pair = hour[cls];
        const entry = byClass[cls] || (byClass[cls] = { bytes: 0, requests: 0 });
        entry.bytes += pair[0];
        entry.requests += pair[1];
        periodBytes += pair[0];
        periodRequests += pair[1];
      }
    }
    return {
      period_start: periodStart,
      period_bytes: periodBytes,
      period_requests: periodRequests,
      by_class: byClass,
      quota_bytes: TUNNEL_BANDWIDTH_QUOTA_BYTES,
      // What the tunnel actually delivered this boot — the majority Host class and the
      // (copy of the) per-request witness. Never the raw Host value.
      host_header_observed: majorityHostSeen(state.witness),
      witness: state.witness.map((entry) => ({ ...entry })),
      // The vendor reconciliation over the trailing 6 h (null when unprovable) and the
      // trailing-24 h bytes the pace line names. Both ride with the snapshot so health can render
      // one truth without a second read of the ledger.
      reconcile: reconcile({ nowMs: atMs }),
      last_24h_bytes: _sumBytesSince(atMs - 24 * 3600_000),
      vendor_samples: state.vendor_samples.length,
    };
  }

  // One in-flight async write; concurrent callers share it (coalesced). A flush with
  // nothing new (dirty=false) is a no-op — no mkdir, no write. The write is ATOMIC and
  // AWAITS `ready` FIRST: the boot load starts at construction, so no flush can ever
  // write before the load resolves and erase the persisted month. The write itself is
  // body → `${filePath}.tmp-${pid}` → rename() over filePath, so a crash mid-write can
  // never leave a half-written (corrupt) ledger behind. Errors are REPORTed once per
  // distinct message and never thrown, and re-arm dirty so the next tick retries.
  function _flush() {
    if (flushInFlight) return flushInFlight;
    if (!dirty) return Promise.resolve();
    // The write is TAKEN: clear dirty synchronously, so a change recorded while the
    // write is in flight re-arms it and the next LEDGER_FLUSH_MS tick persists it. A
    // failed write re-arms dirty in the catch below.
    dirty = false;
    flushInFlight = (async () => {
      try {
        await ready; // never write before the boot load has merged the file
        _pruneHours(state.hours, typeof now === 'function' ? now() : Date.now());
        const hours = {};
        for (const key of Object.keys(state.hours)) hours[key] = state.hours[key];
        // `witness` sits beside `hours`; a reader that predates it ignores it, and the
        // loader here never reads it back (per boot by construction).
        const witness = state.witness.map((entry) => ({ ...entry }));
        // The vendor samples are pruned on EVERY flush (35-day retention) and written beside
        // `hours`; a reader that predates the field ignores it.
        state.vendor_samples = _pruneVendorSamples(state.vendor_samples, typeof now === 'function' ? now() : Date.now());
        const vendorSamples = state.vendor_samples.map((entry) => ({ ...entry }));
        const body = `${JSON.stringify({ version: 1, hours, witness, vendor_samples: vendorSamples }, null, 2)}\n`;
        const tmpPath = filePath ? `${filePath}.tmp-${process.pid}` : null;
        if (typeof mkdir === 'function' && filePath) {
          await mkdir(path.dirname(String(filePath)), { recursive: true });
        }
        if (typeof writeFile === 'function' && tmpPath) {
          await writeFile(tmpPath, body, { mode: 0o600 });
        }
        if (typeof rename === 'function' && tmpPath) {
          await rename(tmpPath, filePath);
        }
      } catch (err) {
        dirty = true; // failed write → the next tick retries
        report(`failed to write egress ledger: ${err && err.message ? err.message : err}`);
      } finally {
        flushInFlight = null;
      }
    })();
    return flushInFlight;
  }

  // Coalesced: while a write is in flight, every caller awaits that SAME promise —
  // never two writes in flight, and a change made mid-write is picked up by the next
  // LEDGER_FLUSH_MS tick (the interval owns cadence, not this call). A clean (not
  // dirty) flush resolves immediately with no fs work at all.
  async function flush() {
    if (flushInFlight) return flushInFlight;
    return _flush();
  }

  function stop() {
    if (flushTimer && typeof clearIntervalFn === 'function') clearIntervalFn(flushTimer);
  }

  return {
    trackHttp,
    trackWs,
    snapshot,
    recordVendorSample,
    reconcile,
    flush,
    stop,
    ready,
  };
}

module.exports = {
  createTunnelEgressLedger,
  httpClass,
  majorityHostSeen,
  routeClass,
  WITNESS_MAX,
  formatTunnelBytes,
  TUNNEL_BANDWIDTH_QUOTA_BYTES,
  LEDGER_FLUSH_MS,
  LEDGER_RETENTION_HOURS,
  WS_SAMPLE_MS,
  VENDOR_SAMPLE_RETENTION_HOURS,
  RECONCILE_WINDOW_MS,
  RECONCILE_MIN_SPAN_MS,
  RECONCILE_FLOOR_BYTES,
  RECONCILE_RATIO,
};

