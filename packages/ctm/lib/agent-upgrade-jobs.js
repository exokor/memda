'use strict';

// Upgrade job runner: spawns the planned updater, streams its output, and decides whether
// the upgrade really landed. Kept apart from the version service, which injects its two
// entry points (getAgentVersionStatus, buildUpgradePlan) via createJobRunner.

const path = require('path');
const { spawn } = require('child_process');
// The win32 launch seam -- a `.cmd`/`.bat` agent updater shim is wrapped for
// %ComSpec% here, the same rule lib/agent-version-service.js#runCommand and lib/ctm-plugin.js apply.
const { resolveCommand } = require('@memda/shared/platform/shell.js');

const DEFAULT_UPGRADE_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_UPGRADE_IDLE_TIMEOUT_MS = 20 * 1000;
const PROMPT_TAIL_CHARS = 400;
const MAX_JOB_OUTPUT_BYTES = 96 * 1024;
const MAX_UPGRADE_JOBS = 24;
const UPGRADE_JOB_TTL_MS = 60 * 60 * 1000;
let _upgradeJobSeq = 0;
const _upgradeJobs = new Map();

function redactOutput(text) {
  return String(text || '')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, 'sk-[redacted]')
    .replace(/pk_[A-Za-z0-9_-]{16,}/g, 'pk_[redacted]')
    .replace(/npm_[A-Za-z0-9_-]{16,}/g, 'npm_[redacted]')
    .replace(/ghp_[A-Za-z0-9_-]{16,}/g, 'ghp_[redacted]')
    .replace(/glpat-[A-Za-z0-9_-]{16,}/g, 'glpat-[redacted]')
    .replace(/xox[bpas]-[A-Za-z0-9-]{16,}/g, 'xox[redacted]')
    .replace(/(password|passwd|secret|token)(\s*[=:]\s*)(".*?"|'.*?'|[^\s]+)/gi, '$1$2[redacted]');
}

const ANSI_ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

// True when the end of an updater's output looks like a question waiting for an answer.
function looksLikePrompt(text) {
  const tail = String(text || '').replace(ANSI_ESCAPES, '').slice(-PROMPT_TAIL_CHARS);
  if (/[\u25c6\u25cb\u25cf]/.test(tail)) return true; // clack-style select glyphs
  const lines = tail.split(/\r?\n|\r/).map((line) => line.trimEnd()).filter((line) => line.trim());
  const last = lines[lines.length - 1] || '';
  return /\?$/.test(last)
    || /[\[(]\s*y(?:es)?\s*\/\s*n(?:o)?\s*[\])]/i.test(last)
    || /password/i.test(last)
    || /press (?:enter|any key)/i.test(last);
}

// Updaters must never block on a question CTM cannot answer.
// Brew jobs must refresh brew's own metadata, or `brew upgrade` sees a stale catalog and no-ops.
function _upgradeEnv(baseEnv, commandKind) {
  const env = {
    ...(baseEnv || process.env),
    CI: '1',
    NONINTERACTIVE: '1',
    CODEX_NON_INTERACTIVE: '1',
    HOMEBREW_NO_ENV_HINTS: '1',
    npm_config_yes: 'true',
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  };
  if (commandKind === 'homebrew' || commandKind === 'homebrew-cask') delete env.HOMEBREW_NO_AUTO_UPDATE;
  else env.HOMEBREW_NO_AUTO_UPDATE = '1';
  return env;
}

function _defaultLog(line) {
  console.log(line);
}

function _newUpgradeJobId(agentId) {
  _upgradeJobSeq = (_upgradeJobSeq + 1) % Number.MAX_SAFE_INTEGER;
  return `agent-upgrade-${String(agentId || 'agent').replace(/[^a-z0-9_-]/gi, '-')}-${Date.now().toString(36)}-${_upgradeJobSeq.toString(36)}`;
}

function _appendJobOutput(job, stream, chunk) {
  if (!job) return;
  let text = redactOutput(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || ''));
  if (!text) return;
  const maxBytes = Number(job.maxOutputBytes) || MAX_JOB_OUTPUT_BYTES;
  if (Buffer.byteLength(text) > maxBytes) {
    text = text.slice(-maxBytes);
    job.outputTruncated = true;
  }
  const entry = { at: Date.now(), stream: stream || 'system', text };
  job.output.push(entry);
  job.outputBytes += Buffer.byteLength(text);
  while (job.outputBytes > maxBytes && job.output.length > 0) {
    const removed = job.output.shift();
    job.outputBytes -= Buffer.byteLength(removed.text || '');
    job.outputTruncated = true;
  }
  job.updatedAt = entry.at;
}

