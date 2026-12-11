'use strict';

/**
 * Dev Tunnels edge/management rate-limit truth.
 *
 * Pure functions ONLY — no fs, no spawn, no network. The Dev Tunnels EDGE (not CTM,
 * not the host process) answers a public probe with HTTP 429 when the account's tunnel
 * quota is exhausted (`x-ms-ratelimit-limit: 0`) or the tunnel is request-rate limited
 * (`HttpRequestRatePerPort:*`). The MANAGEMENT API the devtunnel CLI calls is separately
 * rate-limited ("Rate limit exceeded. Please wait about a minute…"). Both are states of
 * Microsoft's side; no local action (restart, re-host, CLI call) can fix them, so callers
 * must parse, persist, and wait — with the host left untouched.
 */

const EDGE_RATE_LIMIT_DEFAULT_RETRY_MS = 60000;

// Lead security follow-up: the block window comes straight from response
// headers, and a 429 produced by CTM's OWN anonymous rate limiter (server.js _rateLimitDecision)
// or an attacker-influenced Retry-After must never suppress monitoring for an arbitrary future
// time. Cap the parsed window at 7 days, and force a recheck of the edge at least once an hour
// while a block stands, so a stale/forged block can never fail-open suppression.
const EDGE_BLOCK_MAX_MS = 7 * 24 * 60 * 60_000;
const EDGE_BLOCK_RECHECK_MS = 60 * 60_000;

function _headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    try { return String(headers.get(name) || ''); } catch { return ''; }
  }
  const wanted = String(name || '').toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === wanted) return String(headers[key] || '');
  }
  return '';
}

// "<name>:<n>s" — e.g. "HttpRequestRatePerPort:1500/m" (limit), "…:16s" (reset).
function _perPortRateLimitField(headers, headerName) {
  const raw = _headerValue(headers, headerName);
  const match = String(raw).match(/^([A-Za-z0-9_]+):([^:]*)$/);
  if (!match) return null;
  const value = String(match[2]).trim();
  const seconds = value.match(/^(\d+(?:\.\d+)?)s?$/i);
  return {
    name: match[1],
    value,
    seconds: seconds ? Number(seconds[1]) : null,
  };
}

