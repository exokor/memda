'use strict';

function createApprovalWriteExecutor({ consumeLease, withWriteMutex, mutexTokenMatches }) {
  return async function executeApprovalWrite(args = {}) {
    const execute = async () => {
      if (typeof args.write !== 'function') {
        return { status: 'rejected', valid: false, reasonCode: 'writer_unavailable' };
      }
      if (typeof args.preWriteValidate === 'function') {
        let guard;
        try { guard = args.preWriteValidate(); }
        catch { guard = { valid: false, reasonCode: 'revalidation_mismatch' }; }
        if (!guard || guard.valid !== true) {
          return { status: 'rejected', valid: false, reasonCode: guard?.reasonCode || 'revalidation_mismatch' };
        }
      }
      const result = consumeLease(args);
      if (!result.valid) return { status: 'rejected', ...result };
      const data = Buffer.from(result.option.input.bytes).toString('utf8');
      try {
        // Consume before the first PTY write. If the writer throws, terminal
        // state is unknowable and this lease must never be retried.
        await Promise.resolve(args.write(data));
      } catch {
        return { status: 'rejected', valid: false, reasonCode: 'writer_failed' };
      }
      return { status: 'executed', valid: true, bytesWritten: result.option.input.bytes.length };
    };
    const key = String(args.sessionId || '');
    if (mutexTokenMatches(args.approvalWriteMutexToken, key)) return execute();
    return withWriteMutex(key, execute);
  };
}

module.exports = { createApprovalWriteExecutor };
