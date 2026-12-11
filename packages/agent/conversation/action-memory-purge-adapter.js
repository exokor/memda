'use strict';

const { getSharedActionMemoryWriterClient } = require('../lib/action-memory-writer-client');

function unavailable() {
  return { ready: false, reason: 'action_memory_owner_unavailable', unqualified: 0 };
}

function createActionMemoryPurgeAdapter({ getClient = getSharedActionMemoryWriterClient } = {}) {
  const client = () => getClient?.() || null;
  const requireClient = () => {
    const owner = client();
    if (!owner) {
      throw Object.assign(new Error('Action-memory owner is unavailable'), {
        code: 'action_memory_owner_unavailable',
      });
    }
    return owner;
  };
  return {
    async readiness(closure) {
      const owner = client();
      return owner ? owner.promptPurgeReadiness(closure) : unavailable();
    },
    async purge(closure) {
      return requireClient().purgePromptFamily(closure);
    },
    async verify(closure) {
      return requireClient().verifyPromptFamilyAbsent(closure);
    },
    async sanitize() {
      return requireClient().sanitizePromptPurgeStorage();
    },
  };
}

module.exports = { createActionMemoryPurgeAdapter };
