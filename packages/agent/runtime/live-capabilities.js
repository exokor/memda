'use strict';

const os = require('node:os');
const { getSlackReadToolNames, slackReadToolsEnabled, getIMessageReadToolNames, imessageReadToolsEnabled, getMailReadToolNames } = require('../mcp-tool-registry');
// Which sources this platform can have at all. The seam answers —
// `appleAutomation` is true on darwin only — so an Apple-only source is reported unavailable with a
// `reason` instead of being probed as though the platform could run it. This file never spells a
// platform comparison of its own, and the platform is injectable (`opts.platform`).
const { platformCapabilities } = require('@memda/shared/platform/capabilities');
// Name the exec an FDA grant must actually carry, not a fixed bundle path.
const { fdaTargetForExec } = require('@memda/shared/macos-fda-target');
// MEMDA_APP_BUNDLE (exported by the launcher) is read through the package's env-flags
// seam — the flag-read lint refuses raw process.env.MEMDA_* reads everywhere else.
const { strFlag } = require('../lib/env-flags');
// The per-source owner-sent freshness
// reading. A leaf module (no brain.js), so this report keeps owning no DB handle of its own.
const { ownerSentFreshness } = require('../lib/source-freshness');

// The `connections` record — not the presence of a
// token file — is the authority for "is this connected?". The reader comes from
// the caller: either injected (`opts.getConnection`, what the tests do) or taken
// off the brain handle the caller already holds (`opts.brain` — mcp-server.js
// requires ./brain at its top, http/gws-api.js passes one in). This module never
// opens a DB handle of its own, and a caller that has neither is reported as
// `unknown` (not connected) rather than being guessed at from a token file.
function connectionStateReader(opts = {}) {
  if (typeof opts.getConnection === 'function') return opts.getConnection;
  const brain = opts.brain;
  if (brain && typeof brain.getConnection === 'function') return (kind) => brain.getConnection(kind);
  return null;
}

function readConnectionState(getConnection, kind, warnings) {
  if (typeof getConnection !== 'function') return 'unknown';
  try {
    const row = getConnection(kind);
    return (row && row.state) || 'unknown';
  } catch (err) {
    // A throwing reader degrades to the advisory 'unknown': the capability report
    // is a best-effort probe an agent reads, and it must never throw.
    if (warnings) warnings.push({ code: 'connection_read_failed', capability: kind, message: String((err && err.message) || err) });
    return 'unknown';
  }
}

// The `connections` ROW itself (state + published detail), for a capability that reports more than
// a state word. Same contract as readConnectionState: never throws, an unreadable reader is
// `null` (unknown), and the warning is advisory.
function readConnectionRow(getConnection, kind, warnings) {
  if (typeof getConnection !== 'function') return null;
  try {
    const row = getConnection(kind);
    return row && typeof row === 'object' ? row : null;
  } catch (err) {
    // The warning is advisory and this report is read by an agent, so a caught reader's raw
    // message (which can carry a path or a token) is NEVER republished — only the fixed code and a
    // fixed message travel. This is the GitHub row reader, so the fixed text is github-scoped.
    void err;
    if (warnings) warnings.push({ code: 'connection_read_failed', capability: kind, message: 'connection read failed' });
    return null;
  }
}

// The GitHub aggregate is a SYNCHRONOUS, METADATA-ONLY projection of the `github`
// connections row — the same record the scheduler refreshes (github/connection-inspector.js).
// It never resolves the provider, never qualifies a binary, never reads a credential and never
// calls the GitHub API, so this function has no bootstrap/filesystem/child side effects.
//
// Three facts that are NOT interchangeable, and are reported separately on purpose:
//   configured  — a native profile (wiring) is recorded for that many accounts;
//   usable      — that many accounts were last OBSERVED usable (an API verification, not a
//                 stored secret and not the presence of a native binary);
//   registered  — the typed MCP tool family is registered in this process (mcpAvailable).
// A stored credential or a qualified native binary can never make `available`/`usable` true, and
// a `degraded` row is readable metadata that is explicitly NOT usable.
const GITHUB_MCP_READ_TOOLS = ['memda_github_accounts', 'memda_github_read', 'memda_github_search'];
const GITHUB_LOCAL_READ_TOOLS = ['github_accounts', 'github_read', 'github_search'];

