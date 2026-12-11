'use strict';

// Scheduled coding-agent version check and opt-in automatic upgrade.
// Deferrals are durable and visible:
// a tick that yields `deferred_live_sessions` leaves `deferrals[agent]` in the state file so the
// AI Providers card can show that an update is waiting, and why.
// Pure: every effect (status read, job start, settings, timers, deferral write) is injected by server.js.
// One automatic attempt per latest version; a newer latest version or a user click is the only retry.

const fs = require('fs');
const path = require('path');
const { definitionForCli } = require('./agent-definitions');
const { commandStem } = require('./sanitize-openai-auth');

const TICK_MS = 6 * 60 * 60 * 1000;
const FIRST_TICK_MS = 10 * 60 * 1000;
// Installs whose upgrade replaces files a running session executes from.
const LIVE_SENSITIVE_MODES = new Set(['npm-global', 'homebrew', 'homebrew-cask']);
// The actions that prove nothing is waiting any more, so a prior deferral is cleared.
const CLEARS_DEFERRAL = new Set(['started', 'no_update', 'already_attempted']);

function createAutoUpdater({
  getStatus, startJob, hasRunningJob, liveSessionAgents, isEnabled,
  readAttempts, writeAttempts, report, log,
  // Durable deferral. Both default to a no-op / zero so existing callers are unchanged.
  writeDeferral = async () => {},
  liveSessionCount = () => 0,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
  now = Date.now,
  // The 6-hour version tick also carries the Claude launch canary re-check. It is
  // awaited INSIDE the tick (so `inFlight` covers it and two ticks can never overlap), and guarded
  // so a canary that throws can never fail the upgrade tick. Null = no canary on this instance.
  onTick = null,
}) {
  let inFlight = false;
  let timer = null;
  let stopped = true;
  const say = (line) => { try { if (log) log(line); } catch (e) { /* expected: a broken log sink must not fail the tick */ } };

  async function tick() {
    if (inFlight) return [];
    inFlight = true;
    const results = [];
    try {
      const status = await getStatus();
      const rows = (status && status.agents) || {};
      const enabled = !!(await isEnabled());
      for (const agent of Object.keys(rows)) {
        const row = rows[agent] || {};
        let action;
        if (!row.hasUpdate) action = 'no_update';
        else if (!row.canUpgrade) action = 'manual_only';
        else if (!enabled) action = 'disabled';
        else {
          const attempts = (await readAttempts()) || {};
          const prior = attempts[agent];
          if (prior && prior.version === row.latestVersion) action = 'already_attempted';
          else if (LIVE_SENSITIVE_MODES.has(row.upgradeMode) && liveSessionAgents().has(agent)) action = 'deferred_live_sessions';
          else if (hasRunningJob(agent)) action = 'job_running';
          else {
            await writeAttempts({ ...attempts, [agent]: { version: row.latestVersion, at: now(), outcome: 'started' } });
            await startJob(agent);
            action = 'started';
          }
        }
        // Record the deferral, or clear it for the outcomes that prove nothing is waiting.
        // Every other action (manual_only, disabled, job_running) leaves a prior entry untouched.
        if (action === 'deferred_live_sessions') await writeDeferral(agent, { version: row.latestVersion, liveCount: liveSessionCount(agent) });
        else if (CLEARS_DEFERRAL.has(action)) await writeDeferral(agent, null);
        results.push({ agent, action });
        say(`[agent-auto-update] agent=${agent} action=${action} installed=${row.installedVersion || '?'} latest=${row.latestVersion || '?'}`);
      }
      // The same 6-hour tick carries the Claude launch canary re-check. Guarded with
      // its OWN sink so a canary failure can never read as an upgrade-tick failure.
      if (typeof onTick === 'function') {
        try { await onTick(results); }
        catch (e) { try { if (report) report('agent-auto-update:on-tick', e); } catch (e2) { /* expected: the error sink itself failed */ } }
      }
    } catch (e) {
      // REPORT: a failed tick must never escape into the timer chain.
      try { if (report) report('agent-auto-update:tick', e); } catch (e2) { /* expected: the error sink itself failed */ }
    } finally {
      inFlight = false;
    }
    return results;
  }

  function arm(ms) {
    if (stopped) return;
    /* deadline-exempt: a chained unref'd 6-hour schedule, cleared by stop(); the tick itself never throws */
    timer = setTimeoutImpl(async () => {
      timer = null;
      await tick();
      arm(TICK_MS);
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    arm(FIRST_TICK_MS);
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeoutImpl(timer);
    timer = null;
  }

  return { tick, start, stop };
}

/**
 * State file { enabled, attempts: { [agentId]: { version, at, outcome } },
 *               deferrals: { [agentId]: { version, since, liveCount } } }, 0600, async only.
 * `deferrals` is the durable record of an automatic upgrade the live-session rule is holding
 * back: `since` is kept while `version` is unchanged, and any other outcome clears the entry.
 * Machine-local on purpose (it is about CLIs installed here) and off the main DB, which request handlers may not read.
 * update(fn) is a read-modify-write serialised through one promise chain so concurrent writers never lose an update;
 * read() normalises the state to exactly the three known keys, so every writer that spreads the state it
 * was handed keeps `enabled`, `attempts` and `deferrals` intact.
 */
function createStateFile(filePath, { now = Date.now } = {}) {
  let chain = Promise.resolve();
  async function read() {
    try {
      const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf8')) || {};
      const attempts = raw.attempts && typeof raw.attempts === 'object' && !Array.isArray(raw.attempts) ? raw.attempts : {};
      const deferrals = raw.deferrals && typeof raw.deferrals === 'object' && !Array.isArray(raw.deferrals) ? raw.deferrals : {};
      return { enabled: raw.enabled === true, attempts, deferrals };
    } catch (e) { /* expected: no file yet, or unreadable/legacy, means off with no attempts and no deferrals */ return { enabled: false, attempts: {}, deferrals: {} }; }
  }
  async function write(state) {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    try { await fs.promises.chmod(filePath, 0o600); } catch (e) { /* expected: best-effort permission tightening */ }
  }
  function update(fn) {
    const run = chain.then(async () => {
      const next = await fn(await read());
      await write(next);
      return next;
    });
    chain = run.catch(() => { /* expected: the caller of update() sees the rejection; the chain must keep going */ });
    return run;
  }
  /**
   * Upsert (or, with `d` null, delete) one agent's deferral. The `since` stamp survives while the
   * version is unchanged, so a box that defers every tick reports when the wait started, not the last tick.
   */
  function writeDeferral(agent, d) {
    return update((state) => {
      const deferrals = { ...state.deferrals };
      if (!d) delete deferrals[agent];
      else {
        const prior = deferrals[agent];
        const since = prior && prior.version === d.version ? prior.since : now();
        deferrals[agent] = { version: d.version, since, liveCount: d.liveCount };
      }
      return { ...state, deferrals };
    });
  }
  return { read, write, update, writeDeferral };
}

/** The agent definition a session record belongs to, or null. Shared by liveAgentIds/liveSessionsFor. */
function _sessionAgentDefinition(session) {
  // The executable stem, so a win32 `…\claude.exe` session still maps to the claude definition.
  const bin = commandStem(String(session.cmd || '').trim().split(/\s+/)[0] || '');
  return definitionForCli(bin) || definitionForCli(session.type) || null;
}

/** Agent ids (keys of AGENT_DEFINITIONS) that have a live session, from an iterable of session records. */
function liveAgentIds(sessionMap, isLive) {
  const out = new Set();
  for (const session of sessionMap.values()) {
    if (!session || !isLive(session)) continue;
    const def = _sessionAgentDefinition(session);
    if (def) out.add(def.id);
  }
  return out;
}

/**
 * The live sessions of ONE agent, as `[{ id, title, agent }]`, derived exactly like
 * liveAgentIds above. The user-click upgrade path names them before it replaces a running install.
 */
function liveSessionsFor(sessionMap, isLive, agentId) {
  const out = [];
  for (const [id, session] of sessionMap.entries()) {
    if (!session || !isLive(session)) continue;
    const def = _sessionAgentDefinition(session);
    if (!def || def.id !== agentId) continue;
    out.push({ id: String(session.id || id), title: session.title || session.label || '', agent: def.id });
  }
  return out;
}

/** Record how an automatic job ended in the attempts file (no-op when no attempt matches). */
async function recordJobOutcome(file, job) {
  if (!job || job.trigger !== 'auto') return;
  await file.update((state) => {
    const prior = state.attempts[job.agent];
    if (!prior) return state;
    return { ...state, attempts: { ...state.attempts, [job.agent]: { ...prior, outcome: job.outcome || job.status || 'unknown' } } };
  });
}

module.exports = {
  TICK_MS, FIRST_TICK_MS,
  // Exported so the user-click upgrade path (lib/agent-version-service.js) shares the
  // tick's predicate instead of re-deriving it. Behaviour is unchanged; createAutoUpdater reads it.
  LIVE_SENSITIVE_MODES,
  createAutoUpdater, createStateFile, liveAgentIds, liveSessionsFor, recordJobOutcome,
};
