'use strict';

// The daemon used to log one
// '[sqlite-write-lock] busy fail-fast ...' line per rejected acquire attempt —
// under sustained contention (a foreign process holding the lock for tens of
// seconds) that's hundreds of near-identical lines. This groups consecutive
// fail-fasts against the SAME holder into one episode: one 'start' line the
// first time a new holder is observed, one 'end' line (with the accumulated
// wait total and fail-fast count) when the holder changes or we finally
// acquire — never a line per fail-fast.

function _holderKey(lockInfo) {
  if (!lockInfo) return 'unknown';
  return `${lockInfo.pid}:${lockInfo.role || 'unknown'}:${lockInfo.argv0 || ''}:${lockInfo.purpose || lockInfo.label || ''}`;
}

function _holderLabel(lockInfo) {
  if (!lockInfo) return 'pid=? role=? argv0=? purpose=?';
  return `pid=${lockInfo.pid} role=${lockInfo.role || 'unknown'} argv0=${lockInfo.argv0 || ''} purpose=${lockInfo.purpose || lockInfo.label || ''}`;
}

// `logger` is injectable (test seam); production callers pass nothing and get console.
function createWriteLockEpisodeTracker(logger = console) {
  let episode = null;

  function _end() {
    if (!episode) return;
    logger.warn?.(
      `[sqlite-write-lock] episode holder={${episode.holderLabel}} end `
      + `waitedTotalMs=${episode.waitedTotalMs} failFasts=${episode.failFasts}`,
    );
    episode = null;
  }

  return {
    recordFailFast(lockInfo, waitedMs) {
      const key = _holderKey(lockInfo);
      if (!episode || episode.key !== key) {
        _end();
        episode = { key, holderLabel: _holderLabel(lockInfo), waitedTotalMs: 0, failFasts: 0 };
        logger.warn?.(`[sqlite-write-lock] episode holder={${episode.holderLabel}} start`);
      }
      episode.waitedTotalMs += Math.max(0, Number(waitedMs) || 0);
      episode.failFasts += 1;
    },
    recordAcquired() {
      _end();
    },
    _activeEpisodeForTests: () => (episode ? { ...episode } : null),
  };
}

module.exports = { createWriteLockEpisodeTracker };
