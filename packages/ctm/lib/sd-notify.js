'use strict';

const { execFile, spawnSync } = require('child_process');

function notify(message, env = process.env) {
  const socketPath = String(env.NOTIFY_SOCKET || '').trim();
  if (!socketPath || !message) return false;
  const fields = String(message).split('\n').map((part) => part.trim()).filter(Boolean);
  if (!fields.length) return false;
  try {
    const result = spawnSync('systemd-notify', [`--pid=${process.pid}`, ...fields], {
      env: { ...process.env, ...env },
      stdio: 'ignore',
      timeout: 1000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function notifyAsync(message, env = process.env) {
  const socketPath = String(env.NOTIFY_SOCKET || '').trim();
  if (!socketPath || !message) return false;
  const fields = String(message).split('\n').map((part) => part.trim()).filter(Boolean);
  if (!fields.length) return false;
  try {
    const child = execFile('systemd-notify', [`--pid=${process.pid}`, ...fields], {
      env: { ...process.env, ...env },
      timeout: 1000,
    }, () => {});
    if (typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}

function watchdogIntervalMs(env = process.env) {
  const usec = Number(env.WATCHDOG_USEC || 0);
  if (!Number.isFinite(usec) || usec <= 0) return 0;
  return Math.max(1000, Math.floor(usec / 2000));
}

function ready(status = 'ready') {
  return notify(`READY=1\nSTATUS=${status}`);
}

function watchdog() {
  return notifyAsync('WATCHDOG=1');
}

function stopping(status = 'stopping') {
  return notifyAsync(`STOPPING=1\nSTATUS=${status}`);
}

module.exports = {
  notify,
  notifyAsync,
  ready,
  stopping,
  watchdog,
  watchdogIntervalMs,
};
