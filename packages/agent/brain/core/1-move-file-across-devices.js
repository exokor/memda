// @a4-section brain/core/1-move-file-across-devices -- moved verbatim from ../../brain.js (V lines 517-685) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let BACKUP_DIR, BACKUP_DIR_SOURCE, DEFAULT_BACKUP_DIR, _backupDirForCurrentDb, _ensureBackupDir, _jsonString,
  _jsonValue, backupRetention, db, fs, getDb, getKv, listBackups, path, runImmediateTransaction, setKv;
srv.$mirrors({
  BACKUP_DIR: (v) => { BACKUP_DIR = v; }, BACKUP_DIR_SOURCE: (v) => { BACKUP_DIR_SOURCE = v; },
  DEFAULT_BACKUP_DIR: (v) => { DEFAULT_BACKUP_DIR = v; },
  _backupDirForCurrentDb: (v) => { _backupDirForCurrentDb = v; },
  _ensureBackupDir: (v) => { _ensureBackupDir = v; }, _jsonString: (v) => { _jsonString = v; },
  _jsonValue: (v) => { _jsonValue = v; }, backupRetention: (v) => { backupRetention = v; },
  db: (v) => { db = v; }, fs: (v) => { fs = v; }, getDb: (v) => { getDb = v; }, getKv: (v) => { getKv = v; },
  listBackups: (v) => { listBackups = v; }, path: (v) => { path = v; },
  runImmediateTransaction: (v) => { runImmediateTransaction = v; }, setKv: (v) => { setKv = v; },
});
// @a4-prelude-end

function _moveFileAcrossDevices(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (err) {
    if (err && err.code !== 'EXDEV') throw err;
  }
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  fs.unlinkSync(src);
}

function _memdaBackupFile(name) {
  return /^memda-brain-.+\.db$/i.test(String(name || ''));
}

function moveBackupsToDir(targetDir, opts = {}) {
  const previous = _backupDirForCurrentDb();
  const target = _ensureBackupDir(targetDir || DEFAULT_BACKUP_DIR);
  const moved = [];
  const skipped = [];
  if (path.resolve(previous) !== path.resolve(target) && fs.existsSync(previous)) {
    for (const name of fs.readdirSync(previous)) {
      if (!_memdaBackupFile(name)) continue;
      const src = path.join(previous, name);
      const dst = path.join(target, name);
      try {
        if (fs.existsSync(dst)) {
          skipped.push({ name, reason: 'exists' });
          continue;
        }
        _moveFileAcrossDevices(src, dst);
        moved.push(name);
      } catch (e) {
        skipped.push({ name, reason: e.message });
        if (opts.failFast !== false) throw e;
      }
    }
  }
  return { ok: true, previous_backup_dir: previous, backup_dir: target, moved, skipped };
}

function setBackupDir(dir, opts = {}) {
  const requested = String(dir || '').trim();
  const target = _ensureBackupDir(requested || DEFAULT_BACKUP_DIR);
  const previous = BACKUP_DIR;
  if (opts.moveExisting) moveBackupsToDir(target, { failFast: true });
  srv.$set('BACKUP_DIR', target);
  srv.$set('BACKUP_DIR_SOURCE', requested ? 'settings' : (process.env.MEMDA_BACKUP_DIR ? 'env' : 'default'));
  if (opts.persist && db) {
    setKv('backup_dir', requested ? target : '');
  }
  return {
    ok: true,
    backup_dir: BACKUP_DIR,
    previous_backup_dir: previous,
    default_backup_dir: DEFAULT_BACKUP_DIR,
    source: BACKUP_DIR_SOURCE,
  };
}

function getBackupDirInfo() {
  let configured = '';
  try { if (db) configured = getKv('backup_dir') || ''; } catch { /* expected: kv_store not yet migrated on a fresh/old brain — the default backup dir applies */ }
  return {
    backup_dir: _backupDirForCurrentDb(),
    default_backup_dir: DEFAULT_BACKUP_DIR,
    configured_backup_dir: configured,
    source: configured ? 'settings' : BACKUP_DIR_SOURCE,
  };
}

