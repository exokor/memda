'use strict';

// The job breaker
// paused this system job on code that could never write (the read-only-write bug) and
// its own self-heal probes then exhausted. This keyed version is the ONE signal that
// hands it back — bumping it is "the code that failed changed" — never a timer, and
// exactly once per bump.
const GWS_JOB_SEED_VERSION_KEY = 'seed:system-gws-workspace:version';
const GWS_JOB_SEED_VERSION = 2;

function handBackGwsJob(d, { jobId, hasTable, hasColumn }) {
  // Hand the breaker-paused system job back ONCE per seed version. Only an
  // auto-disabled row is touched; an owner-disabled row (any other paused_reason /
  // NULL) is left exactly as the owner left it. The version write rides the SAME
  // transaction as the reset, so a crash can neither re-run the hand-back nor skip it.
  if (hasTable(d, 'kv_store') && hasColumn(d, 'jobs', 'paused_reason')) {
    const versionRow = d.prepare('SELECT value FROM kv_store WHERE key = ?').get(GWS_JOB_SEED_VERSION_KEY);
    const seenVersion = Number(versionRow && versionRow.value != null ? versionRow.value : 1);
    if (!(seenVersion >= GWS_JOB_SEED_VERSION)) {
      const reset = d.prepare(`
        UPDATE jobs
           SET enabled = 1, consecutive_failures = 0, probe_attempts = 0,
               paused_reason = NULL, paused_at_ms = NULL
         WHERE id = ? AND enabled = 0 AND paused_reason IN ('auto_disabled', 'auto_disabled_exhausted')
      `);
      const stampVersion = d.prepare(`
        INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      d.transaction(() => {
        reset.run(jobId);
        stampVersion.run(GWS_JOB_SEED_VERSION_KEY, String(GWS_JOB_SEED_VERSION));
      })();
    }
  }
}

module.exports = { handBackGwsJob, GWS_JOB_SEED_VERSION_KEY, GWS_JOB_SEED_VERSION };