function _upgradeJobSnapshot(job) {
  if (!job) return null;
  return {
    id: job.id,
    trigger: job.trigger || 'user',
    agent: job.agent,
    name: job.name,
    status: job.status,
    phase: job.phase,
    pid: job.pid || 0,
    commandLabel: job.commandLabel || '',
    command: job.command || '',
    args: Array.isArray(job.args) ? job.args.slice() : [],
    plan: job.plan || null,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt || 0,
    durationMs: job.finishedAt ? Math.max(0, job.finishedAt - job.startedAt) : Math.max(0, Date.now() - job.startedAt),
    code: typeof job.code === 'number' ? job.code : null,
    signal: job.signal || '',
    error: job.error || '',
    refreshError: job.refreshError || '',
    beforeVersion: job.beforeVersion || '',
    afterVersion: job.afterVersion || '',
    outcome: job.outcome || '',
    manual: job.manual || null,
    reused: !!job.reused,
    output: job.output.slice(),
    outputBytes: job.outputBytes || 0,
    outputTruncated: !!job.outputTruncated,
  };
}

function _pruneUpgradeJobs(now = Date.now()) {
  for (const [id, job] of _upgradeJobs) {
    if (job.status !== 'running' && job.finishedAt && now - job.finishedAt > UPGRADE_JOB_TTL_MS) {
      _upgradeJobs.delete(id);
    }
  }
  while (_upgradeJobs.size > MAX_UPGRADE_JOBS) {
    const oldest = _upgradeJobs.keys().next().value;
    if (!oldest) break;
    _upgradeJobs.delete(oldest);
  }
}

function _findRunningUpgradeJob(agentId) {
  for (const job of _upgradeJobs.values()) {
    if (job.agent === agentId && job.status === 'running') return job;
  }
  return null;
}

function getUpgradeJob(jobId) {
  _pruneUpgradeJobs();
  return _upgradeJobSnapshot(_upgradeJobs.get(String(jobId || '')));
}

function listUpgradeJobs() {
  _pruneUpgradeJobs();
  const jobs = [..._upgradeJobs.values()]
    .sort((a, b) => (b.updatedAt || b.startedAt || 0) - (a.updatedAt || a.startedAt || 0))
    .map(_upgradeJobSnapshot);
  return { ok: true, jobs };
}

function _logJob(opts, phase, job, extra) {
  const log = opts.logImpl || _defaultLog;
  const fields = [
    `job=${job.id}`,
    `agent=${job.agent}`,
    `trigger=${job.trigger || 'user'}`,
    `cmd="${job.commandLabel || ''}"`,
    `path=${(job.plan && job.plan.binaryPath) || ''}`,
  ];
  if (extra) fields.push(extra);
  try { log(`[agent-upgrade] ${phase} ${fields.join(' ')}`); } catch (e) { /* expected: a broken log sink must not fail the upgrade */ }
}

function _logJobEnd(opts, job, onJobEnd) {
  const versions = `${job.beforeVersion || '?'} -> ${job.afterVersion || '?'}`;
  _logJob(opts, 'end', job, [
    `status=${job.status}`,
    `phase=${job.phase}`,
    `code=${job.code === null ? 'none' : job.code}`,
    `signal=${job.signal || 'none'}`,
    `version=${versions}`,
    `durationMs=${Math.max(0, (job.finishedAt || Date.now()) - job.startedAt)}`,
    `outcome=${job.outcome || 'none'}`,
    // 0 unless the plan named live sessions for a live-sensitive install mode.
    `liveSessions=${Number(job.liveSessions) || 0}`,
    `error=${job.error || 'none'}`,
  ].join(' '));
  if (typeof onJobEnd !== 'function') return;
  try { onJobEnd(_upgradeJobSnapshot(job)); } catch (e) {
    _logJob(opts, 'on-end-failed', job, `error=${e && e.message ? e.message : String(e)}`);
  }
}

