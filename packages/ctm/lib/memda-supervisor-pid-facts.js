'use strict';

// The per-pid
// facts the Memda supervisor would otherwise re-read with `ps` on every status cache miss. A live pid's
// START TIME (`ps -o etime=`) and its OWNERSHIP PROOF (`ps -p <pid>`) never change, so each
// is read ONCE per pid and reused; the entry is dropped the moment `isAlive(pid)` is false (a REUSED pid
// number is proven again), and everything is cleared with the status snapshot, so a kill/stop/restart
// re-proves. Extracted from lib/memda-supervisor.js (frozen at its line ceiling) rather than compacted.
//
//   get(pid)              -> { ownedRow, startedAtMs } | undefined   (undefined = never read)
//   setOwned(pid, row)    -> record the ownership proof. `row === undefined` means the probe RAN and the
//                            pid has no row: a real "not ours", remembered so it is not probed again.
//   setStartedAt(pid, ms) -> record the process start instant (ms since epoch).
//   sweep(isAlive)        -> drop every entry whose pid is no longer alive.
//   clear()               -> empty the store (status-snapshot invalidation).
//
// `ownershipRow`/`resolveTiming` keep the memo POLICY here rather than at the call sites: their
// `probe()` runs only on a cache miss, and a probe that FAILED -- throws, or answers with a non-array --
// is NEVER recorded, so one flaky `ps` cannot poison a pid into permanent non-adoption.
const { indexRowsByPid } = require('./memda-kill-authority');

function createPidFacts() {
  const facts = new Map();

  const get = (pid) => facts.get(pid);
  const setOwned = (pid, ownedRow) => { facts.set(pid, { ...facts.get(pid), ownedRow }); };
  const setStartedAt = (pid, startedAtMs) => { facts.set(pid, { ...facts.get(pid), startedAtMs }); };
  const sweep = (isAlive) => {
    for (const pid of facts.keys()) if (!isAlive(pid)) facts.delete(pid);
  };
  const clear = () => facts.clear();

  /** The memoized ownership proof: the `pid` row of `await probe()`, read once per live pid. */
  async function ownershipRow(pid, probe) {
    const fact = facts.get(pid);
    if (fact) return fact.ownedRow;
    const rows = await probe();
    if (!Array.isArray(rows)) return undefined; // a FAILED probe proves nothing and is not recorded
    const row = indexRowsByPid(rows).get(pid);
    setOwned(pid, row);
    return row;
  }

  /** The memoized timing: `{ uptime, startedAt }` from the ps elapsed seconds, or `{}` when unreadable. */
  async function resolveTiming(pid, now, probe) {
    const fact = facts.get(pid);
    if (fact && fact.startedAtMs != null) {
      return { uptime: Math.max(0, Math.floor((now - fact.startedAtMs) / 1000)), startedAt: new Date(fact.startedAtMs).toISOString() };
    }
    const raw = await probe();
    // A null/empty answer is a failed read, not "started now" (`Number(null) === 0`): recording it would
    // pin a wrong start instant for the pid's whole life, so it yields {} and records nothing.
    if (raw == null || raw === '') return {};
    const uptime = Number(raw);
    if (!Number.isFinite(uptime) || uptime < 0) return {};
    const seconds = Math.floor(uptime);
    setStartedAt(pid, now - seconds * 1000);
    return { uptime: seconds, startedAt: new Date(now - seconds * 1000).toISOString() };
  }

  return { get, setOwned, setStartedAt, sweep, clear, ownershipRow, resolveTiming };
}

module.exports = { createPidFacts };
