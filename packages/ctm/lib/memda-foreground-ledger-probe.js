'use strict';

// Extracted verbatim out of memda-supervisor.js's
// defaultCheckForegroundLedger() — no behavior change — purely to create
// real file-size-ratchet headroom in that file. Takes `port`/`token`
// explicitly rather than closing over the supervisor's instance state, so
// this module has no dependency on memda-supervisor.js at all.
//
// A cheap, best-effort GET of memda's
// /healthz endpoint (see packages/agent/server.js) to pick up
// `readiness.foreground_ledger_error` — a low-severity marker that the
// foreground-contract's exemption ledger failed OPEN (invalid/expired
// entries dropped, contract kept running — see
// packages/agent/lib/foreground-contract.js). Deliberately fire-and-forget-shaped:
// any failure (timeout, non-200, bad JSON) resolves `{ ok: false }` rather
// than rejecting, so it can never affect readiness/liveness decisions.
//
// This is also the cheapest path to memda's golden-four `wal` and
// `jobs_stale` readings — both already in-memory-only fields on memda's
// /healthz response — so this same tick opportunistically picks them up
// too instead of CTM adding a second outbound poll for them.

const http = require('http');

function probeForegroundLedger(port, token) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/healthz',
      method: 'GET',
      timeout: 2000,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          resolve({ ok: false, code: `http_${res.statusCode}` });
          return;
        }
        try {
          const parsed = raw.trim() ? JSON.parse(raw) : null;
          resolve({
            ok: true,
            // The daemon's own process.pid (packages/agent/lib/health.js composeHealthz) — the
            // duplicate-instance adoption (memda-duplicate-instance.js) needs the port owner.
            pid: Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null,
            ledgerError: parsed?.readiness?.foreground_ledger_error || null,
            wal: parsed?.wal || null,
            jobsStale: parsed?.jobs_stale || null,
            governor: parsed?.governor || null,
            memdaEventLoopP99Ms: Number.isFinite(Number(parsed?.event_loop?.p99_ms))
              ? Number(parsed.event_loop.p99_ms)
              : null,
            // Code-version staleness + schema-ahead, same opportunistic
            // /healthz tick as the fields above.
            code: parsed?.code || null,
            schema: parsed?.schema || null,
            // Memda /healthz readiness.brain_query — null until memda
            // reports it (older builds, or before the brain read service's first tick).
            brainQuery: parsed?.readiness?.brain_query || null,
            // Honest passthrough of memda's own readiness.gatewayConfig
            // field (see packages/agent/server.js ~:215) — true once the gateway
            // client's own ready/adopt IPC has landed, i.e. the gateway has
            // answered healthy. Preferred over a second /_healthz socket to
            // 3458.
            gatewayRunning: !!parsed?.readiness?.gatewayConfig?.running,
          });
        } catch (err) {
          resolve({ ok: false, code: 'invalid_json', message: err.message });
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', (err) => resolve({ ok: false, code: err?.code || 'request_failed' }));
    req.end();
  });
}

module.exports = { probeForegroundLedger };