// The only connection states the github row may publish. Anything else — including an arbitrary
// string a hand-edited record carries — is reported as `unknown` rather than echoed into the UI.
const GITHUB_CONNECTION_STATES = Object.freeze(['ok', 'degraded', 'disabled', 'reconnect_required', 'unknown']);
// The public machine-token character class (packages/shared/host-identity.js#_token).
const MACHINE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,160}$/;

/** The canonical ISO instant a stamp names, or null. An unparseable spelling is never echoed. */
function canonicalStamp(value) {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return new Date(ms).toISOString();
}

function inspectGithub(getConnection, warnings) {
  const row = readConnectionRow(getConnection, 'github', warnings);
  const rawState = row && typeof row.state === 'string' ? row.state : 'unknown';
  const state = GITHUB_CONNECTION_STATES.includes(rawState) ? rawState : 'unknown';
  const detail = row && row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail)
    ? row.detail
    : {};
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const accounts = count(detail.accounts);
  const usableAccounts = count(detail.usableAccounts);
  const configuredAccounts = count(detail.configuredAccounts);
  const readable = state === 'ok' || state === 'degraded';
  // `usableNow` is TRUE only for an `ok` row with a positive verified count. A DEGRADED row is
  // readable metadata, but "one account happened to be usable once" is NOT this machine's current
  // read state: promoting a mixed-health row to `available:1` was the dishonest summary this
  // fixes. The counts stay published as metadata either way.
  const usableNow = state === 'ok' && usableAccounts !== null && usableAccounts > 0;
  return {
    available: readable,
    connectionState: state,
    // Counts, never a roster: no login, profile, config dir, native path or token is republished.
    accounts,
    usable: usableAccounts,
    configured: configuredAccounts,
    usableNow,
    machineId: typeof detail.machineId === 'string' && MACHINE_TOKEN_RE.test(detail.machineId) ? detail.machineId : null,
    lastCheckedAt: canonicalStamp(detail.lastCheckedAt),
    cliConfigured: typeof detail.cliConfigured === 'boolean' ? detail.cliConfigured : null,
    mcpAvailable: detail.mcpAvailable === true,
    mcpTools: GITHUB_MCP_READ_TOOLS.slice(),
    localTools: GITHUB_LOCAL_READ_TOOLS.slice(),
    note: !readable
      ? `GitHub connection is ${state}. No GitHub account status has been recorded for this machine.`
      : usableNow
        ? `GitHub reads are available: ${usableAccounts} account(s) last observed usable.`
        : `GitHub connection is ${state} — metadata is readable but no account is currently verified usable.`,
  };
}

function connectionIsConnected(state) {
  return state === 'ok' || state === 'degraded';
}

