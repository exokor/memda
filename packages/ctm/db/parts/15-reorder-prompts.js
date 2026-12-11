const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const recordSync = require('./14-record-sync');



function reorderPrompts(orderedIds) {
  const primaryStart = syncOutbox._shadowPrimaryStart();
  const d = writeLock.getDomainDb('core');
  const stmt = d.prepare('UPDATE prompts SET sort_order = ? WHERE id = ?');
  const txn = d.transaction(() => {
    for (let i = 0; i < orderedIds.length; i++) {
      stmt.run(i, orderedIds[i]);
    }
    recordSync._maybeEnqueueDomainOutbox(d, 'prompts', {
      entityType: 'prompt_order',
      entityId: 'prompts',
      op: 'reorder',
      payload: { orderedIds: Array.isArray(orderedIds) ? orderedIds.map(String) : [] },
    });
  });
  txn();
  recordSync.flushWal();
  S._settingsShadow.recordWrite('reorderPrompts', [orderedIds], { primaryStart });
}
exports.reorderPrompts = reorderPrompts;
