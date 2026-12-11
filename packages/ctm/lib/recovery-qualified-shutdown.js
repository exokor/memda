'use strict';

const { sampleProcessBirth } = require('./process-birth');
const { duplicateViewportIsCurrent } = require('./surviving-owner-recovery');

// Additive capability: old workers do not advertise it and may never receive
// this mutation. Keep the exact PTY object across the asynchronous kernel read.
async function qualifiedRecoveryShutdown(message, { getState, shutdown, reply, readViewport, sampleProcess = sampleProcessBirth, isCurrentController = () => false }) {
  const reject = (reason) => reply({ type: 'recovery-shutdown-rejected', requestId: message.requestId, reason });
  if (!isCurrentController()) return reject('controller-required');
  const state = getState(message.sessionId), expected = message.expectedProcess;
  const pty = state?.ptyProcess;
  if (!pty || state.ptyClosed || pty.pid !== expected?.pid || !expected.birth || !message.nativeThreadId) return reject('session-incarnation-mismatch');
  if (!duplicateViewportIsCurrent(await readViewport(message.sessionId))) return reject('native-conflict-changed');
  const observed = await sampleProcess(pty.pid);
  if (getState(message.sessionId) !== state || state.ptyProcess !== pty || state.ptyClosed || observed.state !== 'alive' || observed.pid !== expected.pid || observed.birth !== expected.birth || observed.uid !== expected.uid || observed.executable !== expected.executable || observed.nativeThreadId !== message.nativeThreadId) return reject('kernel-incarnation-mismatch');
  if (!isCurrentController()) return reject('controller-changed');
  // No asynchronous boundary between this state comparison and shutdown's
  // synchronous PTY kill. The ack remains advisory: caller proves actual death.
  await shutdown(message.sessionId);
  reply({ type: 'recovery-shutdown-ack', requestId: message.requestId });
}

module.exports = { qualifiedRecoveryShutdown };
