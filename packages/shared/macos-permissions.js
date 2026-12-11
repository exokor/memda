'use strict';

// macOS permission registry + probes — the ONE source of truth the Setup wizard, the CTM banner,
// the Memda alert and live-capabilities share.
//
// Pure + dependency-injectable: every probe takes its filesystem/process access as an argument, so
// the whole registry is unit-testable without a real macOS, a real TCC database or a real helper.
//
// Invariants honoured here:
//   * Never read or write TCC.db, and never call tccutil — the only FDA signal is accessSync(R_OK)
//     against known FDA-protected paths (EPERM is the TCC denial; EACCES is a plain chmod).
//   * A missing helper is `unavailable`, NEVER `denied` (an absent tool is not a denied grant).
//   * No probe ever rejects the batch: a throwing probe becomes a single `probe_error` row.
//
// Note: the macOS permission registry / grant-identity ledger.

const fs = require('fs');
const os = require('os');
const path = require('path');
const child_process = require('child_process');

const PRIVACY_BASE = 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension';
const SECURITY_BASE = 'x-apple.systempreferences:com.apple.preference.security';
const NOTIFICATIONS_URL = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';

// The two legacy/secondary URL shapes System Settings accepts for a privacy pane. Kept as a
// function so the anchor is appended exactly once and stays greppable in one place.
// The legacy `preference.security` form goes FIRST — the cited pane
// lists mark it as working through Sonoma and later. The newer extension id is the fallback.
function paneUrls(anchor) {
  return [`${SECURITY_BASE}?${anchor}`, `${PRIVACY_BASE}?${anchor}`];
}

// One short user-facing fix sentence per permission, shared by every surface that nags the owner.
// `<label>` reads the entry's own label so the wizard, banner and alert never drift apart.
function guidanceForLabel(label) {
  return `Open Setup → Mac permissions and turn on ${label} for the app shown there.`;
}

function entry(spec) {
  return Object.freeze({
    id: spec.id,
    label: spec.label,
    paneAnchor: spec.paneAnchor,
    paneUrls: Object.freeze(spec.paneUrls),
    canRequest: spec.canRequest,
    requiredWhen: spec.requiredWhen,
    unlocks: spec.unlocks,
    guidance: guidanceForLabel(spec.label),
    sites: Object.freeze(spec.sites),
  });
}

