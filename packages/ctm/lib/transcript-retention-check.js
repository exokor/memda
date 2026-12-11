'use strict';

// Claude deletes transcripts older than `cleanupPeriodDays`
// (default 30) at startup. CTM only READS the Claude settings files to report the value in force (the Setup
// card, `transcript_retention` in GET /api/setup/status, shaped like lib/connection-health.js records); it
// never edits them. The same reader feeds the delegated-worker launch, which runs with
// `--setting-sources project,local` and would otherwise not see the user's value (launchArgs below).
// Paths are injected; the defaults come from os.homedir().

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_DAYS = 30;
const OK_DAYS = 3650;
const MAC_MANAGED_SETTINGS = '/Library/Application Support/ClaudeCode/managed-settings.json';

function defaultPaths() {
  const claudeDir = path.join(os.homedir(), '.claude');
  return {
    claudeSettingsPath: path.join(claudeDir, 'settings.json'),
    claudeLocalSettingsPath: path.join(claudeDir, 'settings.local.json'),
    managedSettingsPath: process.platform === 'darwin' ? MAC_MANAGED_SETTINGS : '',
  };
}

// One settings file -> { found, days } | { found: false } ; throws { code: 'retention_settings_unreadable' } on bad JSON.
function readOne(file) {
  if (!file) return { found: false };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { found: false };
    throw Object.assign(new Error(`cannot read ${file}: ${err.message}`), { code: 'retention_settings_unreadable', file });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw Object.assign(new Error(`${file} is not valid JSON: ${err.message}`), { code: 'retention_settings_unreadable', file });
  }
  const days = parsed && typeof parsed === 'object' ? Number(parsed.cleanupPeriodDays) : NaN;
  return Number.isFinite(days) && days >= 0 ? { found: true, days } : { found: false };
}

// Precedence as Claude applies it: managed > local > user > default. Only reads.
function readClaudeRetention(options = {}) {
  const d = defaultPaths();
  const managedSettingsPath = options.managedSettingsPath === undefined ? d.managedSettingsPath : options.managedSettingsPath;
  const claudeLocalSettingsPath = options.claudeLocalSettingsPath === undefined ? d.claudeLocalSettingsPath : options.claudeLocalSettingsPath;
  const claudeSettingsPath = options.claudeSettingsPath === undefined ? d.claudeSettingsPath : options.claudeSettingsPath;
  for (const [source, file] of [['managed', managedSettingsPath], ['local', claudeLocalSettingsPath], ['user', claudeSettingsPath]]) {
    const one = readOne(file);
    if (one.found) return { days: one.days, source, file };
  }
  return { days: DEFAULT_DAYS, source: 'default', file: claudeSettingsPath || '' };
}

const EMPTY_COUNTS = Object.freeze({ archived: 0, cold: 0, trashed: 0 });

// countsByState rows ([{state, n}] or {state: n}) -> the three counts the card shows.
function foldCounts(rows) {
  const byState = {};
  if (Array.isArray(rows)) for (const r of rows) byState[String(r.state)] = Number(r.n || r.count || 0);
  else if (rows && typeof rows === 'object') for (const [k, v] of Object.entries(rows)) byState[k] = Number(v) || 0;
  return {
    archived: byState.archived || 0,
    cold: byState.cold || 0,
    trashed: byState.original_trashed || 0,
  };
}

function buildTranscriptRetentionCheck({ retention, counts, error, now = Date.now() } = {}) {
  const at = new Date(now).toISOString();
  const c = { ...EMPTY_COUNTS, ...(counts || {}) };
  const base = { method: 'transcript_retention', origin: '', action: null, since: at, checked_at: at, counts: c };
  if (error || !retention) {
    return { ...base, state: 'error', detail: `Could not read Claude retention: ${error && error.message ? error.message : 'unknown error'}`,
      retention: { days: null, source: 'default', file: (error && error.file) || '' } };
  }
  const { days, source, file } = retention;
  const state = days >= OK_DAYS ? 'ok' : 'warning';
  const shown = file ? file.replace(os.homedir(), '~') : 'Claude default';
  const origin = source === 'default' ? `default (no cleanupPeriodDays in ${shown})` : `cleanupPeriodDays from ${shown}`;
  return { ...base, state, retention: { days, source, file },
    detail: `${days} days, ${origin}; CTM has archived ${c.archived} transcripts (${c.trashed} originals in the trash, ${c.cold} purged)` };
}

// The value a delegated worker must carry when its --setting-sources excludes `user`: the user's EXPLICIT
// cleanupPeriodDays (source !== 'default'); nothing when unset, since the CLI default applies either way.
// Read once per process, cached 60 s.
let cache = { at: 0, key: '', days: null };
function effectiveCleanupPeriodDays(options = {}, now = Date.now()) {
  const key = JSON.stringify([options.claudeSettingsPath, options.claudeLocalSettingsPath, options.managedSettingsPath]);
  if (cache.key === key && now - cache.at < 60000) return cache.days;
  let days = null;
  try {
    const r = readClaudeRetention(options);
    days = r.source === 'default' ? null : r.days;
  } catch (err) {
    days = null; /* expected: unreadable settings never block a launch; the Setup check reports the error */
  }
  cache = { at: now, key, days };
  return days;
}

// argv: `--settings '{"cleanupPeriodDays":N}'` for a Claude launch whose sources omit `user`.
function launchArgs(settingSources, days) {
  if (!Number.isFinite(days) || days < 0) return [];
  if (Array.isArray(settingSources) && settingSources.includes('user')) return [];
  return ['--settings', JSON.stringify({ cleanupPeriodDays: days })];
}

// The Setup status record: settings read + manifest counts (owner op `transcriptManifestOp` / countsByState) inside
// a budget; never throws -- a failure is an `error` record carrying the message.
async function collectTranscriptRetentionCheck({ runOwnerOp, budgetMs = 2000, paths = {}, now } = {}) {
  try {
    const retention = readClaudeRetention(paths);
    const rows = await Promise.race([
      runOwnerOp('transcriptManifestOp', { method: 'countsByState', args: [] }, { priority: 'low', requestClass: 'background' }),
      new Promise((_, reject) => {
        const signal = AbortSignal.timeout(budgetMs);
        signal.addEventListener('abort', () => reject(new Error('manifest counts timed out')), { once: true });
      }),
    ]);
    return buildTranscriptRetentionCheck({ retention, counts: foldCounts(rows), now });
  } catch (error) {
    return buildTranscriptRetentionCheck({ error, now });
  }
}

function _resetCacheForTest() { cache = { at: 0, key: '', days: null }; }

module.exports = {
  DEFAULT_DAYS, OK_DAYS, readClaudeRetention, foldCounts, buildTranscriptRetentionCheck,
  effectiveCleanupPeriodDays, launchArgs, collectTranscriptRetentionCheck, _resetCacheForTest,
};
