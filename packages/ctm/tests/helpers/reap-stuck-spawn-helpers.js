'use strict';
// WP-9aw (report-only repair): DISCOVER node-pty spawn-helper CANDIDATES by observed `ps`
// facts — comm basename `spawn-helper`, PPID 1, current UID, elapsed age. Those facts do not
// prove attempt ownership, the helper's original birth, a native wait state, or master
// descriptor absence, so this module is deliberately report-only — it never signals — and its
// legacy name is kept only for caller compatibility. Physical recovery is a separate
// follow-up concern, not this module's job.
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function parseEtimeSeconds(text) {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(String(text).trim());
  if (!m) return NaN;
  const [, d, h, mm, ss] = m;
  return (Number(d || 0) * 24 + Number(h || 0)) * 3600 + Number(mm) * 60 + Number(ss);
}

function selectStuckSpawnHelpers(psText, { nowUid = null, minAgeSec = 30 } = {}) {
  const rows = [];
  for (const line of String(psText || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const uid = Number(m[3]);
    const ageSec = parseEtimeSeconds(m[4]);
    const comm = m[5];
    if (path.basename(comm) !== 'spawn-helper') continue;
    if (ppid !== 1) continue;
    if (nowUid !== null && uid !== nowUid) continue;
    if (!(ageSec >= minAgeSec)) continue;
    if (pid === process.pid) continue;
    rows.push({ pid, ppid, uid, ageSec, comm });
  }
  return rows;
}

function reapStuckSpawnHelpers({ processTable = null, minAgeSec = 30, log = console.log } = {}) {
  try {
    let table = processTable;
    if (table === null) {
      table = execFileSync('ps', ['-axo', 'pid=,ppid=,uid=,etime=,comm='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    }
    if (typeof table !== 'string') return [];
    const nowUid = typeof process.getuid === 'function' ? process.getuid() : null;
    const rows = selectStuckSpawnHelpers(table, { nowUid, minAgeSec });
    if (rows.length) {
      const candidates = rows.map((row) => `${row.pid} (age ${row.ageSec}s)`).join(', ');
      // Candidate rows only: report each pid + age and nothing else — no raw comm path, no
      // argv, no wait-state claim. A legacy `kill` option is ignored by destructuring above.
      const summary = `[reap] report-only: ${rows.length} node-pty spawn-helper candidate(s) (classified by comm basename spawn-helper, ppid 1, uid ${nowUid === null ? 'any' : nowUid}, age >= ${minAgeSec}s) — ownership unverified, no signal sent: ${candidates}`;
      try {
        log(summary);
      } catch {
        /* REPORT: a throwing logger is a reporting failure only; discovery already succeeded, so return the rows */
      }
    }
    return rows;
  } catch (err) {
    /* REPORT: never throw from a cleanup sweep */
    try { log(`[reap] spawn-helper candidate scan failed: ${err && err.message}`); } catch { /* expected: logger failure */ }
    return [];
  }
}

module.exports = { parseEtimeSeconds, selectStuckSpawnHelpers, reapStuckSpawnHelpers };