const PERMISSIONS = Object.freeze([
  entry({
    id: 'fda',
    label: 'Full Disk Access',
    paneAnchor: 'Privacy_AllFiles',
    paneUrls: paneUrls('Privacy_AllFiles'),
    canRequest: false,
    // FDA is required only when this Mac actually uses what it unlocks: the Messages history reader
    // (the iMessage adapter) or a session on a Dropbox/network drive. A Mac that uses neither shows
    // the row as optional and raises no owner-ask — the row's own copy names exactly these two uses.
    requiredWhen: (features) => !!(features && (features.imessageChannel || features.networkSessions)),
    unlocks: 'Lets Memda read your Messages history and sessions on Dropbox or network drives. '
      + 'macOS has no \'Allow\' button for this one: open the list, then switch Memda on. '
      + 'If Memda isn\'t in the list, add it with the steps below. '
      + 'If Settings shows Privacy & Security, scroll to Full Disk Access, click +, and choose Memda in Applications (drag-and-drop no longer works).',
    sites: [
      'packages/ctm/lib/macos-capabilities.js',
      'packages/agent/lib/imessage/chat-db-reader.js',
      'packages/agent/adapters/imessage.js',
    ],
  }),
  entry({
    id: 'screen',
    label: 'Screen Recording',
    paneAnchor: 'Privacy_ScreenCapture',
    paneUrls: paneUrls('Privacy_ScreenCapture'),
    canRequest: true,
    requiredWhen: (features) => !!(features && features.screenshot),
    unlocks: 'Lets the Cmd-Shift-S screenshot capture your screen. Click Allow when macOS asks; '
      + 'if you said no before, switch Memda on in Screen & System Audio Recording.',
    sites: [
      'packages/ctm/server/api-prompts/part-06.js',
      'packages/ctm/bin/ctm-screen-auth.swift',
    ],
  }),
  entry({
    id: 'automation_messages',
    label: 'Automation → Messages',
    paneAnchor: 'Privacy_Automation',
    paneUrls: paneUrls('Privacy_Automation'),
    canRequest: true,
    requiredWhen: (features) => !!(features && features.imessageChannel),
    unlocks: 'Lets Memda send and relay iMessages through the Messages app.',
    sites: [
      'packages/agent/channels/imessage-channel.js',
    ],
  }),
  entry({
    id: 'automation_calendar',
    label: 'Automation → Calendar',
    paneAnchor: 'Privacy_Automation',
    paneUrls: paneUrls('Privacy_Automation'),
    canRequest: true,
    requiredWhen: (features) => !!(features && features.calendar),
    unlocks: 'Lets Memda read your calendar and create events and reminders.',
    sites: [
      'packages/agent/tools/local-tools/4-try-gws-calendar-list.js',
    ],
  }),
  entry({
    id: 'automation_reminders',
    label: 'Automation → Reminders',
    paneAnchor: 'Privacy_Automation',
    paneUrls: paneUrls('Privacy_Automation'),
    canRequest: true,
    requiredWhen: (features) => !!(features && features.reminders),
    unlocks: 'Lets Memda read your calendar and create events and reminders.',
    sites: [
      'packages/agent/tools/local-tools/2-has-shell-control-arg.js',
    ],
  }),
  entry({
    id: 'calendars',
    label: 'Calendars',
    paneAnchor: 'Privacy_Calendars',
    paneUrls: paneUrls('Privacy_Calendars'),
    canRequest: true,
    requiredWhen: (features) => !!(features && features.calendar),
    unlocks: 'Lets Memda read your calendar and create events and reminders.',
    sites: [
      'packages/agent/skills/_bundled/google-calendar/cal-reader.swift',
      'packages/agent/skills/_bundled/google-calendar/run.js',
    ],
  }),
  entry({
    id: 'notifications',
    label: 'Notifications',
    paneAnchor: '',
    paneUrls: [NOTIFICATIONS_URL],
    canRequest: true,
    requiredWhen: () => false,
    unlocks: 'Lets Memda show alerts (for example when Messages access is lost).',
    sites: [
      'packages/ctm/lib/desktop-notify.js',
      'packages/agent/tools/local-tools/2-has-shell-control-arg.js',
      'tools/nightly-schedule.js',
    ],
  }),
]);

const PERMISSION_IDS = Object.freeze(PERMISSIONS.map((permission) => permission.id));

function getPermission(id) {
  return PERMISSIONS.find((permission) => permission.id === id) || null;
}

function paneUrlsFor(id) {
  const permission = getPermission(id);
  return permission ? permission.paneUrls : [];
}

function guidanceFor(id) {
  const permission = getPermission(id);
  return permission ? permission.guidance : '';
}

// The FDA-protected files whose readability macOS keys to a Full Disk Access grant. In order, so
// the evidence array reads the same on every host.
function FDA_PROBE_PATHS(home) {
  return [
    path.join(home, 'Library', 'Messages', 'chat.db'),
    path.join(home, 'Library', 'Safari', 'Bookmarks.plist'),
    path.join(home, 'Library', 'Safari', 'CloudTabs.db'),
    path.join(home, 'Library', 'Preferences', 'com.apple.TimeMachine.plist'),
  ];
}

function codeOf(err) {
  return err && typeof err.code === 'string' ? err.code : 'unknown';
}

/**
 * Probe Full Disk Access by attempting to ACCESS (never open or read) known protected files.
 *
 * EPERM is the TCC denial. EACCES is a plain chmod and does NOT prove a denial, so a run that is
 * only EACCES reads as `unknown` while the evidence still carries `EACCES`.
 */
function probeFda({ home = os.homedir(), accessSync = fs.accessSync, platform = process.platform } = {}) {
  if (platform !== 'darwin') return { status: 'unavailable', evidence: [] };
  const evidence = [];
  let anyOk = false;
  let anyEperm = false;
  for (const probePath of FDA_PROBE_PATHS(home)) {
    let code;
    try {
      accessSync(probePath, fs.constants.R_OK);
      code = 'ok';
      anyOk = true;
    } catch (err) {
      code = codeOf(err);
      if (code === 'EPERM') anyEperm = true;
    }
    evidence.push({ path: probePath, code });
  }
  let status = 'unknown';
  if (anyOk) status = 'granted';
  else if (anyEperm) status = 'denied';
  return { status, evidence };
}

