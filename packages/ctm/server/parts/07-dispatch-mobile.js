const S = require('../state');
const apiResume = require('./34-api-resume');
const path = require('path');
const crypto = require('crypto');


function dispatchMobileNotification(promise) {
  Promise.resolve(promise).catch((err) => {
    console.error('[mobile-push] notification dispatch error:', err.message);
  });
}
function _getMemdaTelemetry() {
  if (S._memdaTelemetryModule || S._memdaTelemetryLoadFailed) return S._memdaTelemetryModule;
  try {
    S._memdaTelemetryModule = S.__require(path.join(S.MEMDA_REPO_DIR, 'telemetry'));
  } catch (e) {
    S._memdaTelemetryLoadFailed = true;
    console.error('[memda-repair] telemetry module unavailable:', e.message);
  }
  return S._memdaTelemetryModule;
}
// Spawn a visible CTM coding session in packages/agent/ with the chosen CLI and
// auto-submit the repair prompt via the queue engine once the CLI has booted.
async function spawnMemdaRepairSession({ cmd, args, cwd, label, prompt }) {
  const id = crypto.randomUUID();
  await apiResume.handleCreatePrepared(null, {
    id,
    label: label || 'Memda auto-repair',
    cmd,
    args: Array.isArray(args) ? args : [],
    cwd,
    _skipProjectConfig: true,
  });
  const created = S.sessions.get(id);
  if (!created || !created.ptyProcess) {
    throw new Error('repair session failed to start');
  }
  // Delay enqueue so the coding CLI finishes its TUI boot before the prompt is
  // pasted; auto mode + idle detection covers any remaining timing slack.
  setTimeout(() => {
    try {
      S.queueEngine.createQueue(id, { mode: 'auto', items: [{ text: prompt }], idleTimeoutMs: 15000 });
      S.queueEngine.start(id);
    } catch (e) {
      console.error('[memda-repair] enqueue prompt error:', e.message);
    }
  }, 5000);
  return id;
}
exports.dispatchMobileNotification = dispatchMobileNotification;
exports._getMemdaTelemetry = _getMemdaTelemetry;
exports.spawnMemdaRepairSession = spawnMemdaRepairSession;
