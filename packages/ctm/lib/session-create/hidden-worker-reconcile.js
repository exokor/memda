'use strict';
// A hidden worker is never restored. At boot, retire every
// startup_tasks row owned by a hidden worker and drop it from the restore list.

const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-retry');

// Discovery must succeed before filtering: exhausted or hard errors stay errors.
async function loadAndRetireHiddenWorkerTasks({ listTasks, ...options }) {
  const tasks = await retryOnWriteLockBusy(listTasks);
  return retireHiddenWorkerTasks({ ...options, tasks });
}

// Retire every doomed task under ONE shared timeout. `label` words the per-task failure and
// the retired-count log; `timeoutLabel` words the timeout warning (strings are asserted by tests).
async function retireTasksBounded({ doomed, retire, reason, label, timeoutLabel, log, timeoutMs }) {
  let timer = null;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
  const settled = Promise.allSettled(doomed.map(async (t) => {
    try {
      const res = await retire(t.session_id, reason);
      return !!(res && res.retired);
    } catch (err) {
      // HANDLE: a failed retire still excludes the task from this restore; next boot retries.
      console.warn(`[restore] retire ${label} task ${t.session_id} failed:`, err && err.message);
      return false;
    }
  }));
  // One shared bound for ALL retires; on timeout the stragglers are not counted.
  const results = await Promise.race([settled, timeout]);
  if (timer) clearTimeout(timer);
  if (results === 'timeout') console.warn(`[restore] ${timeoutLabel} task retire timed out; next boot retries`);
  const retired = Array.isArray(results) ? results.filter((r) => r.status === 'fulfilled' && r.value).length : 0;
  if (retired > 0) log(`  [restore] retired ${retired} ${label} startup task(s)`);
}

async function retireHiddenWorkerTasks({ tasks, listHiddenIds, retire, log = console.log, timeoutMs = 5000 }) {
  let hidden;
  try {
    hidden = new Set(listHiddenIds());
  } catch (err) {
    // HANDLE: unreadable list -> restore as before; next boot retries.
    console.warn('[restore] hidden-worker task lookup failed:', err && err.message);
    return tasks;
  }
  if (!hidden.size) return tasks;
  const doomed = tasks.filter((t) => hidden.has(t.session_id));
  await retireTasksBounded({ doomed, retire, reason: 'hidden-worker-boot', label: 'hidden worker', timeoutLabel: 'hidden-worker', log, timeoutMs });
  return tasks.filter((t) => !hidden.has(t.session_id));
}

// A worker's startup task is adopt-only. After early adoption, retire
// the startup task of every worker (has a worker_sessions row) whose host was not adopted --
// CTM never relaunches a worker; only the supervisor's continuation can run it again.
// `isLiveHere(id)` (default: nothing) spares a worker THIS process delegated between listen
// and the snapshot -- live, but never a survivor, so its startup task must not be purged.
async function retireUnadoptedWorkerTasks({ tasks, adoptedIds, listWorkerIds, retire, log = console.log, timeoutMs = 5000, isLiveHere = () => false }) {
  let workers;
  try {
    workers = new Set(listWorkerIds());
  } catch (err) {
    // HANDLE: unreadable list -> restore as before; next boot retries.
    console.warn('[restore] worker task lookup failed:', err && err.message);
    return tasks;
  }
  if (!workers.size) return tasks;
  const adopted = adoptedIds || new Set();
  const doomed = tasks.filter((t) => workers.has(t.session_id) && !adopted.has(t.session_id) && !isLiveHere(t.session_id));
  if (!doomed.length) return tasks;
  await retireTasksBounded({ doomed, retire, reason: 'worker-not-relaunched', label: 'unadopted worker', timeoutLabel: 'unadopted worker', log, timeoutMs });
  const gone = new Set(doomed.map((t) => t.session_id));
  return tasks.filter((t) => !gone.has(t.session_id));
}

// A boot re-read keeps only ids already in the pre-re-read list; tasks created after the
// snapshot (live here) never re-enter restore.
function keepKnownStartupTasks(prev, next) { const keep = new Set((prev || []).map((t) => t.session_id)); return (next || []).filter((t) => keep.has(t.session_id)); }

module.exports = { loadAndRetireHiddenWorkerTasks, retireHiddenWorkerTasks, retireUnadoptedWorkerTasks, keepKnownStartupTasks };
