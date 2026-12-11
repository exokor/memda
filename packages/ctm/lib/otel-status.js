'use strict';

// GET /api/otel/status body. `configured` is the config text; `last_record_at` and
// `records_24h` come ONLY from OTLP records the receiver actually received (in memory, reset on
// restart). Config alone never reads as working.

const SERVICE_MATCH = { codex: /codex/i, 'claude-code': /claude/i };

function receiptFor(agent, stats) {
  const re = SERVICE_MATCH[agent];
  let last = null; let n = 0;
  if (re) {
    for (const [service, r] of Object.entries((stats && stats.services) || {})) {
      if (!re.test(service)) continue;
      if (!last || r.last_record_at > last) last = r.last_record_at;
      n += r.records_24h;
    }
  }
  return { last_record_at: last, records_24h: last ? n : 0 };
}

function buildOtelAgentStatus({ agent, hookState, port, receiptStats }) {
  const configured = hookState === 'installed' || hookState === 'outdated';
  return {
    configured,
    endpoint: SERVICE_MATCH[agent] && configured ? `http://localhost:${port}${agent === 'codex' ? '/v1/logs' : ''}` : null,
    ...receiptFor(agent, receiptStats),
  };
}

module.exports = { buildOtelAgentStatus };