// Parse the edge's own 429 headers into one machine-readable block:
//   { kind, retry_after_ms, blocked_until, limiter }
// kind: 'account_quota' (x-ms-ratelimit-limit: 0) | 'request_rate' (per-port remaining 0)
//       | 'unknown'. limiter: 'x-ms-ratelimit' when any x-ms-ratelimit-* header is present,
//       'HttpRequestRatePerPort' when only per-port ratelimit-* headers are, else 'unknown'.
function parseTunnelEdgeRateLimit(headers, nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const hasXmsHeader = ['x-ms-ratelimit-limit', 'x-ms-ratelimit-remaining', 'x-ms-ratelimit-used', 'x-ms-ratelimit-reset']
    .some((name) => _headerValue(headers, name) !== '');
  const perPortReset = _perPortRateLimitField(headers, 'ratelimit-reset');
  const perPortRemaining = _perPortRateLimitField(headers, 'ratelimit-remaining');
  const perPortPresent = !!(perPortReset || perPortRemaining || _perPortRateLimitField(headers, 'ratelimit-limit'));

  // Wait precedence (RFC 9110 first): Retry-After → x-ms-ratelimit-retry-after →
  // x-ms-ratelimit-reset (epoch) → per-port ratelimit-reset "<name>:<n>s". None → 60 s.
  // Every parsed window is clamped to [0, EDGE_BLOCK_MAX_MS] — a header is untrusted
  // input, so no 429 (including one from CTM's own anonymous limiter) may suppress probing
  // for more than 7 days, and the recheck floor below keeps the watchdog verifying hourly.
  let retryAfterMs = null;
  let resetEpochMs = null;
  const retryAfterRaw = _headerValue(headers, 'retry-after').trim();
  if (retryAfterRaw) {
    const seconds = Number(retryAfterRaw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      retryAfterMs = Math.round(seconds * 1000);
    } else {
      const httpDate = Date.parse(retryAfterRaw);
      if (Number.isFinite(httpDate)) retryAfterMs = Math.max(0, httpDate - now);
    }
  }
  if (retryAfterMs === null) {
    const xmsRetryRaw = _headerValue(headers, 'x-ms-ratelimit-retry-after').trim();
    const xmsRetry = Number(xmsRetryRaw);
    if (xmsRetryRaw !== '' && Number.isFinite(xmsRetry) && xmsRetry >= 0) retryAfterMs = Math.round(xmsRetry * 1000);
  }
  if (retryAfterMs === null) {
    const xmsReset = Number(_headerValue(headers, 'x-ms-ratelimit-reset'));
    if (Number.isFinite(xmsReset) && xmsReset > 0) {
      // A reset in the past counts as 0 (already elapsed), never negative.
      retryAfterMs = Math.max(0, Math.round(xmsReset * 1000) - now);
      resetEpochMs = Math.round(xmsReset * 1000);
    }
  }
  if (retryAfterMs === null && perPortReset) {
    if (perPortReset.seconds !== null) retryAfterMs = Math.round(perPortReset.seconds * 1000);
  }
  if (retryAfterMs === null) retryAfterMs = EDGE_RATE_LIMIT_DEFAULT_RETRY_MS;

  const clamped = retryAfterMs > EDGE_BLOCK_MAX_MS;
  if (retryAfterMs > EDGE_BLOCK_MAX_MS) retryAfterMs = EDGE_BLOCK_MAX_MS;
  if (retryAfterMs < 0) retryAfterMs = 0;

  const kind = _headerValue(headers, 'x-ms-ratelimit-limit') === '0'
    ? 'account_quota'
    : (perPortRemaining && Number(perPortRemaining.value) === 0 ? 'request_rate' : 'unknown');
  const limiter = hasXmsHeader ? 'x-ms-ratelimit' : (perPortPresent ? 'HttpRequestRatePerPort' : 'unknown');
  // blocked_until follows the clamped window on every path, INCLUDING the epoch path: the
  // epoch is only trusted when it lands inside [now, now + EDGE_BLOCK_MAX_MS]; a past epoch
  // counts as 0 (blocked_until = now) and a too-far epoch is pulled to the 7-day cap.
  let blockedUntilMs;
  if (resetEpochMs !== null) {
    blockedUntilMs = Math.min(Math.max(resetEpochMs, now), now + EDGE_BLOCK_MAX_MS);
  } else {
    blockedUntilMs = now + retryAfterMs;
  }
  const blockedUntil = new Date(blockedUntilMs).toISOString();
  return { kind, retry_after_ms: retryAfterMs, blocked_until: blockedUntil, limiter, clamped };
}

// The self-hosted relay meters its own 30-day ciphertext quota at the relay,
// and CTM learns it from the box client's LAST QUOTA FRAME — `~/.ctm-relay/client-state.json`'s
// `quota`, normalized by lib/relay-client.js `normalizeQuota()` `{used_30d, bytes_30d, reset_at,
// state}` — NOT from an HTTP 429 (rev 2 has none). The block SHAPE is the Dev Tunnels edge
// block's, `kind: 'account_quota'` and all, so lib/phone-access-health.js renders one card;
// only `limiter` names the source (`x-ctm-relay`).
const RELAY_QUOTA_LIMITER = 'x-ctm-relay';

/**
 * The relay's own quota block while its last QUOTA frame says `state: 'exceeded'`, else null.
 *
 * @param {{state?: string, reset_at?: string}|null} quota the box client's last QUOTA frame
 * @param {number} [nowMs]
 * @returns {{kind: string, retry_after_ms: number, blocked_until: string, limiter: string, clamped: boolean}|null}
 */