function getBackupRetentionInfo() {
  let stored = null;
  try { if (db) stored = getKv(backupRetention.BACKUP_RETENTION_SETTING_KEY); } catch { /* expected: kv_store not yet migrated on a fresh/old brain — the default retention applies */ }
  return {
    retention_days: backupRetention.normalizeRetentionDays(stored),
    default_retention_days: backupRetention.DEFAULT_BACKUP_RETENTION_DAYS,
    min: backupRetention.MIN_BACKUP_RETENTION_DAYS,
    max: backupRetention.MAX_BACKUP_RETENTION_DAYS,
    source: (stored !== null && stored !== undefined && stored !== '') ? 'settings' : 'default',
  };
}

function setBackupRetentionDays(days) {
  setKv(backupRetention.BACKUP_RETENTION_SETTING_KEY, String(backupRetention.normalizeRetentionDays(days)));
  return getBackupRetentionInfo();
}

function _applyPersistedBackupDirSetting() {
  try {
    if (!db) return;
    const configured = getKv('backup_dir') || '';
    setBackupDir(configured, { persist: false });
  } catch (e) {
    console.error('[brain] Backup directory setting ignored:', e.message);
    _ensureBackupDir(DEFAULT_BACKUP_DIR);
    srv.$set('BACKUP_DIR', DEFAULT_BACKUP_DIR);
    srv.$set('BACKUP_DIR_SOURCE', process.env.MEMDA_BACKUP_DIR ? 'env' : 'default');
  }
}