// The canonical ISO instant a job's millisecond stamp names, or null. Never echoes an unparseable value.
function stampMs(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

// The LOCAL `system-gws-workspace` job row (and its latest job_runs.error_class),
// read-only, projected to the `gmail.sync` shape. This file opens NO handle of its own: a caller that
// passed no brain handle, or one that cannot answer, is `null` (no sync fact), never a throw and never
// a peer's state. Peer-machine job state is deliberately out of scope for this lane.
function readGmailSync(brain, warnings) {
  if (!brain || typeof brain.getJob !== 'function') return null;
  try {
    const job = brain.getJob('system-gws-workspace');
    if (!job || typeof job !== 'object') return null;
    let errorClass = null;
    if (typeof brain.listJobRuns === 'function') {
      const runs = brain.listJobRuns('system-gws-workspace', { limit: 1 });
      const latest = Array.isArray(runs) ? runs[0] : null;
      errorClass = latest && latest.error_class != null ? String(latest.error_class) : null;
    }
    return {
      job: 'system-gws-workspace',
      machine: 'this machine',
      enabled: Number(job.enabled) === 1 ? 1 : 0,
      paused_reason: job.paused_reason == null ? null : String(job.paused_reason),
      paused_at: stampMs(job.paused_at_ms),
      last_ok_at: stampMs(job.last_ok_at_ms),
      error_class: errorClass,
    };
  } catch {
    // HANDLE: an unreadable jobs row is "no sync fact" (null) — the capability report is a
    // best-effort probe an agent reads and must never throw; the warning stays advisory (fixed text).
    if (warnings) warnings.push({ code: 'gmail_sync_read_failed', capability: 'gmail', message: 'gmail sync state read failed' });
    return null;
  }
}

// The brain handle the caller already holds, as a db connection. Same rule the module
// states for connection reads: this file NEVER opens a handle of its own, so a caller that passed
// none (or a double that cannot answer) is `null`, never a lazy `require('../brain')`.
function brainHandleDb(handle) {
  if (!handle || typeof handle !== 'object') return null;
  if (typeof handle.isDbOpen === 'function' && !handle.isDbOpen()) return null;
  if (typeof handle.getDb === 'function') return handle.getDb();
  if (typeof handle.ensureDb === 'function') return handle.ensureDb();
  return typeof handle.prepare === 'function' ? handle : null;
}

// Per-source owner-sent freshness — the newest owner row, its learned threshold and
// whether it is stale — or `null` when no brain handle was passed. Best-effort like every other
// probe here: a handle that throws degrades to `null`, never to a thrown capability report.
function ownerSentSummary(opts, nowMs) {
  let db = null;
  try {
    db = brainHandleDb(opts.brain);
  } catch {
    // HANDLE: an unreadable brain handle is reported as "not measured" (null), never thrown.
    return null;
  }
  if (!db || typeof db.prepare !== 'function') return null;
  return ownerSentFreshness(db, { nowMs });
}

function getLiveCapabilities(opts = {}) {
  const lane = opts.lane || 'chat';
  const now = opts.now || (() => new Date().toISOString());
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  // One instant for the whole report, so every freshness `age_ms` is measured from this clock.
  const generatedAt = now();
  const nowMs = Number.isFinite(Date.parse(generatedAt)) ? Date.parse(generatedAt) : Date.now();
  const warnings = [];
  const errors = [];
  const connection = connectionStateReader(opts);
  // `reason: 'platform'` on every Apple-only source the seam says this platform lacks.
  const platformReason = platformCapabilities({ platform, arch: process.arch }).appleAutomation ? null : 'platform';
  const slack = inspectSlack(opts.slackMcp, warnings, errors, lane, opts.env || process.env, connection);
  const googleWorkspace = inspectGoogleWorkspace(opts.gwsSetup, warnings, errors);
  const macos = inspectMacos(platform, platformReason);
  const imessage = inspectIMessage(opts, warnings, errors, lane, platformReason);
  const gmailState = readConnectionState(connection, 'gmail', warnings);
  const calendarState = readConnectionState(connection, 'calendar', warnings);
  const github = inspectGithub(connection, warnings);
  // The local Gmail sync job's own state, read-only, so a stale copy is named with a
  // machine, a date and an error class instead of being silently attributed to nothing.
  const gmailSync = readGmailSync(opts.brain, warnings);
  const gmail = {
    available: connectionIsConnected(gmailState),
    provider: 'google_workspace',
    // An MCP caller can only call the MCP-registered readers, so the report names THOSE
    // (the local/chat tool names the Memda chat lane uses live in googleWorkspace.readTools below).
    readTools: getMailReadToolNames(env),
    writeTools: ['mail_send', 'mail_reply'],
    usableAccounts: googleWorkspace.usableAccounts,
    connectedAccounts: googleWorkspace.connectedAccounts,
    connectionState: gmailState,
    // The local job's state, or null (no row / unreadable / no brain handle) — never
    // inferred from a peer, and never a thrown report.
    sync: gmailSync,
    note: connectionIsConnected(gmailState)
      ? 'Gmail/Google Workspace tools are available through local Memda tools.'
      : `Gmail connection is ${gmailState}. No usable Google Workspace mail account is available.`,
  };
  const calendar = {
    available: connectionIsConnected(calendarState),
    readTools: ['calendar_events', 'calendar_list'],
    writeTools: ['calendar_create'],
    connectionState: calendarState,
    sources: [
      macos.available ? 'macos' : null,
      googleWorkspace.usableAccounts > 0 ? 'google_workspace' : null,
    ].filter(Boolean),
    note: `Calendar connection is ${calendarState}.`,
  };

  return {
    ok: errors.length === 0,
    generatedAt,
    // One entry per owner-sent source (newest row, learned threshold, stale/fresh/unknown)
    // when a brain handle came in through `opts`; `null` when this caller has none to read.
    owner_sent: ownerSentSummary(opts, nowMs),
    host: {
      platform,
      arch: process.arch,
      hostname: safeHostname(opts.hostname || os.hostname()),
    },
    capabilities: {
      slack,
      googleWorkspace,
      gmail,
      calendar,
      github,
      macos,
      imessage,
    },
    summary: summarizeLiveCapabilities({
      capabilities: { slack, googleWorkspace, gmail, calendar, github, macos, imessage },
      warnings,
      errors,
    }),
    warnings,
    errors,
  };
}

// `connected` is the `connections` row's state, not the presence of
// a token file — a token Slack has stopped accepting is exactly the case the old
// `Boolean(token?.access_token)` check called "connected". The token is still read
// for the display facts (`team`/`teamIdPresent`/`userIdPresent`/`expiresAt`), which
// the record does not carry.
function inspectSlack(injectedSlackMcp, warnings, errors, lane = 'chat', env = process.env, getConnection = null) {
  const coding = lane === 'coding';
  const codingReadsEnabled = !coding || slackReadToolsEnabled(env);
  const readTools = coding
    ? getSlackReadToolNames(env)
    : ['slack_search', 'slack_read_channel'];
  const writeTools = coding ? [] : ['slack_send_message'];
  try {
    const slackMcp = injectedSlackMcp || require('../tools/slack-mcp');
    const token = slackMcp.loadToken?.() || null;
    const state = readConnectionState(getConnection, 'slack', warnings);
    const connected = connectionIsConnected(state);
    return {
      available: connected && codingReadsEnabled,
      connected,
      team: token?.team_name || null,
      teamIdPresent: Boolean(token?.team_id),
      userIdPresent: Boolean(token?.user_id),
      expiresAt: token?.expiresAt ? new Date(Number(token.expiresAt)).toISOString() : null,
      connectionState: state,
      readTools,
      writeTools,
      note: connected
        ? (coding
          ? (slackReadToolsEnabled(env)
            ? 'Slack read tools are available in the coding lane.'
            : 'Slack reads are disabled in the coding lane.')
          : `Slack connection is ${state}. Sending is governed by action policy.`)
        : (coding
          ? (slackReadToolsEnabled(env)
            ? `Slack connection is ${state}. Connect Slack in Setup.`
            : 'Slack reads are disabled and unavailable in the coding lane.')
          : `Slack connection is ${state}. Connect Slack in Setup.`),
    };
  } catch (err) {
    errors.push({ capability: 'slack', message: err.message });
    return {
      available: false,
      connected: false,
      readTools,
      writeTools,
      note: coding ? 'Slack status is unavailable. Connect Slack in Setup.' : 'Could not inspect Slack MCP status.',
    };
  }
}

function inspectGoogleWorkspace(injectedGwsSetup, warnings, errors) {
  try {
    const gwsSetup = injectedGwsSetup || require('../skills/_bundled/gws-workspace/setup');
    const accounts = typeof gwsSetup.listAccounts === 'function' ? gwsSetup.listAccounts() : [];
    const profiles = typeof gwsSetup.getGwsProfiles === 'function' ? gwsSetup.getGwsProfiles() : [];
    let installed = false;
    try { installed = typeof gwsSetup.isGwsInstalled === 'function' ? Boolean(gwsSetup.isGwsInstalled()) : false; } catch {}
    const accountSummaries = accounts.map(account => summarizeGoogleAccount(account));
    const usableAccounts = accountSummaries.filter(account => account.usable).length;
    const connectedAccounts = accountSummaries.filter(account => account.connected).length;
    const hasClientSecret = profiles.length
      ? profiles.some(profile => profile.hasClientSecret)
      : Boolean(gwsSetup.getClientCredentials?.());
    return {
      available: usableAccounts > 0,
      installed,
      hasClientSecret,
      profiles: profiles.map(profile => ({
        id: profile.id || '',
        label: profile.label || '',
        source: profile.source || '',
        hasClientSecret: Boolean(profile.hasClientSecret),
      })),
      accounts: accountSummaries,
      connectedAccounts,
      usableAccounts,
      readTools: ['mail_messages', 'mail_search', 'mail_read', 'calendar_events', 'calendar_list'],
      writeTools: ['mail_send', 'mail_reply', 'calendar_create'],
    };
  } catch (err) {
    errors.push({ capability: 'google_workspace', message: err.message });
    return {
      available: false,
      installed: false,
      hasClientSecret: false,
      profiles: [],
      accounts: [],
      connectedAccounts: 0,
      usableAccounts: 0,
      readTools: ['mail_messages', 'mail_search', 'mail_read', 'calendar_events', 'calendar_list'],
      writeTools: ['mail_send', 'mail_reply', 'calendar_create'],
    };
  }
}

function summarizeGoogleAccount(account = {}) {
  const connected = Boolean(account.hasAccessToken || account.hasRefreshToken);
  const usable = connected && !account.reauthRequired;
  return {
    account: maskEmail(account.email),
    domain: emailDomain(account.email),
    kind: account.accountKind || 'google',
    label: account.accountLabel || account.profileLabel || '',
    profileId: account.profileId || null,
    profileSource: account.profileSource || null,
    active: Boolean(account.active),
    connected,
    usable,
    reauthRequired: Boolean(account.reauthRequired),
    authIssue: account.lastRefreshError ? 'credential_needs_attention' : null,
  };
}

// probeChatDb is
// stat/access only -- this function must never open the raw Messages
// database or its native SQLite binding directly, so neither of those two
// module names may appear literally anywhere in this function (a source-scan
// check enforces that).
function inspectIMessage(opts = {}, warnings, errors, lane = 'chat', platformReason = null) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const fs = opts.fs || require('fs');
  const reader = require('../lib/imessage/chat-db-reader');
  const dbPath = opts.imessageDbPath || reader.DEFAULT_DB_PATH;
  // The FDA grant is charged to the exec that runs (launchd's job exec / its children),
  // e.g. `~/.memda/notarized-node/bin/node` on a host with no Memda.app bundle.
  // On a bundle box the grant is charged to Memda.app, not the node exec inside it. The
  // caller may hand that identity in (`opts.identityPath`); otherwise it comes from MEMDA_APP_BUNDLE
  // via the env-flags seam, and an unset/empty value keeps today's execPath resolution unchanged.
  const identityPath = opts.identityPath !== undefined
    ? String(opts.identityPath || '')
    : strFlag('MEMDA_APP_BUNDLE', '');
  const fdaTarget = identityPath
    ? { kind: 'app', path: identityPath, displayName: 'Memda' }
    : fdaTargetForExec(opts.execPath || process.execPath, opts.fdaDeps);
  const coding = lane === 'coding';
  const readTools = coding ? getIMessageReadToolNames(env) : ['imessage_search', 'imessage_read_chat'];
  try {
    const dbPresent = platform === 'darwin' && fs.existsSync(dbPath);
    const probe = reader.probeChatDb({ dbPath, platform, fs });
    const fullDiskAccess = probe.ok;
    const connected = platform === 'darwin' && dbPresent && fullDiskAccess;
    // Only touch the brain (a separate DB owner, potentially cross-process-guarded)
    // when the mirror could actually be connected -- an unconnected platform/db
    // state already determines `available`, so there is nothing to gain from a
    // brain read, and every extra require('../brain') is a chance to throw for
    // reasons unrelated to iMessage (e.g. this process isn't the brain owner).
    let lastIngestAt = null;
    let maxRowid = null;
    if (connected) {
      const brain = opts.brain || require('../brain');
      const ckpt = brain.getCheckpoint?.('ingest:imessage') || null;
      const meta = ckpt?.metadata ? _parseCheckpointMetadata(ckpt.metadata) : {};
      lastIngestAt = ckpt?.last_memory_at || null;
      const rawMaxRowid = meta.max_rowid !== undefined ? meta.max_rowid : ckpt?.max_rowid;
      maxRowid = Number.isFinite(Number(rawMaxRowid)) ? Number(rawMaxRowid) : null;
    }
    const flagOn = !coding || imessageReadToolsEnabled(env);
    const available = connected && flagOn && lastIngestAt !== null;
    const note = platform !== 'darwin' ? 'iMessage is macOS-only'
      : !dbPresent ? 'Messages database not found at ~/Library/Messages/chat.db'
      : !fullDiskAccess ? `Grant Full Disk Access to ${fdaTarget ? fdaTarget.path : 'the Memda process binary'} in System Settings → Privacy & Security → Full Disk Access, then restart Memda`
      : !flagOn ? 'iMessage read tools disabled in the coding lane (MEMDA_MCP_IMESSAGE_READ=0)'
      : lastIngestAt === null ? 'iMessage ingest has not run yet'
      : `iMessage mirror current as of ${lastIngestAt}`;
    return {
      available,
      connected,
      dbPresent,
      fullDiskAccess,
      fdaTarget,
      lastIngestAt,
      maxRowid,
      readTools,
      writeTools: [],
      // Present exactly when the platform is the reason (see inspectMacos); darwin output is
      // byte-identical to before — no key at all.
      ...(platformReason ? { reason: platformReason } : {}),
      note,
    };
  } catch (err) {
    errors.push({ capability: 'imessage', message: err.message });
    return { available: false, connected: false, dbPresent: false, fullDiskAccess: false, fdaTarget: null, lastIngestAt: null, maxRowid: null, readTools, writeTools: [], ...(platformReason ? { reason: platformReason } : {}), note: err.message };
  } // HANDLE: capability report must never throw
}