function parseRelayQuotaBlock(quota, nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const source = quota && typeof quota === 'object' ? quota : null;
  if (!source || String(source.state || '').trim().toLowerCase() !== 'exceeded') return null;
  const resetMs = Date.parse(source.reset_at || '');
  let retryAfterMs = EDGE_RATE_LIMIT_DEFAULT_RETRY_MS;
  let clamped = false;
  if (Number.isFinite(resetMs)) {
    retryAfterMs = Math.max(0, resetMs - now);
    if (retryAfterMs > EDGE_BLOCK_MAX_MS) {
      retryAfterMs = EDGE_BLOCK_MAX_MS;
      clamped = true;
    }
  }
  // The clamped window on every path — a reset epoch in the past counts as 0 (already
  // elapsed), a too-far one is pulled to the 7-day cap, exactly like parseTunnelEdgeRateLimit.
  return {
    kind: 'account_quota',
    retry_after_ms: retryAfterMs,
    blocked_until: new Date(now + retryAfterMs).toISOString(),
    limiter: RELAY_QUOTA_LIMITER,
    clamped,
  };
}

// The management API rate-limits CLI calls too. Retrying every 30 s watchdog tick never
// succeeds and never escalates — it burns the limit 510 times in a row. Back off exponentially
// (60 s floor, 30 min cap, jitter keeps each window in [raw/2, raw]) while the CLI keeps
// reporting rate limits; null for any other error (no backoff — recovery retries immediately).
const MANAGEMENT_BACKOFF_FLOOR_MS = 60_000;
const MANAGEMENT_BACKOFF_CAP_MS = 30 * 60_000;

function nextManagementBackoff(prev, errorText, nowMs = Date.now(), random = Math.random) {
  if (!/rate limit exceeded/i.test(String(errorText || ''))) return null;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const failures = (prev && Number(prev.failures) || 0) + 1;
  const raw = Math.min(MANAGEMENT_BACKOFF_CAP_MS, Math.max(MANAGEMENT_BACKOFF_FLOOR_MS, MANAGEMENT_BACKOFF_FLOOR_MS * 2 ** (failures - 1)));
  let jitter = Number(random());
  if (!Number.isFinite(jitter)) jitter = 0;
  const delay = Math.max(MANAGEMENT_BACKOFF_FLOOR_MS, Math.round(raw * (0.5 + jitter * 0.5)));
  return {
    failures,
    until: new Date(now + delay).toISOString(),
    last_error: String(errorText).slice(0, 300),
  };
}

// The backoff object while its window is still in the future, else null (expired or absent).
// One gate helper for every restore call site so the "wait it out" decision is one truth.
function managementBackoffActive(state, nowMs = Date.now()) {
  const backoff = state && state.management_backoff;
  const untilMs = Date.parse(backoff && backoff.until || '');
  return Number.isFinite(untilMs) && nowMs < untilMs ? backoff : null;
}

// Microsoft enforces a 5 GB per-user monthly bandwidth
// limit on Dev Tunnels. The account-wide truth is available from the CLI (`devtunnel limits -j`)
// even while the HOST is down — the edge 429 block is only visible while a probe is possible.
// Read it at most once per 30 min and warn from 80%.
const ACCOUNT_LIMITS_CHECK_INTERVAL_MS = 30 * 60_000;
const ACCOUNT_QUOTA_WARN_PERCENT = 80;