function mapHelperStatus(value) {
  if (value === 'authorized') return 'granted';
  if (value === 'notDetermined') return 'not_determined';
  if (value === 'granted' || value === 'denied' || value === 'not_determined' || value === 'unknown') return value;
  return 'unknown';
}

// Turn an execFile callback's (err, stdout, stderr) into a probe result. Timeout wins over any
// partial stdout; a parseable JSON body (including an exit-2 body carrying `error`) is trusted.
function interpretHelperOutput(err, stdout) {
  if (err && (err.killed || err.code === 'ETIMEDOUT')) return { status: 'unknown', evidence: { code: 'timeout' } };
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null; /* expected: a non-JSON helper stdout is reported as bad_output below */
    }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const status = typeof parsed.status === 'string' ? mapHelperStatus(parsed.status) : 'unknown';
    return { status, evidence: parsed };
  }
  if (err && err.code === 'ENOENT') return { status: 'unavailable', evidence: { code: 'helper_missing' } };
  return { status: 'unknown', evidence: { code: 'bad_output' } };
}

/**
 * Probe a Swift helper (`<helper> status <kind> [target]`). A missing helper is `unavailable`,
 * never `denied`. A synchronous throw from execFile rejects the promise; probeAll turns that into
 * one `probe_error` row instead of failing the whole batch.
 */
function probeHelper(kind, target, { helperPath, execFile = child_process.execFile, timeoutMs = 5000, exists = fs.existsSync } = {}) {
  let present = false;
  if (helperPath) {
    try { present = !!exists(helperPath); }
    catch { present = false; /* expected: an unreadable helper path reads as missing, never denied */ }
  }
  if (!present) return Promise.resolve({ status: 'unavailable', evidence: { code: 'helper_missing' } });
  const args = ['status', kind, ...(target ? [target] : [])];
  return new Promise((resolve) => {
    execFile(helperPath, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve(interpretHelperOutput(err, stdout, stderr));
    });
  });
}

function helperOpts(opts) {
  return { helperPath: opts.helperPath, execFile: opts.execFile, exists: opts.exists };
}

function probeFor(id, opts) {
  switch (id) {
    case 'fda':
      return probeFda({ home: opts.home, accessSync: opts.accessSync, platform: opts.platform });
    case 'screen':
      return probeHelper('screen', null, helperOpts(opts));
    case 'automation_messages':
      return probeHelper('automation', 'com.apple.MobileSMS', helperOpts(opts));
    case 'automation_calendar':
      return probeHelper('automation', 'com.apple.iCal', helperOpts(opts));
    case 'automation_reminders':
      return probeHelper('automation', 'com.apple.reminders', helperOpts(opts));
    case 'calendars':
      return probeHelper('calendars', null, helperOpts(opts));
    case 'notifications':
      return probeHelper('notifications', null, helperOpts(opts));
    default:
      return Promise.reject(new Error(`unknown permission id: ${id}`));
  }
}

/**
 * Probe every registered permission, in registry order. Never rejects: a probe that throws becomes
 * that one row's `unknown` / `probe_error` status.
 */
async function probeAll(opts = {}) {
  const features = opts.features && typeof opts.features === 'object' ? opts.features : {};
  const nowSource = opts.now === undefined ? Date.now : opts.now;
  const nowValue = typeof nowSource === 'function' ? nowSource() : nowSource;
  const checkedAt = (nowValue instanceof Date ? nowValue : new Date(nowValue)).toISOString();
  const rows = [];
  for (const permission of PERMISSIONS) {
    let result;
    let failure = null;
    try {
      result = await probeFor(permission.id, opts);
    } catch (err) {
      failure = err;
    }
    if (failure || !result || typeof result !== 'object' || typeof result.status !== 'string') {
      const message = failure ? (failure.message || String(failure)) : 'probe returned no status';
      result = { status: 'unknown', evidence: { code: 'probe_error', message } };
    }
    rows.push({
      id: permission.id,
      label: permission.label,
      status: result.status,
      required: permission.requiredWhen(features),
      unlocks: permission.unlocks,
      guidance: permission.guidance,
      paneUrls: permission.paneUrls,
      canRequest: permission.canRequest,
      evidence: result.evidence,
      checkedAt,
    });
  }
  return rows;
}

module.exports = {
  PERMISSIONS,
  PERMISSION_IDS,
  getPermission,
  guidanceFor,
  probeFda,
  probeHelper,
  probeAll,
  paneUrlsFor,
  FDA_PROBE_PATHS,
};
