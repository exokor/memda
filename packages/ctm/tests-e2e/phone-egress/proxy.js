'use strict';
// Counting proxy that stands in for the devtunnel host process in front of a dev CTM.
// Usage: node proxy.js --listen 4799 --upstream 4733 --mode none|forwarded|tunnelhost [--ledger file] [--bearer token]
// mode none      : Host rewritten to localhost:<upstream> (looks like an on-box client)
// mode forwarded : Host=localhost:<upstream> + X-Forwarded-For/Host/Proto (what we believe the real host does)
// mode tunnelhost: Host=<id>-<port>.usw2.devtunnels.ms + X-Forwarded-* (what the tunnel mode assumes)
// --bearer <tok> : set Authorization: Bearer <tok> on every proxied request/upgrade that carries
//                  none, so a fresh browser profile (no claim cookie) is authorized as the phone.
const http = require('http');
const net = require('net');
const fs = require('fs');
const args = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => a.startsWith('--') ? [a.slice(2), arr[i + 1]] : []).filter(Boolean));
const LISTEN = Number(args.listen || 4799);
const UP = Number(args.upstream || 4733);
const MODE = args.mode || 'none';
const BEARER = args.bearer || '';
const LEDGER = args.ledger || `/tmp/proxy-ledger-${LISTEN}.json`;
const TUNNEL_HOST = `x1y2z3w4-${UP}.usw2.devtunnels.ms`;
const ledger = { startedAt: Date.now(), http: {}, ws: { bytesOut: 0, bytesIn: 0, connections: 0, upgrades: 0, lastUpgrade: null }, marks: [] };
function cls(p) {
  if (p === '/m' || p === '/m/' || p === '/m/index.html') return 'm-html';
  if (/^\/(js|css|fonts)\//.test(p) || /^\/m\/[^/]+\.[A-Za-z0-9]+$/.test(p)) return 'static';
  const m = p.match(/^\/api\/([^/?#]+)(?:\/([^/?#]+))?/);
  if (m) return `api:${m[1]}${m[2] && !/^[0-9a-f-]{8,}$/.test(m[2]) ? '/' + m[2] : ''}`;
  return 'other:' + p.slice(0, 40);
}
// `bytes` is the HTTP/1.1 wire (status line + every header + body); `bodyBytes` is the body alone.
// The real tunnel speaks HTTP/2 to the phone, where HPACK collapses the repeated ~800 B security
// header set (CSP, HSTS, permissions-policy) to a few bytes — so a budget compares bodies, and the
// head total is reported beside it as the HTTP/1.1 artifact it is.
function add(path, bytes, bodyBytes, status, enc) {
  const k = cls(path);
  const e = ledger.http[k] || (ledger.http[k] = { requests: 0, bytes: 0, bodyBytes: 0, status: {}, enc: {} });
  e.requests += 1; e.bytes += bytes; e.bodyBytes += bodyBytes; e.status[status] = (e.status[status] || 0) + 1; if (enc) e.enc[enc] = (e.enc[enc] || 0) + 1;
}
function rewriteHeaders(h) {
  const out = { ...h };
  if (MODE === 'none') { out.host = `localhost:${UP}`; if (out.origin) out.origin = `http://localhost:${UP}`; }
  else {
    out.host = MODE === 'tunnelhost' ? TUNNEL_HOST : `localhost:${UP}`;
    out['x-forwarded-for'] = '203.0.113.9';
    out['x-forwarded-host'] = TUNNEL_HOST;
    out['x-forwarded-proto'] = 'https';
    if (out.origin) out.origin = `https://${TUNNEL_HOST}`;
  }
  // The phone (a fresh profile with no claim cookie) presents its identity as a bearer token.
  if (BEARER && !out.authorization) out.authorization = `Bearer ${BEARER}`;
  return out;
}
const server = http.createServer((req, res) => {
  if (req.url === '/__ctl/snapshot') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(ledger)); return; }
  if (req.url.startsWith('/__ctl/mark/')) { ledger.marks.push({ at: Date.now(), label: decodeURIComponent(req.url.slice(12)), snapshot: JSON.parse(JSON.stringify({ http: ledger.http, ws: ledger.ws })) }); res.end('ok'); return; }
  if (req.url === '/__ctl/drop-ws') { let n = 0; for (const s of wsSockets) { s.destroy(); n++; } res.end(String(n)); return; }
  const up = http.request({ host: '127.0.0.1', port: UP, method: req.method, path: req.url, headers: rewriteHeaders(req.headers) }, (ur) => {
    let bytes = 0; let bodyBytes = 0;
    const head = `HTTP/1.1 ${ur.statusCode} ${ur.statusMessage}\r\n` + Object.entries(ur.headers).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).join('\r\n') + '\r\n\r\n';
    bytes += Buffer.byteLength(head);
    res.writeHead(ur.statusCode, ur.headers);
    ur.on('data', (c) => { bytes += c.length; bodyBytes += c.length; res.write(c); });
    ur.on('end', () => { res.end(); add(req.url, bytes, bodyBytes, ur.statusCode, ur.headers['content-encoding']); });
  });
  up.on('error', (e) => { res.statusCode = 502; res.end('proxy error ' + e.message); });
  req.pipe(up);
});
const wsSockets = new Set();
server.on('upgrade', (req, socket, head) => {
  const h = rewriteHeaders(req.headers);
  const reqLine = `${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n';
  const up = net.connect(UP, '127.0.0.1', () => { up.write(reqLine); if (head && head.length) up.write(head); });
  ledger.ws.upgrades += 1; ledger.ws.connections += 1; wsSockets.add(socket);
  // Record the upgrade's extension negotiation so a budget test can prove permessage-deflate
  // actually fired: the browser's offer is in the request headers, the accepted set is in the
  // 101 response head the upstream sends (parsed once, line-preserving, then never buffered again).
  ledger.ws.offerExtensions = String(h['sec-websocket-extensions'] || '');
  let respHead = Buffer.alloc(0);
  let respParsed = false;
  let outBytes = 0, inBytes = 0;
  up.on('data', (c) => {
    if (!respParsed) {
      respHead = Buffer.concat([respHead, c]);
      const end = respHead.indexOf('\r\n\r\n');
      if (end !== -1) {
        respParsed = true;
        const lines = respHead.slice(0, end).toString('latin1').split('\r\n');
        const extLine = lines.find((l) => /^sec-websocket-extensions:/i.test(l)) || '';
        ledger.ws.lastUpgrade = {
          at: Date.now(),
          status: Number((lines[0] || '').split(' ')[1]) || 0,
          extensions: extLine.split(':').slice(1).join(':').trim(),
        };
      }
    }
    outBytes += c.length; ledger.ws.bytesOut += c.length; socket.write(c);
  });
  socket.on('data', (c) => { inBytes += c.length; ledger.ws.bytesIn += c.length; up.write(c); });
  let closed = false; const close = () => { if (closed) return; closed = true; wsSockets.delete(socket); ledger.ws.connections -= 1; socket.destroy(); up.destroy(); };
  up.on('close', close); socket.on('close', close); up.on('error', close); socket.on('error', close);
});
setInterval(() => fs.writeFileSync(LEDGER, JSON.stringify(ledger, null, 1)), 5000).unref();
server.listen(LISTEN, '127.0.0.1', () => console.log(`proxy ${MODE} listening ${LISTEN} -> ${UP} ledger ${LEDGER}`));
