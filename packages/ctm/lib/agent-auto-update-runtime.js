'use strict';

// server.js wiring for lib/agent-auto-update.js: settings, attempts file, job-end handling, hook refresh and
// the /api/models/agent-versions/auto-update route. Primary instance only: a dev instance has another port
// and must never rewrite the user's hook files or upgrade CLIs.

const path = require('path');
const fsPromises = require('fs').promises;
const autoUpdate = require('./agent-auto-update');
const { DEFAULT_AGENT_IDS } = require('./agent-definitions');
const { refreshOutdatedHooks } = require('./agent-hooks-boot-prune');
const hooksInstaller = require('./agent-hooks-installer');

// The Claude
// launch canary record, `<dataDir>/agent-canary.json`, is `{version, verdict, at, screen, reason}`.
// It is the LAST MEASURED VERDICT per installed Claude version, so the 6-hour tick and the boot check
// share one trigger: a version that already has a record is never probed again (condition-
// triggered re-check, never a blind periodic retry).
const CLAUDE_CANARY_FILE = 'agent-canary.json';
const CLAUDE_AGENT_ID = 'claude';

function createAgentAutoUpdateRuntime({
  configDir, port, isPrimary, agentVersionService, versionOptions,
  broadcastDataChanged, sessions, isLive, report, log = console.log, refreshImpl = refreshOutdatedHooks,
  // Injection seams. `runClaudeCanary` null = the canary is off (a non-primary instance, or a caller that
  // did not wire it); `canaryAlert` is the owner alert, which CTM's auto-update path does NOT have
  // today (see the report), so it is an injected callback with a no-op default rather than a new
  // channel; `clearNonDeterministicResumeBlocks` is the clear-on-pass.
  runClaudeCanary = null, canaryAlert = null, clearNonDeterministicResumeBlocks = null,
  canaryDeadlineMs = 20000, canaryNow = Date.now,
  canaryFile = path.join(configDir, CLAUDE_CANARY_FILE),
}) {
  const stateFile = autoUpdate.createStateFile(path.join(configDir, 'agent-auto-update.json'));
  let updater = null;
  let canaryInFlight = false;
  const isEnabled = async () => (await stateFile.read()).enabled;
  function refreshHooks(agents) {
    return refreshImpl({
      agents: agents || DEFAULT_AGENT_IDS, port, isPrimary: isPrimary(),
      hookStatus: hooksInstaller.hookStatus, install: hooksInstaller.install, report, log,
    });
  }

  // The last measured verdict for the installed Claude version, or null. Never throws: an unreadable
  // record is "no record", which just means this version gets probed.
  async function readCanaryRecord() {
    try {
      const raw = JSON.parse(await fsPromises.readFile(canaryFile, 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      // HANDLE: no file yet, or unreadable/legacy -- no record, so the version is probed.
      return null;
    }
  }

  // The installed Claude version ('' when unknown). Read WITHOUT force so this stays on the same 6 h
  // cache the tick's own status read populates.
  async function installedClaudeVersion() {
    try {
      const status = await agentVersionService.getAgentVersionStatus({ ...versionOptions() });
      const row = status && status.agents ? status.agents[CLAUDE_AGENT_ID] : null;
      return { version: String((row && row.installedVersion) || ''), binary: String((row && row.path) || '') };
    } catch (error) {
      // REPORT: a version read that fails must never take the canary (or the tick) down with it.
      report('agent-canary:version', error);
      return { version: '', binary: '' };
    }
  }

  /**
   * Run the canary ONCE per newly installed Claude version. Primary only; a version that
   * already has a record is skipped. A `fail` logs one line and hands the record to the owner
   * alert; a `pass` clears the non-deterministic `resume_no_frame` blocks. Never rejects.
   */
  async function checkClaudeCanary(reason = 'tick') {
    if (!isPrimary() || typeof runClaudeCanary !== 'function' || canaryInFlight) return null;
    canaryInFlight = true;
    try {
      const { version: installed, binary } = await installedClaudeVersion();
      if (!installed) return null;
      const prior = await readCanaryRecord();
      if (prior && String(prior.version || '') === installed) return { skipped: 'version_unchanged', version: installed };
      // The version is an INPUT to the canary (lib/claude-launch-canary.js starts no `--version`
      // child): this runtime already resolved the installed Claude version above, on the same 6 h
      // cache the tick's own status read populates.
      const result = await runClaudeCanary({ binary: binary || 'claude', deadlineMs: canaryDeadlineMs, reason, version: installed });
      const record = {
        version: String((result && result.version) || installed),
        verdict: String((result && result.verdict) || 'unmeasured'),
        at: Number(canaryNow()) || Date.now(),
        screen: String((result && result.screen) || ''),
        reason: String((result && result.reason) || ''),
      };
      try {
        await fsPromises.mkdir(path.dirname(canaryFile), { recursive: true });
        await fsPromises.writeFile(canaryFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      } catch (error) {
        // REPORT: a refused record write must not swallow the verdict we already measured.
        report('agent-canary:record', error);
      }
      if (record.verdict === 'fail') {
        try { if (log) log(`[claude-canary] FAIL ${record.version}: ${record.reason}`); }
        catch { /* expected: a broken log sink must not fail the canary */ }
        if (typeof canaryAlert === 'function') {
          try { await canaryAlert(record); }
          catch (error) { report('agent-canary:alert', error); }
        }
      } else if (record.verdict === 'pass' && typeof clearNonDeterministicResumeBlocks === 'function') {
        try { await clearNonDeterministicResumeBlocks({ version: record.version }); }
        catch (error) { report('agent-canary:clear-blocks', error); }
      }
      return record;
    } catch (error) {
      // REPORT: the canary is a detector; its own failure must never escape into the timer chain.
      report('agent-canary:check', error);
      return null;
    } finally {
      canaryInFlight = false;
    }
  }

  function onJobEnd(job) {
    // Each step is guarded so one failing never skips the others.
    autoUpdate.recordJobOutcome(stateFile, job).catch((e) => report('agent-auto-update:record-outcome', e));
    try { broadcastDataChanged('agent-versions', 'changed'); } catch (e) { report('agent-auto-update:job-end', e); }
    if (job.outcome === 'updated') {
      try { refreshHooks([job.agent]); } catch (e) { report('agent-auto-update:job-end', e); }
      // Any upgrade that landed — a user's Upgrade click included — ends the wait, so the
      // card stops saying "deferred" now rather than at the next 6-hour tick. Returned so a caller (a
      // test) can await it; the job runner ignores the return value.
      // The broadcast above can reach the page before this write lands, so tell it once more afterwards.
      return stateFile.writeDeferral(job.agent, null)
        .then(() => broadcastDataChanged('agent-versions', 'changed'))
        .catch((e) => report('agent-auto-update:clear-deferral', e));
    }
    return undefined;
  }

  function start() {
    if (!isPrimary()) return;
    if (!updater) {
      agentVersionService.setUpgradeJobEndHandler(onJobEnd);
      updater = autoUpdate.createAutoUpdater({
        getStatus: () => agentVersionService.getAgentVersionStatus({ ...versionOptions(), force: true }),
        startJob: (agent) => agentVersionService.startUpgradeJob(agent, { ...versionOptions(), trigger: 'auto' }),
        hasRunningJob: (agent) => agentVersionService.listUpgradeJobs().jobs.some((j) => j.agent === agent && j.status === 'running'),
        liveSessionAgents: () => autoUpdate.liveAgentIds(sessions, isLive),
        // How many sessions of THIS agent are live, which the AI Providers row prints.
        liveSessionCount: (agent) => autoUpdate.liveSessionsFor(sessions, isLive, agent).length,
        isEnabled,
        writeDeferral: (agent, d) => stateFile.writeDeferral(agent, d),
        readAttempts: async () => (await stateFile.read()).attempts,
        writeAttempts: (attempts) => stateFile.update((state) => ({ ...state, attempts })),
        // The canary re-check rides the EXISTING 6-hour version tick.
        onTick: () => checkClaudeCanary('tick'),
        report, log,
      });
    }
    updater.start();
    // And once after boot, so a version installed while CTM was down is measured without
    // waiting 10 minutes for the first tick.
    checkClaudeCanary('boot').then(() => {}, (error) => report('agent-canary:boot', error));
  }

  async function handleRoute(req, res, { readJsonRequestBody, sendJsonResponse }) {
    if (req.method === 'POST') {
      const body = await readJsonRequestBody(req, { limitBytes: 1024 }).catch(() => ({}));
      if (!body || typeof body.enabled !== 'boolean') return sendJsonResponse(res, 400, { ok: false, error: 'enabled_must_be_boolean' });
      await stateFile.update((state) => ({ ...state, enabled: body.enabled }));
    } else if (req.method !== 'GET') {
      return sendJsonResponse(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    const state = await stateFile.read();
    // `deferrals` is what the card needs to say an update is waiting and why.
    return sendJsonResponse(res, 200, { ok: true, enabled: state.enabled, attempts: state.attempts, deferrals: state.deferrals });
  }

  return { start, refreshHooks, onJobEnd, handleRoute, isEnabled, checkClaudeCanary };
}

module.exports = { createAgentAutoUpdateRuntime };