let createConversationModule; srv.$step(() => { (createConversationModule = require('./brain/conversation')); }, 'const');
let CONVERSATION_EVENT_CONTROL_KEYS, CONVERSATION_EVENT_INTEGER_COLUMNS, CONVERSATION_EVENT_STORAGE_COLUMNS, CONVERSATION_EVENT_TEXT_COLUMNS, _appendConversationEvent, _appendConversationTurn, _appendRunAttempt, _attachConversationVersionGroups, _conversationArtifactProvenance, _conversationEventControlColumns, _conversationEventControlPayload, _conversationEventIdArray, _conversationEventPayloadFromRow, _conversationEventReplicas, _conversationItemAliases, _conversationMaterializationError, _conversationSourcePayloadHash, _createConversationSession, _hydrateConversationEvent, _insertCanonicalSourceAlias, _setConversationDeletion, _validatedConversationMaterialization, appendConversationContextGeneration, appendConversationTurn, appendRunAttempt, createConversationSession, deleteConversationItem, discardConversationSession, eraseConversationItem, fencePromptFamily, forkConversationSession, getContextSnapshot, getConversationIntegrity, getConversationLineage, getConversationMaterialization, getConversationProjection, getLegacyPromptPurgeInventory, getPromptMediaReadiness, getPromptPurgeReadiness, listConversationActivity, listConversationContext, listConversationContextGenerations, listConversationTombstonedSourceMessageIds, listOrphanConversationSessions, materializeConversationTranscript, purgePromptFamily, purgePromptMedia, registerPromptArtifactProvenance, releasePromptFamilyFence, resolveConversationItemBySourceMessage, resolveConversationTurnBySourceMessage, resolvePromptFamilyClosure, restoreConversationItem, restoreConversationSession, revertConversationSession, sanitizePromptPurgeStorage, verifyPromptFamilyAbsent, verifyPromptMediaAbsent; srv.$step(() => { ({
  CONVERSATION_EVENT_CONTROL_KEYS,
  CONVERSATION_EVENT_INTEGER_COLUMNS,
  CONVERSATION_EVENT_STORAGE_COLUMNS,
  CONVERSATION_EVENT_TEXT_COLUMNS,
  _appendConversationEvent,
  _appendConversationTurn,
  _appendRunAttempt,
  _attachConversationVersionGroups,
  _conversationArtifactProvenance,
  _conversationEventControlColumns,
  _conversationEventControlPayload,
  _conversationEventIdArray,
  _conversationEventPayloadFromRow,
  _conversationEventReplicas,
  _conversationItemAliases,
  _conversationMaterializationError,
  _conversationSourcePayloadHash,
  _createConversationSession,
  _hydrateConversationEvent,
  _insertCanonicalSourceAlias,
  _setConversationDeletion,
  _validatedConversationMaterialization,
  appendConversationContextGeneration,
  appendConversationTurn,
  appendRunAttempt,
  createConversationSession,
  deleteConversationItem,
  discardConversationSession,
  eraseConversationItem,
  fencePromptFamily,
  forkConversationSession,
  getContextSnapshot,
  getConversationIntegrity,
  getConversationLineage,
  getConversationMaterialization,
  getConversationProjection,
  getLegacyPromptPurgeInventory,
  getPromptMediaReadiness,
  getPromptPurgeReadiness,
  listConversationActivity,
  listConversationContext,
  listConversationContextGenerations,
  listConversationTombstonedSourceMessageIds,
  listOrphanConversationSessions,
  materializeConversationTranscript,
  purgePromptFamily,
  purgePromptMedia,
  registerPromptArtifactProvenance,
  releasePromptFamilyFence,
  resolveConversationItemBySourceMessage,
  resolveConversationTurnBySourceMessage,
  resolvePromptFamilyClosure,
  restoreConversationItem,
  restoreConversationSession,
  revertConversationSession,
  sanitizePromptPurgeStorage,
  verifyPromptFamilyAbsent,
  verifyPromptMediaAbsent,
} = createConversationModule({
  getDb,
  _jsonString,
  _jsonValue,
  listBackups,
  runImmediateTransaction,
})); }, 'const');
// @a4-epilogue-begin
srv.$provide({
  get setBackupDir() { return setBackupDir; }, get getBackupDirInfo() { return getBackupDirInfo; },
  get getBackupRetentionInfo() { return getBackupRetentionInfo; },
  get setBackupRetentionDays() { return setBackupRetentionDays; },
  get _applyPersistedBackupDirSetting() { return _applyPersistedBackupDirSetting; },
  get _conversationArtifactProvenance() { return _conversationArtifactProvenance; },
  get _conversationSourcePayloadHash() { return _conversationSourcePayloadHash; },
  get appendConversationContextGeneration() { return appendConversationContextGeneration; },
  get appendConversationTurn() { return appendConversationTurn; },
  get appendRunAttempt() { return appendRunAttempt; },
  get createConversationSession() { return createConversationSession; },
  get deleteConversationItem() { return deleteConversationItem; },
  get discardConversationSession() { return discardConversationSession; },
  get eraseConversationItem() { return eraseConversationItem; },
  get fencePromptFamily() { return fencePromptFamily; },
  get forkConversationSession() { return forkConversationSession; },
  get getContextSnapshot() { return getContextSnapshot; },
  get getConversationIntegrity() { return getConversationIntegrity; },
  get getConversationLineage() { return getConversationLineage; },
  get getConversationMaterialization() { return getConversationMaterialization; },
  get getConversationProjection() { return getConversationProjection; },
  get getLegacyPromptPurgeInventory() { return getLegacyPromptPurgeInventory; },
  get getPromptMediaReadiness() { return getPromptMediaReadiness; },
  get getPromptPurgeReadiness() { return getPromptPurgeReadiness; },
  get listConversationActivity() { return listConversationActivity; },
  get listConversationContext() { return listConversationContext; },
  get listConversationContextGenerations() { return listConversationContextGenerations; },
  get listConversationTombstonedSourceMessageIds() { return listConversationTombstonedSourceMessageIds; },
  get listOrphanConversationSessions() { return listOrphanConversationSessions; },
  get materializeConversationTranscript() { return materializeConversationTranscript; },
  get purgePromptFamily() { return purgePromptFamily; }, get purgePromptMedia() { return purgePromptMedia; },
  get registerPromptArtifactProvenance() { return registerPromptArtifactProvenance; },
  get releasePromptFamilyFence() { return releasePromptFamilyFence; },
  get resolveConversationItemBySourceMessage() { return resolveConversationItemBySourceMessage; },
  get resolveConversationTurnBySourceMessage() { return resolveConversationTurnBySourceMessage; },
  get resolvePromptFamilyClosure() { return resolvePromptFamilyClosure; },
  get restoreConversationItem() { return restoreConversationItem; },
  get restoreConversationSession() { return restoreConversationSession; },
  get revertConversationSession() { return revertConversationSession; },
  get sanitizePromptPurgeStorage() { return sanitizePromptPurgeStorage; },
  get verifyPromptFamilyAbsent() { return verifyPromptFamilyAbsent; },
  get verifyPromptMediaAbsent() { return verifyPromptMediaAbsent; },
}, 'fffffcccccccccccccccccccccccccccccccccccccc');
}; // @a4-epilogue-end