// Parse "YYYY-MM-DD h:mm[:ss] AM|PM" as LOCAL time (the CLI prints local time on this host).
function _parseLocalDateTime(text) {
  const match = String(text == null ? '' : text).trim()
    .match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  let hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const meridiem = (match[7] || '').toUpperCase();
  if (meridiem === 'PM' && hour < 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;
  const date = new Date(year, month - 1, day, hour, minute, second);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

// Parse the JSON body of `devtunnel limits -j`. The CLI may prefix a human line
// ("Logged in as x using Microsoft.") before the JSON; ignore everything before the first
// `{`/`[`. Accept a single object or an array; pick the BandwidthPerUser meter. NEVER copy
// `userName`/`provider` into the result (privacy: the account identity is not CTM's to store).
function parseDevtunnelLimits(stdout, nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const text = String(stdout == null ? '' : stdout);
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return null; // expected: non-JSON CLI output is "unparseable" → null per contract
  }
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const entry = entries.find((item) => item && typeof item === 'object' && item.name === 'BandwidthPerUser');
  if (!entry) return null;
  const current = String(entry.current == null ? '' : entry.current);
  const percentMatch = current.match(/\((\d+(?:\.\d+)?)%\)/);
  if (!percentMatch) return null;
  const percent = Number(percentMatch[1]);
  if (!Number.isFinite(percent)) return null;
  const usedText = current.replace(/\(\d+(?:\.\d+)?%\)/, '').trim();
  const resetsAt = _parseLocalDateTime(entry.resetsAfter);
  if (!resetsAt) return null;
  return {
    name: 'BandwidthPerUser',
    percent,
    used_text: usedText,
    limit_text: String(entry.limit == null ? '' : entry.limit).trim(),
    resets_at: resetsAt,
    checked_at: new Date(now).toISOString(),
  };
}

// Non-null only while the account's own meter says the monthly quota is spent
// (percent >= 100) AND its reset instant is still in the future. Returns { percent, resets_at }.
function accountQuotaExhausted(state, nowMs = Date.now()) {
  const limits = state && state.account_limits;
  if (!limits) return null;
  const percent = Number(limits.percent);
  const resetsMs = Date.parse(limits.resets_at || '');
  if (!Number.isFinite(percent) || percent < 100) return null;
  if (!Number.isFinite(resetsMs) || !(nowMs < resetsMs)) return null;
  return { percent, resets_at: limits.resets_at };
}

// --- vendor meter, window, pace ------
//
// `devtunnel limits -j` (the account meter) is one truth; `devtunnel show <id> -j` (this
// tunnel's own byte totals) is the OTHER — and it is the only number that cannot be silently
// zero. CTM reads both on the same ≥30 min watchdog tick and reconciles its ledger against the
// per-tunnel meter. The quota window is [resets_at − 1 calendar month, resets_at) computed
// in UTC from the account meter, not the UTC month start (which understated the period by up to
// 15 days), and the pace projection turns "used so far" into "on track to exhaust on <date>".

// Microsoft's per-user monthly Dev Tunnels bandwidth quota (the Dev Tunnels limits page: "5 GB
// per user", reset monthly). Same value the ledger exports as TUNNEL_BANDWIDTH_QUOTA_BYTES; kept
// as a local constant here because this module is PURE (no requires) — a test asserts they agree.
const ACCOUNT_QUOTA_BYTES = 5 * 1024 ** 3; // 5368709120
// When the account meter was never read, the window falls back to the trailing 30 days.
const QUOTA_WINDOW_FALLBACK_MS = 30 * 24 * 60 * 60_000;
const PACE_DAY_MS = 24 * 60 * 60_000;
// The CLI prints byte totals as rounded human sizes ("13256 MB"); the vendor's own rounding is
// decimal (the CLI rounds in MB = 1e6), so parse them the same way. KB/MB/GB/TB accepted.
const DEVTUNNEL_SIZE_UNITS = Object.freeze({ b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12 });

// "13256 MB" → 13256000000 · "1.5 GB" → 1500000000 · "-1 MB"/"x MB"/"" → null.
function _parseDevtunnelSize(text) {
  const match = String(text == null ? '' : text).trim().match(/^(\d+(?:\.\d+)?)\s*([kmgt]?b)?$/i);
  if (!match) return null;
  const scale = DEVTUNNEL_SIZE_UNITS[String(match[2] || 'b').toLowerCase()];
  if (!Number.isFinite(scale)) return null;
  const bytes = Math.round(Number(match[1]) * scale);
  return Number.isFinite(bytes) ? bytes : null;
}

// Parse the JSON body of `devtunnel show <tunnelId> -j`. Tolerant in exactly the same way as
// parseDevtunnelLimits: the CLI may print a human line before the JSON, so everything before the
// first `{`/`[` is ignored, and any parse failure yields null (the caller keeps its last value).
// MB = 1e6, GB = 1e9, KB = 1e3 (the CLI's own rounding); never throws.
function parseDevtunnelShow(stdout, nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const text = String(stdout == null ? '' : stdout);
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start));
  } catch {
    return null; // expected: non-JSON CLI output is "unparseable" → null per contract
  }
  const tunnel = parsed && typeof parsed === 'object' ? parsed.tunnel : null;
  if (!tunnel || typeof tunnel !== 'object') return null;
  const downloadBytes = _parseDevtunnelSize(tunnel.downloadTotal);
  const uploadBytes = _parseDevtunnelSize(tunnel.uploadTotal);
  if (downloadBytes === null || uploadBytes === null) return null;
  return {
    download_bytes: downloadBytes,
    upload_bytes: uploadBytes,
    checked_at: new Date(now).toISOString(),
  };
}

