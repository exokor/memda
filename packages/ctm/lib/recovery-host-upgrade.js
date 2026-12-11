'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { hostRegistryDir, resolveHostSocketPath, writeHostRecord, stampHostRecordOwnership } = require('./host-registry');
const { readRecoveryHostRecords: listHostRecords } = require('./recovery-private-file');
const { openRecoveryHostChannel } = require('./recovery-host-channel');
const { sameProcess, duplicateViewportIsCurrent } = require('./surviving-owner-recovery');
const { waitFor } = require('../../../tools/wait-for');

// This pre-adoption transfer never creates provider processes or publishes
// adapters. A released successor is kept on every failure, never cold-revived.
async function upgradeRecoveryHost({ operation, channel, viewport, dataDir, bootId, sampleProcess, persist, platform = process.platform }) {
  let handoff = operation.handoff;
  if (!handoff) {
    if (!duplicateViewportIsCurrent(viewport)) throw new Error('legacy duplicate conflict is not current');
    const members = [];
    for (const entry of channel.state.sessions.filter((entry) => entry.phase === 'running')) {
      const process = await sampleProcess(entry.pid);
      if (process.state !== 'alive') throw new Error('handoff member incarnation unavailable');
      members.push({ sessionId: entry.sessionId, ...process });
    }
    const id = crypto.randomUUID();
    const oldRecord = (await listHostRecords(dataDir)).find((record) => record.hostId === operation.duplicate.hostId);
    if (!oldRecord) throw new Error('handoff record unavailable');
    // The successor gets a FRESH control endpoint. On 'unix' that is the successor path;
    // on a win32 pipe it is a new name and secret, carried to the successor over IPC (the frame below),
    // never the environment -- see lib/host-handoff.js spawnSuccessorHost.
    const successorSocket = resolveHostSocketPath(dataDir, `recovery-${id}.sock`, { platform });
    handoff = operation.handoff = { id, phase: 'requested', oldTarget: operation.duplicate, oldRecord, members,
      successorSocketPath: successorSocket.path, successorEndpoint: successorSocket.endpoint,
      manifestPath: path.join(hostRegistryDir(dataDir), `recovery-${id}.manifest`) };
    await persist(operation);
    const spawned = await channel.request({ type: 'handoff', handoffId: id, successorSocketPath: handoff.successorSocketPath, successorEndpoint: handoff.successorEndpoint, manifestPath: handoff.manifestPath, deadlineMs: 30_000 }, (frame) => frame.handoffId === id && ['handoff-spawned', 'handoff-aborted'].includes(frame.type), 30_000);
    if (spawned.type !== 'handoff-spawned') throw new Error('legacy handoff refused');
    const successor = await sampleProcess(spawned.successorPid);
    if (successor.state !== 'alive') throw new Error('handoff successor incarnation unavailable');
    handoff.successor = successor;
    // The record is built by spreading the predecessor's, so its `endpoint` MUST be set to the
    // successor's own -- writeHostRecord keeps a pipe endpoint verbatim, and the predecessor's stale
    // pipe name/secret would otherwise persist and send every reader to a host that no longer exists.
    handoff.record = { ...oldRecord, hostId: `pool-${successor.pid}`, pid: successor.pid, socketPath: handoff.successorSocketPath, endpoint: handoff.successorEndpoint, predecessorHostId: oldRecord.hostId };
    handoff.phase = 'prepared'; await persist(operation);
  }
  if (!handoff.successor) throw new Error('handoff outcome unknown; original host retained');
  let successorChannel;
  await waitFor(async () => {
    try { successorChannel = await openRecoveryHostChannel({ dataDir, record: handoff.record, expectedHost: handoff.successor, sampleProcess, bootId }); return true; }
    catch (error) { if ((await sampleProcess(handoff.successor.pid)).state === 'dead') throw error; return false; }
  }, { timeoutMs: 5000, intervalMs: 100, label: 'recovery successor socket' });
  try {
    const live = successorChannel.state.sessions.filter((entry) => entry.phase === 'running');
    if (successorChannel.state.recoveryShutdownVersion !== 1 || live.length !== handoff.members.length) throw new Error(`successor lacks qualified retirement or exact member set (capability=${successorChannel.state.recoveryShutdownVersion}, live=${live.length}, expected=${handoff.members.length})`);
    for (const member of handoff.members) {
      if (!live.some((entry) => entry.sessionId === member.sessionId && entry.pid === member.pid) || !sameProcess(await sampleProcess(member.pid), member)) throw new Error('handoff changed a provider incarnation');
    }
  } finally { successorChannel.close(); }
  // Both durable records exist before release. Their prior serverBootId is
  // intentionally retained so normal adoption cannot skip this survivor.
  // The successor record spreads the predecessor's, so drop its
  // pidStartedAt and stamp the successor pid's own start time -- never the predecessor's.
  await writeHostRecord(dataDir, await stampHostRecordOwnership(dataDir, { ...handoff.record, pidStartedAt: undefined }));
  handoff.phase = 'releasing'; await persist(operation);
  const old = await sampleProcess(handoff.oldTarget.host.pid);
  if (sameProcess(old, handoff.oldTarget.host)) {
    const release = await channel.request({ type: 'handoff-release', handoffId: handoff.id }, (frame) => frame.handoffId === handoff.id && ['handoff-ack', 'handoff-aborted'].includes(frame.type));
    if (release.type !== 'handoff-ack') throw new Error('old host rejected handoff release');
  } else if (old.state !== 'dead') throw new Error('old host release unverified');
  await waitFor(async () => (await sampleProcess(handoff.oldTarget.host.pid)).state === 'dead', { timeoutMs: 5000, intervalMs: 100, label: 'exact old host exit' });
  handoff.phase = 'released';
  operation.duplicate = { ...operation.duplicate, hostId: handoff.record.hostId, host: handoff.successor, socketPath: handoff.record.socketPath, endpoint: handoff.record.endpoint };
  await persist(operation);
  channel?.close();
  return openRecoveryHostChannel({ dataDir, record: handoff.record, expectedHost: handoff.successor, sampleProcess, controller: true, bootId });
}

module.exports = { upgradeRecoveryHost };
