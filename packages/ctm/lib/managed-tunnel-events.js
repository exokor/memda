'use strict';

const HOST_EVENT_LIMIT = 30;
const HOST_EVENT_REPEAT_SUPPRESS_MS = 30 * 1000;

function classifyDevTunnelHostEventText(text) {
  const t = String(text || '');
  if (!t.trim()) return null;
  if (/unauthoriz|forbidden|authentication failed|login\s+required|token[^\n]{0,60}(expired|invalid|refresh)/i.test(t)) {
    return 'auth_failure';
  }
  if (/connection\s*lost|session closed/i.test(t)) return 'connection_lost';
  if (/relay restored|reconnected/i.test(t)) return 'reconnected';
  return null;
}

function createManagedTunnelEvents({ withManagedTunnelLease, loadManagedTunnelState, writeManagedTunnelState }) {
  function reportFailure() {
    console.warn('[devtunnel] host event could not be persisted');
  }

  async function appendManagedTunnelHostEvent(event, options = {}) {
    if (!event || !event.type) return null;
    try {
      return await withManagedTunnelLease(options, async (leasedOptions) => {
        const state = loadManagedTunnelState(leasedOptions);
        if (!state || !state.tunnel_id) return null;
        const expectedHostPid = Number(options.expectedHostPid);
        if (Number.isInteger(expectedHostPid) && expectedHostPid > 0 && Number(state.pid) !== expectedHostPid) return null;
        const events = Array.isArray(state.host_events) ? state.host_events : [];
        const at = new Date().toISOString();
        const last = events.length ? events[events.length - 1] : null;
        const suppressMs = Number(options.hostEventRepeatSuppressMs || HOST_EVENT_REPEAT_SUPPRESS_MS);
        if (last && last.type === event.type && (Date.parse(at) - (Date.parse(last.at) || 0)) < suppressMs) return null;
        const entry = { at, type: String(event.type), detail: String(event.detail || '').slice(0, 240) };
        state.host_events = [...events, entry].slice(-HOST_EVENT_LIMIT);
        writeManagedTunnelState(state, leasedOptions);
        return entry;
      });
    } catch {
      reportFailure();
      return null;
    }
  }

  function watchDevTunnelHostOutput(child, options = {}) {
    let carry = '';
    let draining = false;
    const pending = [];
    const expectedHostPid = Number(child && child.pid);

    function notifySettled(event, entry) {
      if (typeof options.onHostEventSettled !== 'function') return;
      try {
        options.onHostEventSettled({ event, persisted: !!entry });
      } catch {
        reportFailure();
      }
    }

    async function drain() {
      while (pending.length) {
        const event = pending.shift();
        let entry = null;
        try {
          entry = await appendManagedTunnelHostEvent(event, {
            ...options,
            ...(Number.isInteger(expectedHostPid) && expectedHostPid > 0 ? { expectedHostPid } : {}),
          });
        } catch {
          reportFailure();
        }
        notifySettled(event, entry);
      }
    }

    function kickDrain() {
      if (draining) return;
      draining = true;
      Promise.resolve().then(drain).then(() => {
        draining = false;
        if (pending.length) kickDrain();
      }, () => {
        draining = false;
        reportFailure();
        if (pending.length) kickDrain();
      });
    }

    function scan(chunk) {
      const text = carry + String(chunk || '');
      carry = text.slice(-200);
      const type = classifyDevTunnelHostEventText(text);
      if (!type) return;
      const event = { type, detail: text.trim().slice(-240) };
      if (!Number.isInteger(expectedHostPid) || expectedHostPid <= 0) {
        notifySettled(event, null);
        return;
      }
      pending.push(event);
      if (pending.length > HOST_EVENT_LIMIT) pending.shift();
      kickDrain();
    }

    if (child && child.stdout) child.stdout.on('data', scan);
    if (child && child.stderr) child.stderr.on('data', scan);
  }

  return { appendManagedTunnelHostEvent, watchDevTunnelHostOutput };
}

module.exports = {
  HOST_EVENT_LIMIT,
  HOST_EVENT_REPEAT_SUPPRESS_MS,
  classifyDevTunnelHostEventText,
  createManagedTunnelEvents,
};