// The quota window [resets_at − 1 calendar month (UTC), resets_at). A January reset rolls
// back to December of the previous year (Date.UTC normalizes the negative month). With no
// account meter to read, the window is the trailing 30 days ending now.
function quotaWindow(accountLimits, nowMs = Date.now()) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const resetsMs = Date.parse((accountLimits && accountLimits.resets_at) || '');
  if (!Number.isFinite(resetsMs)) {
    return { start_ms: now - QUOTA_WINDOW_FALLBACK_MS, end_ms: now };
  }
  const reset = new Date(resetsMs);
  const startMs = Date.UTC(
    reset.getUTCFullYear(), reset.getUTCMonth() - 1, reset.getUTCDate(),
    reset.getUTCHours(), reset.getUTCMinutes(), reset.getUTCSeconds(), reset.getUTCMilliseconds(),
  );
  return { start_ms: startMs, end_ms: resetsMs };
}

// Pace. projected_bytes = used_bytes × window_ms / elapsed_ms. exhaust_at_ms is the instant
// the current average rate reaches the quota (null unless that is strictly inside the window, so
// a comfortable month projects no date and the caller renders no line). budget_bytes_per_day is
// the even spend that exactly fills the window; last24h_bytes is echoed for the line's tail.
function quotaPace({
  usedBytes,
  windowStartMs,
  windowEndMs,
  nowMs,
  quotaBytes = ACCOUNT_QUOTA_BYTES,
  last24hBytes = 0,
} = {}) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const quota = Number.isFinite(quotaBytes) && quotaBytes > 0 ? quotaBytes : ACCOUNT_QUOTA_BYTES;
  const start = Number.isFinite(windowStartMs) ? windowStartMs : now - QUOTA_WINDOW_FALLBACK_MS;
  const end = Number.isFinite(windowEndMs) && windowEndMs > start ? windowEndMs : start + QUOTA_WINDOW_FALLBACK_MS;
  const windowMs = end - start;
  const elapsedMs = Math.min(Math.max(now - start, 0), windowMs);
  const used = Number.isFinite(usedBytes) && usedBytes > 0 ? usedBytes : 0;
  const last24h = Number.isFinite(last24hBytes) && last24hBytes > 0 ? Math.round(last24hBytes) : 0;
  const pace = {
    projected_bytes: 0,
    exhaust_at_ms: null,
    budget_bytes_per_day: windowMs > 0 ? Math.round((quota * PACE_DAY_MS) / windowMs) : 0,
    last24h_bytes: last24h,
  };
  if (!windowMs || elapsedMs <= 0 || used <= 0) return pace;
  const projected = Math.round((used * windowMs) / elapsedMs);
  pace.projected_bytes = projected;
  if (projected > quota) {
    // projected > quota ⟹ quota × elapsed / used < window_ms ⟹ the instant is inside the window.
    // Clamped to [now, end]: an already-spent meter exhausts "now", never a date in the past.
    const at = start + (quota * elapsedMs) / used;
    pace.exhaust_at_ms = Math.min(Math.max(Math.round(at), now), end);
  }
  return pace;
}

// The persisted edge block while blocked_until is still in the future, else null.
function edgeBlockActive(edgeBlock, nowMs = Date.now()) {
  const block = edgeBlock;
  const untilMs = Date.parse(block && block.blocked_until || '');
  return Number.isFinite(untilMs) && nowMs < untilMs ? block : null;
}

