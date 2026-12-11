#!/usr/bin/env node
//
// Phase 5 soak gate. Drives a RUNNING /ctm-dev instance under the real read-handler poll
// pattern while measuring keystroke-echo latency, then reads the event-loop budget endpoint.
// Asserts keystroke-echo p95 and that no single op dominates — so a main-loop regression in a
// hot path fails here, before it reaches the primary.
//
// NOT part of `npm test` (named without `.test`). Opt-in, points at a dev port:
//   CTM_TEST_PORT=$DEV_CTM_PORT node tests/event-loop-soak.js
// Skips cleanly (exit 0) when no target is configured or it is unreachable; refuses port 3456.
//
// Tunables (env): SOAK_SESSIONS (3), SOAK_SECONDS (20), SOAK_ECHO_P95_MS (120),
//   SOAK_MAX_OP_SHARE_PCT (70).

const http = require('http');
try { require.resolve('ws'); } catch { console.log('SKIP: ws module not available'); process.exit(0); }
const { connectTerminalWebSocket } = require('./ws-terminal-handshake');

const PORT = process.env.CTM_TEST_PORT || process.env.DEV_CTM_PORT || '';
const HOST = '127.0.0.1';
const SESSIONS = Math.max(1, Number(process.env.SOAK_SESSIONS) || 3);
const SECONDS = Math.max(5, Number(process.env.SOAK_SECONDS) || 20);
const ECHO_P95_BUDGET = Math.max(20, Number(process.env.SOAK_ECHO_P95_MS) || 120);
const MAX_OP_SHARE = Math.max(10, Number(process.env.SOAK_MAX_OP_SHARE_PCT) || 70);

function skip(reason) { console.log(`SKIP: ${reason}`); process.exit(0); }
function getJson(path) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port: PORT, path, timeout: 4000 }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}
const pctl = (a, p) => (a.length ? a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : 0);

function waitForMessage(ws, predicate, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('timed out waiting for terminal websocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (!predicate(message)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(message);
    };
    ws.on('message', onMessage);
  });
}

function terminalFrameText(message) {
  if (message.type === 'frame') return String(message.ansiPatch || '');
  if (message.type === 'snapshot' || message.type === 'output') return String(message.data || '');
  return '';
}

async function main() {
  if (!PORT) skip('no target (set CTM_TEST_PORT)');
  if (String(PORT) === '3456') skip('refusing to run against the primary (3456)');
  if (!(await getJson('/api/services/status'))) skip(`target not reachable on ${HOST}:${PORT}`);

  await getJson('/api/diagnostics/event-loop?reset=1'); // start a clean budget window
  const rs = (await getJson('/api/recent-sessions?limit=50')) || {};
  const existing = (rs.sessions || []).map((s) => s.sessionId).filter(Boolean);

  const ws = await connectTerminalWebSocket(`ws://${HOST}:${PORT}`);
  const echoes = [];
  const made = [];
  let pollTimer = null;
  for (let i = 0; i < SESSIONS; i++) {
    const id = `soak-${Date.now()}-${i}`;
    made.push(id);
    const created = waitForMessage(ws, (message) => message.type === 'created' && message.id === id);
    ws.send(JSON.stringify({ type: 'create', id, cmd: i === 0 ? 'cat' : 'bash', cols: 120, rows: 30 }));
    try {
      await created;
    } catch (error) {
      for (const madeId of made) {
        try { ws.send(JSON.stringify({ type: 'kill', id: madeId })); } catch {}
      }
      try { ws.close(); } catch {}
      throw error;
    }
  }
  // One full-set `view` declaration replaces the deleted per-id subscribe.
  ws.send(JSON.stringify({ type: 'view', ids: made.slice(), activeId: made[0] || '', reason: 'soak' }));

  // Concurrent read-handler poll load (the real demand that makes handlers hot).
  pollTimer = setInterval(() => {
    getJson('/api/recent-sessions?limit=50');
    const id = existing[Math.floor(Math.random() * existing.length)] || made[0];
    if (id) { getJson(`/api/session/prompts?id=${id}`); getJson(`/api/session/messages?id=${id}`); }
  }, 250);

  // Keystroke-echo probe loop against the first session.
  const target = made[0];
  let pending = null;
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'frame' && m.id === target && Number(m.seq) > 0) {
      try { ws.send(JSON.stringify({ type: 'ack', id: target, seq: Number(m.seq) })); } catch {}
    }
    const text = terminalFrameText(m);
    if (m.id === target && pending && text.includes(pending.token)) {
      echoes.push(performance.now() - pending.t);
      pending = null;
    }
  });
  const stopAt = Date.now() + SECONDS * 1000;
  let probeIndex = 0;
  while (Date.now() < stopAt) {
    if (!pending) {
      const token = `ctmecho${probeIndex.toString(36).padStart(4, '0')}`;
      probeIndex++;
      pending = { token, t: performance.now() };
      ws.send(JSON.stringify({ type: 'input', id: target, data: `${token}\r` }));
    }
    await new Promise((r) => setTimeout(r, 60));
  }

  clearInterval(pollTimer);
  const budget = (await getJson('/api/diagnostics/event-loop')) || {};
  for (const id of made) { try { ws.send(JSON.stringify({ type: 'kill', id })); } catch {} }
  try { ws.close(); } catch {}

  const p50 = pctl(echoes, 0.5), p95 = pctl(echoes, 0.95);
  const top = (budget.topOps || [])[0];
  const topShare = top && budget.totalBlockedMs ? Math.round((100 * top.sumMs) / budget.totalBlockedMs) : 0;
  console.log(`\n=== event-loop soak (${SESSIONS} sessions, ${SECONDS}s) ===`);
  console.log(`keystroke echo: n=${echoes.length} p50=${p50}ms p95=${p95}ms (budget p95<${ECHO_P95_BUDGET}ms)`);
  console.log(`event-loop budget: blocks=${budget.blocks} totalBlockedMs=${budget.totalBlockedMs} busyPct=${budget.busyPct} unknownShare=${budget.unknownSharePct}%`);
  if (top) console.log(`top op: ${top.name} ${top.sumMs}ms (${topShare}% of blocked) (budget <${MAX_OP_SHARE}%)`);

  const fails = [];
  // Keystroke-echo p95 is the primary gate (the user-perceptible signal).
  if (echoes.length < 10) fails.push(`keystroke-echo produced only ${echoes.length} samples; need at least 10`);
  else if (p95 > ECHO_P95_BUDGET) fails.push(`keystroke-echo p95 ${p95}ms > ${ECHO_P95_BUDGET}ms`);
  // Op-share is only meaningful with a real sample — a single one-time block (e.g. session
  // spawn at boot) is trivially 100%, so require enough blocks before asserting it.
  if (top && budget.blocks >= 5 && topShare > MAX_OP_SHARE) fails.push(`op ${top.name} is ${topShare}% of blocked time > ${MAX_OP_SHARE}%`);
  if (fails.length) { console.error('\nSOAK FAIL:\n  - ' + fails.join('\n  - ')); process.exitCode = 1; }
  else console.log('\nSOAK PASS');
}

main().catch((e) => { console.error('soak error:', e && e.message || e); process.exitCode = 1; });
