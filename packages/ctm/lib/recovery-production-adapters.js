'use strict';

const crypto = require('node:crypto');
const { writeHostRecord } = require('./host-registry');
const { readRecoveryHostRecords: listHostRecords } = require('./recovery-private-file');
const { openRecoveryHostChannel } = require('./recovery-host-channel');
const { sampleProcessBirth } = require('./process-birth');
const { sameProcess, duplicateViewportIsCurrent } = require('./surviving-owner-recovery');
const { verifyPreservedEvidence, recipeDigest } = require('./recovery-evidence');
const { upgradeRecoveryHost } = require('./recovery-host-upgrade');
const { waitFor } = require('../../../tools/wait-for');

function createRecoveryProductionAdapters({ dataDir, bootId, getTasks, getSession, manager, sampleProcess = sampleProcessBirth }) {
  const channels = new Map();
  function closeChannels() { for (const channel of channels.values()) channel.close(); channels.clear(); }
  async function channelFor(target, controller = false) {
    const key = `${target.hostId}:${controller}`;
    const existing = channels.get(key);
    if (existing) {
      try { existing.state = await existing.refresh(); return existing; }
      catch { existing.close(); channels.delete(key); /* HANDLE: redial only after fresh identity/record validation below */ }
    }
    const records = await listHostRecords(dataDir);
    const record = records.find((row) => row.hostId === target.hostId);
    if (!record || record.kind !== 'pool' || record.pid !== target.host.pid || record.socketPath !== target.socketPath) throw new Error('recovery requires matching pooled host record');
    const channel = await openRecoveryHostChannel({ dataDir, record, expectedHost: target.host, sampleProcess, controller, bootId });
    channels.set(key, channel);
    return channel;
  }
  async function viewport(channel, sessionId) {
    const requestId = crypto.randomUUID();
    const frame = await channel.request({ type: 'headless', sessionId, message: { type: 'getViewportText', sessionId, requestId } }, (reply) => reply.type === 'headless-message' && reply.message?.requestId === requestId);
    return frame.message;
  }
  async function probeHost(target, operation, persist) {
    const current = await sampleProcess(target.pid);
    if (!sameProcess(current, target) || current.uid !== target.uid || current.executable !== target.executable || current.nativeThreadId !== operation.nativeThreadId) return { state: 'unknown' };
    const duplicate = target.pid === operation.duplicate.pid;
    let channel;
    if (duplicate && operation.handoff && operation.handoff.phase !== 'released' && (await sampleProcess(target.host.pid)).state === 'dead') {
      channel = await upgradeRecoveryHost({ operation, channel: null, dataDir, bootId, sampleProcess, persist });
      target = operation.duplicate; channels.set(`${target.hostId}:true`, channel);
    } else channel = await channelFor(target, duplicate);
    const matches = channel.state.sessions.filter((row) => row.sessionId === operation.logicalSessionId && row.phase === 'running');
    if (matches.length !== 1 || matches[0].pid !== target.pid) return { state: 'unknown' };
    if (duplicate && channel.state.recoveryShutdownVersion !== 1) {
      channel = await upgradeRecoveryHost({ operation, channel, viewport: await viewport(channel, operation.logicalSessionId), dataDir, bootId, sampleProcess, persist });
      target = operation.duplicate;
      channels.set(`${target.hostId}:true`, channel);
    }
    let currentViewport = duplicate ? await viewport(channel, operation.logicalSessionId) : undefined;
    if (duplicate && operation.handoff?.phase === 'released' && !duplicateViewportIsCurrent(currentViewport) && !operation.handoff.repaintRequested) {
      if (!await verifyPreservedEvidence(operation, getTasks())) throw new Error('original writer changed before duplicate repaint');
      // The same conflicted process survived the fd transfer; its new mirror is
      // seed-only. One native retry key requests current output. It is never a
      // queued draft/prompt replay, and acquisition instead of conflict aborts.
      operation.handoff.repaintRequested = true; await persist(operation);
      const inputSeq = 1;
      await channel.request({ type: 'input', sessionId: operation.logicalSessionId, data: 'R', inputSeq }, (frame) => frame.type === 'input-ack' && frame.sessionId === operation.logicalSessionId && frame.inputSeq === inputSeq);
      await waitFor(async () => { currentViewport = await viewport(channel, operation.logicalSessionId); return currentViewport.seedProvenance === 'live' && currentViewport.writesPending === false; }, { timeoutMs: 3000, intervalMs: 100, label: 'fresh post-handoff viewport' });
    }
    return { state: 'running', hostId: target.hostId, pid: target.pid, birth: target.birth, logicalSessionId: operation.logicalSessionId, nativeThreadId: current.nativeThreadId, recipeDigest: recipeDigest(getTasks().find((task) => task.session_id === operation.logicalSessionId)), viewport: currentViewport };
  }
  async function shutdownDuplicate(target, operation) {
    // No fallible evidence re-check here: advance() verifies immediately before
    // persisting the 'retiring' intent, and a check after that commit could only
    // strand the operation with the intent written and the request never sent.
    // The request id is the one persisted with the 'retiring' intent, so every
    // re-send correlates; the host's incarnation fence makes a re-send idempotent.
    const requestId = operation.shutdownRequestId;
    let reply;
    try {
      const channel = await channelFor(operation.duplicate, true);
      reply = await channel.request({ type: 'recover-shutdown-session', sessionId: target.sessionId, requestId, expectedProcess: operation.duplicate, nativeThreadId: operation.nativeThreadId }, (frame) => frame.requestId === requestId);
    } catch (cause) { throw Object.assign(new Error(`duplicate shutdown unsent: ${cause?.message || cause}`, { cause }), { code: 'RECOVERY_SHUTDOWN_UNSENT' }); }
    if (reply?.type !== 'recovery-shutdown-ack') throw Object.assign(new Error('qualified duplicate retirement rejected'), { code: 'RECOVERY_SHUTDOWN_REJECTED', reason: reply?.reason || reply?.type || 'no-reply' });
  }
  async function refreshHost(operation) {
    // Refresh every surviving registry member before ordinary matching. Keeping
    // each prior serverBootId is essential: current-boot records are skipped.
    const updates = [];
    for (const record of await listHostRecords(dataDir)) {
      const host = await sampleProcess(record.pid);
      if (host.state === 'dead') continue;
      if (host.state !== 'alive' || host.uid !== process.getuid?.()) throw new Error('surviving host identity unavailable');
      const channel = await openRecoveryHostChannel({ dataDir, record, expectedHost: host, sampleProcess, bootId });
      try {
        const running = channel.state.sessions.filter((member) => member.phase === 'running' && Number.isSafeInteger(member.pid) && member.pid > 0);
        for (const member of running) {
          const process = await sampleProcess(member.pid);
          if (process.state !== 'alive') throw new Error('surviving member identity unavailable');
          if (member.sessionId === operation.logicalSessionId && (record.hostId !== operation.original.hostId || !sameProcess(process, operation.original))) throw new Error('duplicate owner remains live');
        }
        updates.push({ ...record, sessionIds: running.map((member) => member.sessionId) });
      } finally { channel.close(); }
    }
    for (const record of updates) await writeHostRecord(dataDir, record);
    closeChannels();
  }
  async function verifyAdoption(operation) {
    const session = getSession(operation.logicalSessionId), adapter = session?.ptyProcess;
    const current = await sampleProcess(operation.original.pid);
    return { adopted: !!adapter && adapter._adopted === true && session.pid === operation.original.pid && manager.hosts.get(operation.logicalSessionId) === adapter && sameProcess(current, operation.original), pid: adapter?.pid, birth: current.birth, hostId: adapter?._hostId, recipeDigest: recipeDigest(getTasks().find((task) => task.session_id === operation.logicalSessionId)) };
  }
  return { sampleProcess, probeHost, shutdownDuplicate, refreshHost, verifyAdoption, verifyEvidence: (operation) => verifyPreservedEvidence(operation, getTasks()), closeChannels };
}

module.exports = { createRecoveryProductionAdapters };