// Whether a persisted edge block still suppresses the public probe. Suppression is
// bounded by TWO clocks: the block's own window AND one recheck hour since it was observed —
// the watchdog re-probes the edge at most once per hour during a block, so a stale or forged
// block can never silence probing indefinitely. Health display/pairability keep the softer
// edgeBlockActive (blocked_until alone); only the probe gate uses this bounded form.
// When observed_at is missing (legacy state), blocked_until alone decides — and blocked_until
// is capped at EDGE_BLOCK_MAX_MS at parse time, so the max still bounds suppression.
function edgeBlockSuppressesProbe(edgeBlock, nowMs = Date.now()) {
  const block = edgeBlock;
  if (!block) return null;
  const untilMs = Date.parse(block.blocked_until || '');
  if (!Number.isFinite(untilMs)) return null;
  const observedMs = Date.parse(block.observed_at || '');
  const limitMs = Number.isFinite(observedMs)
    ? Math.min(untilMs, observedMs + EDGE_BLOCK_RECHECK_MS)
    : untilMs;
  return nowMs < limitMs ? block : null;
}

// The 30 s watchdog used to print one "recovery failed" line per tick for the SAME
// failure — 510 identical lines per quota window. The latch remembers the last spoken
// tuple and only speaks when it changes; standing conditions (management backoff / edge
// block) are announced once per transition, and any ok result forgets the latch.
function createTunnelRecoveryLogLatch(log = console.log) {
  let last = null;
  function speak(tuple, line) {
    if (last === tuple) return; // same condition again — already reported
    last = tuple;
    log(line);
  }
  function onFailure(result, reason = 'watchdog') {
    if (result.reason === 'management_backoff') {
      const tuple = `management_backoff\u0000${result.retry_at || ''}`;
      speak(tuple, `  Microsoft dev tunnel management API rate-limited; backing off until ${result.retry_at || 'the backoff window elapses'}`);
      return;
    }
    if (result.reason === 'tunnel_quota_blocked') {
      const block = result.edge_block || {};
      if (block.blocked_until) {
        const tuple = `tunnel_quota_blocked\u0000edge\u0000${block.blocked_until || ''}`;
        speak(tuple, `  Microsoft dev tunnel blocked by the Dev Tunnels edge (HTTP 429, ${block.kind || 'unknown'}) until ${block.blocked_until}`);
        return;
      }
      // The SAME reason is reused when Microsoft's own account meter (quota_source
      // 'account_limits') is what holds restores — no edge block to name, so name the meter.
      const until = result.retry_at || '';
      const tuple = `tunnel_quota_blocked\u0000account_limits\u0000${until}`;
      speak(tuple, `  Microsoft dev tunnel monthly bandwidth quota is spent (${result.quota_source || 'account_limits'}); waiting until ${until || 'the quota resets'}`);
      return;
    }
    const tuple = `${result.reason || result.error_code || ''}\u0000${result.error || ''}`;
    speak(tuple, `  Microsoft dev tunnel recovery failed (${reason}): ${result.error}`);
  }
  function onHealthy() {
    last = null; // healthy again — the next failure must be spoken
  }
  return { onFailure, onHealthy };
}

module.exports = {
  EDGE_RATE_LIMIT_DEFAULT_RETRY_MS,
  EDGE_BLOCK_MAX_MS,
  EDGE_BLOCK_RECHECK_MS,
  MANAGEMENT_BACKOFF_FLOOR_MS,
  MANAGEMENT_BACKOFF_CAP_MS,
  ACCOUNT_LIMITS_CHECK_INTERVAL_MS,
  ACCOUNT_QUOTA_WARN_PERCENT,
  ACCOUNT_QUOTA_BYTES,
  QUOTA_WINDOW_FALLBACK_MS,
  RELAY_QUOTA_LIMITER,
  _headerValue,
  _perPortRateLimitField,
  parseTunnelEdgeRateLimit,
  parseRelayQuotaBlock,
  parseDevtunnelLimits,
  parseDevtunnelShow,
  quotaWindow,
  quotaPace,
  accountQuotaExhausted,
  nextManagementBackoff,
  managementBackoffActive,
  edgeBlockActive,
  edgeBlockSuppressesProbe,
  createTunnelRecoveryLogLatch,
};

