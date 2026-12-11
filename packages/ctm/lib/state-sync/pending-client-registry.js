'use strict';

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function createPendingClientRegistry(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = positiveInt(options.ttlMs, 30000);
  const maxSessions = positiveInt(options.maxSessions, 512);
  const maxClientsPerSession = positiveInt(options.maxClientsPerSession, 32);
  const sessions = new Map();
  const counters = {
    remembered: 0,
    consumed: 0,
    expired: 0,
    detached: 0,
    capacityRejected: 0,
    staleGenerationRejected: 0,
  };

  function prune(at = now()) {
    let removed = 0;
    for (const [sessionId, clients] of sessions) {
      for (const [clientId, entry] of clients) {
        if (entry.expiresAt > at) continue;
        clients.delete(clientId);
        counters.expired += 1;
        removed += 1;
      }
      if (clients.size === 0) sessions.delete(sessionId);
    }
    return removed;
  }

  function remember(event = {}) {
    const sessionId = String(event.sessionId || '');
    const clientId = String(event.clientId || '');
    const socketGeneration = Math.max(0, Number(event.socketGeneration) || 0);
    if (!sessionId || !clientId) return { accepted: false, reason: 'invalid-identity' };
    const at = now();
    prune(at);
    let clients = sessions.get(sessionId);
    if (!clients) {
      if (sessions.size >= maxSessions) {
        counters.capacityRejected += 1;
        return { accepted: false, reason: 'pending-session-capacity' };
      }
      clients = new Map();
      sessions.set(sessionId, clients);
    }
    const existing = clients.get(clientId);
    if (existing && existing.socketGeneration > socketGeneration) {
      counters.staleGenerationRejected += 1;
      return { accepted: false, reason: 'stale-socket-generation' };
    }
    if (!existing && clients.size >= maxClientsPerSession) {
      counters.capacityRejected += 1;
      return { accepted: false, reason: 'pending-client-capacity' };
    }
    clients.set(clientId, {
      clientId,
      socketGeneration,
      rememberedAt: at,
      expiresAt: at + ttlMs,
    });
    counters.remembered += 1;
    return { accepted: true, replaced: !!existing };
  }

  function take(sessionIdValue) {
    const sessionId = String(sessionIdValue || '');
    prune();
    const clients = sessions.get(sessionId);
    if (!clients) return [];
    sessions.delete(sessionId);
    const result = Array.from(clients.values(), entry => ({
      clientId: entry.clientId,
      socketGeneration: entry.socketGeneration,
    }));
    counters.consumed += result.length;
    return result;
  }

  function detach(event = {}) {
    const sessionId = String(event.sessionId || '');
    const clientId = String(event.clientId || '');
    const socketGeneration = Math.max(0, Number(event.socketGeneration) || 0);
    const clients = sessions.get(sessionId);
    const existing = clients?.get(clientId);
    if (!existing || existing.socketGeneration !== socketGeneration) return false;
    clients.delete(clientId);
    if (clients.size === 0) sessions.delete(sessionId);
    counters.detached += 1;
    return true;
  }

  function deleteSession(sessionIdValue) {
    const clients = sessions.get(String(sessionIdValue || ''));
    if (!clients) return 0;
    sessions.delete(String(sessionIdValue || ''));
    return clients.size;
  }

  function clear() {
    sessions.clear();
    for (const name of Object.keys(counters)) counters[name] = 0;
  }

  function snapshot() {
    const at = now();
    prune(at);
    let clients = 0;
    let oldestAgeMs = 0;
    for (const pending of sessions.values()) {
      clients += pending.size;
      for (const entry of pending.values()) {
        oldestAgeMs = Math.max(oldestAgeMs, Math.max(0, at - entry.rememberedAt));
      }
    }
    return {
      sessions: sessions.size,
      clients,
      oldestAgeMs,
      counters: { ...counters },
    };
  }

  return { remember, take, detach, deleteSession, prune, snapshot, clear };
}

module.exports = { createPendingClientRegistry };
