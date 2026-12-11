'use strict';
// Create a bash session running spinner.sh on the dev CTM via its WebSocket (desktop surface).
// CLI: node create.js <port> [label]
// Module: createSession({ port, label }) -> Promise<{ created }>
const WebSocket = require('ws');
const path = require('path');

const SPINNER = path.join(__dirname, 'spinner.sh');

function createSession({ port, label = 'egress-spinner', timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/`);
    let created = false;
    let settled = false;
    let timer = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { ws.close(); } catch { /* expected: already closing — nothing to tear down */ }
      if (err) reject(err); else resolve(value);
    };
    function clientInfo(epoch) { ws.send(JSON.stringify({ type: 'client-info', assetEpoch: epoch || 'unknown', terminalProtocol: 2, surface: 'desktop', frameProtocol: 2 })); }
    ws.on('open', () => clientInfo());
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw); } catch { return; }
      if (m.type === 'terminal-protocol-incompatible' && m.requiredAssetEpoch) { clientInfo(m.requiredAssetEpoch); return; }
      if (!created && (m.type === 'client-update-available' || m.type === 'sessions' || m.type === 'state' || m.type === 'hello')) {
        created = true;
        ws.send(JSON.stringify({ type: 'create', cmd: 'bash', args: [SPINNER], cwd: '/tmp', label, title: label, cols: 80, rows: 40 }));
        // Give the server a beat to register the session before the caller starts measuring.
        setTimeout(() => finish(null, { created: true }), 3000);
      }
    });
    ws.on('error', (e) => finish(new Error('ws error ' + e.message)));
    ws.on('close', () => finish(null, { created }));
    timer = setTimeout(() => finish(null, { created }), timeoutMs);
  });
}

module.exports = { createSession };

if (require.main === module) {
  const port = Number(process.argv[2] || 4733);
  const label = process.argv[3] || 'egress-spinner';
  createSession({ port, label })
    .then((r) => { console.log('create done', JSON.stringify(r)); process.exit(0); })
    .catch((e) => { console.error('create failed', e.message); process.exit(1); });
}