function createJobRunner({ getAgentVersionStatus, buildUpgradePlan, onJobEnd }) {
  async function startUpgradeJob(agentId, opts = {}, { confirmLive = false } = {}) {
    _pruneUpgradeJobs();
    // Re-check first so "before" is never from a stale cache.
    const status = opts.statusPayload || await getAgentVersionStatus({ ...opts, force: true });
    const plan = buildUpgradePlan(agentId, status);
    // A live-sensitive install replaces files a running session executes from. The
    // automatic tick defers for this reason; a click must say so out loud first. The refusal starts
    // no job, so nothing is written to the job map and no updater is spawned.
    const liveSessions = Array.isArray(plan.liveSessions) ? plan.liveSessions : [];
    if (liveSessions.length && confirmLive !== true) {
      return { ok: false, error: 'upgrade_live_sessions', liveSessions };
    }
    const existing = _findRunningUpgradeJob(plan.agent);
    if (existing) {
      const snapshot = _upgradeJobSnapshot(existing);
      snapshot.reused = true;
      return { ok: true, job: snapshot };
    }

    const now = Date.now();
    const job = {
      id: _newUpgradeJobId(plan.agent),
      trigger: opts.trigger === 'auto' ? 'auto' : 'user',
      agent: plan.agent,
      name: plan.name,
      status: 'running',
      phase: 'running',
      commandLabel: plan.commandLabel || '',
      command: plan.command,
      args: plan.args.slice(),
      plan,
      // The count the plan saw at start, so a broken session is attributable after the fact.
      liveSessions: liveSessions.length,
      pid: 0,
      startedAt: now,
      updatedAt: now,
      finishedAt: 0,
      code: null,
      signal: '',
      error: '',
      refreshError: '',
      beforeVersion: plan.currentVersion || '',
      afterVersion: '',
      outcome: '',
      manual: null,
      output: [],
      outputBytes: 0,
      outputTruncated: false,
      maxOutputBytes: Number(opts.maxJobOutputBytes) || MAX_JOB_OUTPUT_BYTES,
    };
    _upgradeJobs.set(job.id, job);
    _appendJobOutput(job, 'system', `Starting ${plan.commandLabel || [path.basename(plan.command)].concat(plan.args).join(' ')}\n`);
    _logJob(opts, 'start', job);

    const spawnImpl = opts.spawnImpl || spawn;
    let child = null;
    try {
      // An updater that is a win32 `.cmd`/`.bat` shim (npm's global install)
      // cannot be CreateProcess'ed directly -- a bare `spawn('…\\codex.cmd')` fails EINVAL. Route it
      // through the platform seam exactly as the version probe does: the resolved `%ComSpec% /d /s /c …`
      // wrapper goes out with `windowsVerbatimArguments`. POSIX resolves nothing, so its launch is
      // byte-identical to before; a resolve failure is the job's own failure via the catch below.
      let command = plan.command;
      let args = plan.args;
      let verbatim = false;
      const platform = opts.platform || process.platform;
      if (platform === 'win32') {
        const resolved = resolveCommand(plan.command, plan.args, { platform, env: opts.env || process.env });
        command = resolved.file;
        args = resolved.args;
        verbatim = resolved.verbatim === true;
      }
      child = spawnImpl(command, args, {
        env: _upgradeEnv(opts.env, plan.commandKind),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (e) {
      job.status = 'failed';
      job.phase = 'failed';
      job.error = e && e.message ? e.message : String(e);
      job.finishedAt = Date.now();
      _appendJobOutput(job, 'stderr', `${job.error}\n`);
      _logJobEnd(opts, job, onJobEnd);
      return { ok: true, job: _upgradeJobSnapshot(job) };
    }

    job.child = child;
    job.pid = child && child.pid ? child.pid : 0;
    const timeoutMs = Number(opts.upgradeTimeoutMs) || DEFAULT_UPGRADE_TIMEOUT_MS;
    const idleMs = Number(opts.idleTimeoutMs) || DEFAULT_UPGRADE_IDLE_TIMEOUT_MS;
    let idleTimer = null;
    let outputTail = '';
    const clearTimers = () => {
      clearTimeout(timeout);
      clearTimeout(idleTimer);
      delete job.child;
      delete job.timeout;
    };
    const failAndKill = (error, message) => {
      if (job.status !== 'running') return;
      job.error = error;
      job.phase = 'failed';
      job.status = 'failed';
      job.finishedAt = Date.now();
      _appendJobOutput(job, 'stderr', message);
      try { child.kill('SIGTERM'); } catch (e) { _appendJobOutput(job, 'stderr', `Could not signal the updater: ${e && e.message ? e.message : e}\n`); }
      clearTimers();
      _logJobEnd(opts, job, onJobEnd);
    };
    // Silence alone is normal (npm and brew print nothing while downloading a large binary).
    // Only silence after something that looks like a question means CTM can never proceed.
    const onOutput = (stream, chunk) => {
      outputTail = (outputTail + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || ''))).slice(-PROMPT_TAIL_CHARS * 4);
      clearTimeout(idleTimer);
      /* deadline-exempt: one unref'd idle check, re-armed per output chunk and cleared by clearTimers() on every terminal path */
      idleTimer = setTimeout(() => {
        if (!looksLikePrompt(outputTail)) return;
        failAndKill(
          'upgrade_stalled_waiting_for_input',
          `The updater stopped producing output after what looks like a question and is probably waiting for an answer CTM cannot give. It was stopped.\n`,
        );
      }, idleMs);
      if (idleTimer.unref) idleTimer.unref();
      _appendJobOutput(job, stream, chunk);
    };
    /* deadline-exempt: the overall upgrade cap (default 10 min); unref'd and cleared by clearTimers() on every terminal path */
    const timeout = setTimeout(() => failAndKill(
      `upgrade_timeout_after_${timeoutMs}ms`,
      `Upgrade timed out after ${Math.round(timeoutMs / 1000)}s\n`,
    ), timeoutMs);
    if (timeout.unref) timeout.unref();
    job.timeout = timeout;

    if (child.stdout && child.stdout.on) {
      child.stdout.on('data', (chunk) => onOutput('stdout', chunk));
    }
    if (child.stderr && child.stderr.on) {
      child.stderr.on('data', (chunk) => onOutput('stderr', chunk));
    }
    child.on('error', (e) => {
      if (job.finishedAt) return;
      job.status = 'failed';
      job.phase = 'failed';
      job.error = e && e.message ? e.message : String(e);
      job.finishedAt = Date.now();
      clearTimers();
      _appendJobOutput(job, 'stderr', `${job.error}\n`);
      _logJobEnd(opts, job, onJobEnd);
    });
    child.on('close', async (code, signal) => {
      if (job.finishedAt && job.status === 'failed') return;
      clearTimers();
      job.code = typeof code === 'number' ? code : null;
      job.signal = signal || '';
      if (code === 0) {
        job.phase = 'refreshing';
        _appendJobOutput(job, 'system', 'Updater finished. Refreshing version status...\n');
        if (!opts.skipRefresh) {
          try {
            job.refreshed = await getAgentVersionStatus({ ...opts, force: true });
          } catch (e) {
            job.refreshError = e && e.message ? e.message : String(e);
            _appendJobOutput(job, 'stderr', `Version refresh failed: ${job.refreshError}\n`);
          }
        }
        const row = job.refreshed && job.refreshed.agents ? job.refreshed.agents[plan.agent] : null;
        if (row) {
          job.afterVersion = row.installedVersion || '';
          job.manual = row.manual || null;
        }
        // Exit 0 only means the updater ran; it may have updated a different install.
        const unchanged = !!(row && row.hasUpdate && job.afterVersion === job.beforeVersion);
        if (unchanged) {
          job.status = 'failed';
          job.phase = 'version_unchanged';
          job.error = 'upgrade_version_unchanged';
          _appendJobOutput(job, 'stderr', `The updater exited successfully but ${plan.binaryPath || plan.command} is still ${job.afterVersion || 'the same version'}. It likely updated a different install.\n`);
          job.outcome = 'version_unchanged';
        } else if (row && job.afterVersion !== job.beforeVersion) {
          job.status = 'succeeded';
          job.phase = 'succeeded';
          job.outcome = 'updated';
          _appendJobOutput(job, 'system', 'Upgrade complete.\n');
        } else if (row && job.afterVersion && !row.hasUpdate) {
          job.status = 'succeeded';
          job.phase = 'already_current';
          job.outcome = 'already_current';
          _appendJobOutput(job, 'system', 'Already up to date.\n');
        } else {
          job.status = 'succeeded';
          job.phase = job.refreshError ? 'refresh_failed' : 'succeeded';
          _appendJobOutput(job, 'system', job.refreshError ? 'Upgrade command succeeded; version refresh failed.\n' : 'Upgrade complete.\n');
        }
      } else {
        job.status = 'failed';
        job.phase = 'failed';
        job.error = job.error || `upgrade_exited_${code === null ? 'unknown' : code}`;
        _appendJobOutput(job, 'stderr', `Upgrade failed with exit code ${code === null ? 'unknown' : code}${signal ? ` (${signal})` : ''}\n`);
      }
      job.finishedAt = Date.now();
      job.updatedAt = job.finishedAt;
      _logJobEnd(opts, job, onJobEnd);
    });

    return { ok: true, job: _upgradeJobSnapshot(job) };
  }

  return { startUpgradeJob };
}

module.exports = {
  createJobRunner,
  looksLikePrompt,
  redactOutput,
  getUpgradeJob,
  listUpgradeJobs,
  _upgradeEnv,
  _upgradeJobs,
};