function _parseCheckpointMetadata(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // HANDLE: malformed checkpoint metadata just means no cursor fields to read.
    return {};
  }
}

function inspectMacos(platform, platformReason = null) {
  return {
    available: platform === 'darwin',
    platform,
    calendar: platform === 'darwin',
    mailFallback: platform === 'darwin',
    // Present exactly when the platform is the reason (the seam says this platform has no
    // Apple automation). darwin output is byte-identical to before — no key at all.
    ...(platformReason ? { reason: platformReason } : {}),
    note: platform === 'darwin'
      ? 'macOS native Calendar/Mail fallbacks may be available depending on app permissions.'
      : 'macOS native app fallbacks are unavailable on this platform.',
  };
}

function summarizeLiveCapabilities(input = {}) {
  const capabilities = input.capabilities || input;
  const slack = capabilities.slack || {};
  const gmail = capabilities.gmail || {};
  const googleWorkspace = capabilities.googleWorkspace || {};
  const calendar = capabilities.calendar || {};
  const imessage = capabilities.imessage || {};
  const github = capabilities.github || {};
  return {
    slack: slack.available ? 'available' : 'unavailable',
    gmail: gmail.available ? `available:${gmail.usableAccounts || 0}` : 'unavailable',
    google_workspace: googleWorkspace.available ? `available:${googleWorkspace.usableAccounts || 0}` : 'unavailable',
    calendar: calendar.available ? 'available' : 'unavailable',
    // Independent of every other provider: a readable GitHub record with no verified account is
    // 'degraded', never 'available', and the MCP registration fact never promotes it.
    github: github.available ? (github.usableNow ? `available:${github.usable || 0}` : 'degraded') : 'unavailable',
    imessage: imessage.available ? 'available' : 'unavailable',
    warnings: (input.warnings || []).map(w => w.code || w.message || String(w)),
    errors: (input.errors || []).map(e => e.capability || e.message || String(e)),
  };
}

function maskEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  const match = email.match(/^([^@]+)@([^@]+)$/);
  if (!match) return '';
  const [, local, domain] = match;
  const prefix = local.slice(0, 1);
  const suffix = local.length > 2 ? local.slice(-1) : '';
  return `${prefix}***${suffix}@${domain}`;
}

function emailDomain(value) {
  const email = String(value || '').trim().toLowerCase();
  const at = email.lastIndexOf('@');
  return at >= 0 ? email.slice(at + 1) : '';
}

function safeHostname(value) {
  return String(value || '').split('.')[0].slice(0, 80);
}

module.exports = {
  getLiveCapabilities,
  summarizeLiveCapabilities,
  maskEmail,
  inspectGithub,
};
