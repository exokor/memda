'use strict';

const WebSocket = require('ws');

function connectTerminalWebSocket(url, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      try { ws.terminate(); } catch {}
      reject(new Error('terminal websocket handshake timeout'));
    }, timeoutMs);
    const onMessage = (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type !== 'hello') return;
      const appVersion = msg.appVersion || {};
      ws.ctmClientId = String(msg.clientId || '');
      ws.ctmSocketGeneration = Number(msg.socketGeneration || 0);
      ws.send(JSON.stringify({
        type: 'client-info',
        terminalProtocol: Number(msg.terminalProtocol || appVersion.terminalProtocol || 0),
        assetEpoch: String(appVersion.assetEpoch || ''),
        surface: 'test',
      }));
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(ws);
    };
    ws.on('message', onMessage);
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

module.exports = { connectTerminalWebSocket };
