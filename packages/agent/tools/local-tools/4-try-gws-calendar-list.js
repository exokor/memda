// @a4-section local-tools/4-try-gws-calendar-list -- moved verbatim from ../local-tools.js (V lines 3299-4460) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
const require = srv.$require;
let CALENDAR_BASE, _attachGwsCalendarMeta, _googleRest, _gwsFailureResult, _gwsScopeExtra,
  _gwsUnavailableAccountResult, _macMailRemovedResult, _normalizeGwsCalendar, _parseEmailAddressList,
  _parseGmailMessageRef, _resolveGwsMailAccountScope, _resolveGwsMailAccounts, _shouldTryGwsMail,
  _syncGwsMailAccountAlerts, _tryGwsMailMessages, _tryGwsMailRead, _tryGwsMailReply, _tryGwsMailSearch,
  _tryGwsMailSend, _verifyGwsCalendarEvent, assertUrlAllowedByNetworkPolicy, execFileAsync, fetchGuarded,
  noLocalGoogleAccountResult, runAppleScript, withMailAutomationLock;
srv.$mirrors({
  CALENDAR_BASE: (v) => { CALENDAR_BASE = v; }, _attachGwsCalendarMeta: (v) => { _attachGwsCalendarMeta = v; },
  _googleRest: (v) => { _googleRest = v; }, _gwsFailureResult: (v) => { _gwsFailureResult = v; },
  _gwsScopeExtra: (v) => { _gwsScopeExtra = v; },
  _gwsUnavailableAccountResult: (v) => { _gwsUnavailableAccountResult = v; },
  _macMailRemovedResult: (v) => { _macMailRemovedResult = v; },
  _normalizeGwsCalendar: (v) => { _normalizeGwsCalendar = v; },
  _parseEmailAddressList: (v) => { _parseEmailAddressList = v; },
  _parseGmailMessageRef: (v) => { _parseGmailMessageRef = v; },
  _resolveGwsMailAccountScope: (v) => { _resolveGwsMailAccountScope = v; },
  _resolveGwsMailAccounts: (v) => { _resolveGwsMailAccounts = v; },
  _shouldTryGwsMail: (v) => { _shouldTryGwsMail = v; },
  _syncGwsMailAccountAlerts: (v) => { _syncGwsMailAccountAlerts = v; },
  _tryGwsMailMessages: (v) => { _tryGwsMailMessages = v; }, _tryGwsMailRead: (v) => { _tryGwsMailRead = v; },
  _tryGwsMailReply: (v) => { _tryGwsMailReply = v; }, _tryGwsMailSearch: (v) => { _tryGwsMailSearch = v; },
  _tryGwsMailSend: (v) => { _tryGwsMailSend = v; },
  _verifyGwsCalendarEvent: (v) => { _verifyGwsCalendarEvent = v; },
  assertUrlAllowedByNetworkPolicy: (v) => { assertUrlAllowedByNetworkPolicy = v; },
  execFileAsync: (v) => { execFileAsync = v; }, fetchGuarded: (v) => { fetchGuarded = v; },
  noLocalGoogleAccountResult: (v) => { noLocalGoogleAccountResult = v; },
  runAppleScript: (v) => { runAppleScript = v; },
  withMailAutomationLock: (v) => { withMailAutomationLock = v; },
});
// @a4-prelude-end

async function _tryGwsCalendarList(input = {}) {
  const source = String(input.source || input.provider || 'auto').toLowerCase();
  if (source === 'macos' || source === 'calendar_app' || source === 'apple_calendar') return null;
  const scope = _resolveGwsMailAccountScope(input.account);
  _syncGwsMailAccountAlerts(scope, 'list Google calendars');
  const accounts = scope.usable;
  if (!scope.configured.length) return null;
  if (!accounts.length) {
    return _attachGwsCalendarMeta({
      count: 0,
      calendars: [],
      error: _gwsUnavailableAccountResult(scope, 'listing Google calendars').error,
      needs_clarification: true,
    }, [], _gwsScopeExtra(scope));
  }
  const calendars = [];
  const errors = [];
  for (const acct of accounts) {
    try {
      const result = await _googleRest(acct, {
        method: 'GET',
        url: `${CALENDAR_BASE}/users/me/calendarList`,
        timeout: 30000,
      });
      for (const cal of (result.items || [])) calendars.push(_normalizeGwsCalendar(cal, acct));
    } catch (err) {
      errors.push(`${acct.email}: ${err.message}`);
    }
  }
  if (errors.length === accounts.length) {
    return _attachGwsCalendarMeta({ count: 0, calendars: [], error: errors.join('; ') }, accounts, _gwsScopeExtra(scope));
  }
  return _attachGwsCalendarMeta({
    count: calendars.length,
    calendars,
    writable_calendars: calendars.filter(c => c.writable).map(c => ({
      account: c.account,
      accountKind: c.accountKind,
      profileLabel: c.profileLabel,
      id: c.id,
      name: c.name,
      primary: c.primary,
    })),
    warnings: errors.length ? errors : undefined,
  }, accounts, _gwsScopeExtra(scope));
}

async function listCalendars(input = {}) {
  const gwsResult = await _tryGwsCalendarList(input);
  if (gwsResult) return gwsResult;

  const script = `
    function run() {
      var Calendar = Application('Calendar');
      return JSON.stringify(Calendar.calendars().map(function(cal) {
        return { provider: 'macos', name: cal.name(), id: cal.id ? cal.id() : '', writable: true };
      }));
    }
  `;
  try {
    const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', script], {
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    const calendars = JSON.parse(stdout.trim() || '[]');
    return { count: calendars.length, calendars, source: 'macos' };
  } catch (err) {
    // An AppleEvents "Automation" denial becomes a named, actionable result instead of
    // raw err.message (osascript stderr echoes the script; the fix is a Mac-permissions one).
    const { classifyAutomationError } = require('../lib/macos-automation-error');
    const info = classifyAutomationError(err);
    if (info && info.code !== 'app_not_running') {
      return {
        count: 0,
        calendars: [],
        source: 'macos',
        error: info.code,
        fix: 'Mac permissions → Calendars & Reminders',
        permission: 'automation_calendar',
      };
    }
    return { count: 0, calendars: [], error: err.message, source: 'macos' };
  }
}

function _resolveCalendarTarget(calendars = [], requested) {
  const writable = calendars.filter(c => c.writable !== false);
  const wanted = String(requested || '').trim().toLowerCase();
  if (!wanted) {
    const primary = writable.find(c => c.primary);
    return primary ? { match: primary } : writable.length === 1 ? { match: writable[0] } : { matches: writable };
  }
  const matches = writable.filter(c =>
    String(c.id || '').toLowerCase() === wanted ||
    String(c.name || '').toLowerCase() === wanted ||
    String(c.summary || '').toLowerCase() === wanted ||
    String(c.profileLabel || '').toLowerCase() === wanted
  );
  if (matches.length === 1) return { match: matches[0] };
  if (matches.length > 1) return { matches };

  const aliasMatches = _calendarAliasMatches(writable, wanted);
  if (aliasMatches.length === 1) return { match: aliasMatches[0] };
  if (aliasMatches.length > 1) return { matches: aliasMatches };
  return { matches };
}

function _calendarAliasMatches(calendars = [], wanted) {
  if (!wanted) return [];
  const primaryWritable = calendars.filter(c => c.primary && c.writable !== false);
  const personalAliases = new Set(['personal', 'home', 'gmail']);
  const workAliases = new Set(['work', 'office', 'company']);
  if (personalAliases.has(wanted)) return primaryWritable.filter(_isPersonalCalendar);
  if (workAliases.has(wanted)) return primaryWritable.filter(c => !_isPersonalCalendar(c));
  return [];
}

function _isPersonalCalendar(calendar = {}) {
  const account = String(calendar.account || '').toLowerCase();
  const kind = String(calendar.accountKind || '').toLowerCase();
  const label = String(calendar.profileLabel || '').toLowerCase();
  return kind.includes('personal') ||
    label.includes('personal') ||
    account.endsWith('@gmail.com') ||
    account.endsWith('@googlemail.com');
}

function _calendarDateTime(value) {
  const raw = String(value || '').trim();
  const parsed = new Date(raw);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  return raw;
}

async function _tryGwsCalendarCreate(input = {}) {
  const list = await _tryGwsCalendarList(input);
  if (!list) return null;
  if (list.error && !list.calendars?.length) return { created: false, ...list };
  const calendars = list.calendars || [];
  const requested = input.calendar || input.calendar_name || input.calendarId || '';
  const { match, matches } = _resolveCalendarTarget(calendars, requested);
  if (!match) {
    const available = calendars.filter(c => c.writable !== false).map(c => ({
      account: c.account,
      accountKind: c.accountKind,
      profileLabel: c.profileLabel,
      id: c.id,
      name: c.name,
      primary: c.primary,
    }));
    return _attachGwsCalendarMeta({
      created: false,
      error: requested
        ? `Calendar "${requested}" was not found as a writable Google calendar.`
        : 'No unambiguous writable Google calendar was selected.',
      needs_clarification: true,
      ambiguous: Boolean(matches && matches.length > 1),
      available_calendars: available,
      clarification_question: requested
        ? `Which calendar should I use? I could not find a writable Google calendar named "${requested}".`
        : 'Which calendar should I use for this event?',
    }, list.mail_account_scope ? list.mail_account_scope.searched_accounts?.map(email => ({ email })) || [] : [], list);
  }

  const account = _resolveGwsMailAccounts(match.account)[0];
  if (!account) {
    return _attachGwsCalendarMeta({
      created: false,
      error: `No usable Google Workspace account found for calendar ${match.name}.`,
      needs_clarification: true,
    }, [], list);
  }
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const attendees = _parseEmailAddressList(Array.isArray(input.attendees) ? input.attendees.join(',') : input.attendees)
    .map(email => ({ email }));
  const body = {
    summary: input.title || '',
    location: input.location || '',
    description: input.notes || '',
    start: { dateTime: _calendarDateTime(input.start_date || input.start), timeZone: timezone },
    end: { dateTime: _calendarDateTime(input.end_date || input.end), timeZone: timezone },
    ...(attendees.length ? { attendees } : {}),
  };
  const result = input.dry_run
    ? body // dry_run makes no API call; return the request body (today's --dry-run did not insert either)
    : await _googleRest(account, {
      method: 'POST',
      url: `${CALENDAR_BASE}/calendars/${encodeURIComponent(match.id)}/events`,
      body,
      timeout: 45000,
    });
  const eventId = result?.id || null;
  const verification = (!input.dry_run && !result?.error)
    ? await _verifyGwsCalendarEvent(account, match.id, eventId, { title: input.title || '' })
    : {
      ok: input.dry_run ? false : false,
      source: 'calendar.events.get',
      reason: input.dry_run ? 'dry_run_not_created' : 'calendar_create_failed',
      account: account.email,
      calendarId: match.id,
      eventId,
    };
  return _attachGwsCalendarMeta({
    created: input.dry_run ? false : !result?.error,
    verified: verification.ok === true,
    verification,
    validated: input.dry_run ? !result?.error : undefined,
    dry_run: Boolean(input.dry_run),
    id: eventId,
    uid: result?.iCalUID || eventId,
    htmlLink: result?.htmlLink || null,
    output: result,
    calendar: { id: match.id, name: match.name, account: match.account, provider: match.provider },
  }, [account], list);
}

function _escapeAppleScriptString(value) {
  return require('../lib/applescript-string').escapeAppleScriptString(value || '');
}

async function getCalendarEvents({ days_ahead = 7, days_back = 0, calendar_name, date } = {}) {
  // Query calendar events from brain (synced every 30m by google-calendar skill via EventKit)
  // `date` param (YYYY-MM-DD) narrows to a single day — use for "tomorrow" or specific-date queries
  // Use brain-events.getBrainCapabilities(), not require('../brain').
  const brainMod = require('../lib/brain-events').getBrainCapabilities();
  brainMod.ensureDb();

  const now = new Date();
  let startDate, endDate;
  if (date) {
    // Single-day filter: parse YYYY-MM-DD and scope to that day
    startDate = new Date(date + 'T00:00:00');
    endDate = new Date(date + 'T23:59:59.999');
  } else {
    startDate = new Date(now);
    startDate.setDate(startDate.getDate() - (days_back || 0));
    startDate.setHours(0, 0, 0, 0);
    endDate = new Date(now);
    endDate.setDate(endDate.getDate() + days_ahead);
    endDate.setHours(23, 59, 59, 999);
  }

  let query = `
    SELECT content, metadata, timestamp, source_channel, memory_type, subject
    FROM memories
    WHERE source = 'calendar'
      AND timestamp >= ? AND timestamp <= ?
  `;
  const params = [startDate.toISOString(), endDate.toISOString()];

  if (calendar_name) {
    query += ' AND source_channel = ?';
    params.push(calendar_name);
  }
  query += ' ORDER BY timestamp ASC';

  const rows = brainMod.getDb().prepare(query).all(...params);
  // Convert UTC ISO timestamps to local time for display
  const toLocal = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return iso;
    return d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' });
  };
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const events = rows.map(row => {
    let meta = {};
    try { meta = JSON.parse(row.metadata || '{}'); } catch { /* expected: JSON.parse of a calendar memory's metadata column — rows written by older importers hold non-JSON text; meta stays {} and start/end fall back to row.timestamp */ }
    const rawStart = meta.start || row.timestamp;
    const rawEnd = meta.end || '';
    return {
      calendar: row.source_channel || '',
      title: row.subject || meta.title || '',
      start: toLocal(rawStart),
      end: toLocal(rawEnd),
      location: meta.location || '',
      notes: meta.notes || '',
      allDay: row.memory_type === 'calendar_allday',
      attendees: (meta.attendees || []).map(a => a.name || a.email || a).filter(Boolean),
    };
  });
  return { count: events.length, events, timezone: tz, source: 'brain (synced via EventKit every 30m)' };
}

async function createCalendarEvent(input = {}) {
  const { title, start_date, end_date, location, notes, calendar } = input;
  const requestedSource = String(input.source || input.provider || 'auto').toLowerCase();
  let gwsPreflight = null;
  try {
    const gwsResult = await _tryGwsCalendarCreate(input);
    if (gwsResult?.created || requestedSource === 'gws' || requestedSource === 'gmail' || requestedSource === 'google_workspace' || input.account) return gwsResult;
    gwsPreflight = gwsResult;
  } catch (err) {
    gwsPreflight = {
      created: false,
      error: `Google Calendar create failed: ${err.message}`,
      source: 'google_workspace',
      needs_clarification: true,
    };
  }

  const calName = calendar || 'Calendar';
  const available = await listCalendars({ source: 'macos' });
  const calendars = available.calendars || [];
  const exact = calendars.find(c => String(c.name || '').toLowerCase() === String(calName).toLowerCase());
  if (!exact) {
    return {
      created: false,
      error: `Calendar "${calName}" was not found in macOS Calendar.`,
      source: 'macos',
      needs_clarification: true,
      google_calendar_result: gwsPreflight || undefined,
      available_calendars: calendars.map(c => c.name).filter(Boolean),
      clarification_question: `Which calendar should I use? Available macOS calendars: ${calendars.map(c => c.name).filter(Boolean).join(', ') || 'none'}.`,
    };
  }
  const script = `
    tell application "Calendar"
      tell calendar "${_escapeAppleScriptString(exact.name)}"
        set newEvent to make new event with properties {summary:"${_escapeAppleScriptString(title)}", start date:date "${_escapeAppleScriptString(start_date)}", end date:date "${_escapeAppleScriptString(end_date)}"${location ? `, location:"${_escapeAppleScriptString(location)}"` : ''}${notes ? `, description:"${_escapeAppleScriptString(notes)}"` : ''}}
        return uid of newEvent
      end tell
    end tell
  `;
  const result = await runAppleScript(script, { permission: 'automation_calendar' });
  if (result.error) return { created: false, source: 'macos', ...result };
  return {
    created: true,
    verified: false,
    verification: {
      ok: false,
      source: 'macos_calendar',
      reason: 'macos_calendar_create_has_no_read_after_write_verifier',
      calendar: exact.name,
      uid: result.output,
    },
    uid: result.output,
    calendar: exact.name,
    source: 'macos',
  };
}

async function createReminder({ title, due_date, notes, list }) {
  const listName = list || 'Reminders';
  let script = `
    tell application "Reminders"
      tell list "${_escapeAppleScriptString(listName)}"
        set newReminder to make new reminder with properties {name:"${_escapeAppleScriptString(title)}"`;
  if (due_date) script += `, due date:date "${_escapeAppleScriptString(due_date)}"`;
  if (notes) script += `, body:"${_escapeAppleScriptString(notes)}"`;
  script += `}
        return id of newReminder
      end tell
    end tell
  `;
  const result = await runAppleScript(script, { permission: 'automation_reminders' });
  if (result.error) return { created: false, ...result };
  return { created: true, id: result.output };
}

async function getMailMessages({ hours_back = 24, account, mailbox, limit = 50, source, provider } = {}) {
  const input = { hours_back, account, mailbox, limit, source, provider };
  try {
    const gwsResult = await _tryGwsMailMessages(input);
    if (gwsResult) return gwsResult;
  } catch (err) {
    return _gwsFailureResult(err, { count: 0, messages: [] }, _resolveGwsMailAccountScope(account));
  }
  // No local Google account and no explicit source:"macos" → the owner-action
  // remedy. An explicit macOS request keeps today's text (`_shouldTryGwsMail` is false for it).
  if (_shouldTryGwsMail(input) && !_resolveGwsMailAccountScope(account).configured.length) {
    return noLocalGoogleAccountResult('mail_messages', { count: 0, messages: [] });
  }
  return _macMailRemovedResult('mail_messages', { count: 0, messages: [] });
}

async function readMailMessage({ message_id, account, mailbox, source, provider }) {
  const input = { message_id, account, mailbox, source, provider };
  try {
    const gwsResult = await _tryGwsMailRead(input);
    if (gwsResult) return gwsResult;
  } catch (err) {
    const parsed = _parseGmailMessageRef(message_id);
    return _gwsFailureResult(err, {}, _resolveGwsMailAccountScope(parsed?.email || account));
  }
  if (_shouldTryGwsMail(input) && !_resolveGwsMailAccountScope(account).configured.length) {
    return noLocalGoogleAccountResult('mail_read', {});
  }
  return _macMailRemovedResult('mail_read', {});
}

async function searchMail({ query, subject, sender, mailbox, account, limit = 20, days_back = 30, include_content = false, source, provider } = {}) {
  const input = { query, subject, sender, mailbox, account, limit, days_back, include_content, source, provider };
  try {
    const gwsResult = await _tryGwsMailSearch(input);
    if (gwsResult) return gwsResult;
  } catch (err) {
    return _gwsFailureResult(err, { count: 0, messages: [] }, _resolveGwsMailAccountScope(account));
  }

  const searchTerm = subject || query || '';
  if (!searchTerm && !sender) return { error: 'Provide query, subject, or sender to search for', count: 0, messages: [] };
  if (_shouldTryGwsMail(input) && !_resolveGwsMailAccountScope(account).configured.length) {
    return noLocalGoogleAccountResult('mail_search', { count: 0, messages: [] });
  }
  return _macMailRemovedResult('mail_search', { count: 0, messages: [] });
}

async function sendMail({ to, subject, body, cc, bcc, account, source, provider }) {
  const input = { to, subject, body, cc, bcc, account, source, provider };
  try {
    const gwsResult = await _tryGwsMailSend(input);
    if (gwsResult) return gwsResult;
  } catch (err) {
    return _gwsFailureResult(err, { sent: false }, _resolveGwsMailAccountScope(account));
  }

  // With no local Google account, never fall through to the AppleScript send —
  // tell the session the one owner action instead. An explicit source:"macos" keeps the Mail.app
  // send path exactly as today.
  if (_shouldTryGwsMail(input) && !_resolveGwsMailAccountScope(account).configured.length) {
    return noLocalGoogleAccountResult('mail_send', { sent: false });
  }

  // Compose and send an email via macOS Mail
  const toAddrs = Array.isArray(to) ? to : [to];
  let makeRecipients = toAddrs.map(addr =>
    `make new to recipient at end of to recipients with properties {address:"${_escapeAppleScriptString(addr)}"}`
  ).join('\n            ');
  if (cc) {
    const ccAddrs = Array.isArray(cc) ? cc : [cc];
    makeRecipients += '\n            ' + ccAddrs.map(addr =>
      `make new cc recipient at end of cc recipients with properties {address:"${_escapeAppleScriptString(addr)}"}`
    ).join('\n            ');
  }
  if (bcc) {
    const bccAddrs = Array.isArray(bcc) ? bcc : [bcc];
    makeRecipients += '\n            ' + bccAddrs.map(addr =>
      `make new bcc recipient at end of bcc recipients with properties {address:"${_escapeAppleScriptString(addr)}"}`
    ).join('\n            ');
  }
  const acctProp = account ? `, sender:"${_escapeAppleScriptString(account)}"` : '';
  const script = `
    tell application "Mail"
      set newMsg to make new outgoing message with properties {subject:"${_escapeAppleScriptString(subject)}", content:"${_escapeAppleScriptString(body).replace(/\n/g, '\\n')}"${acctProp}, visible:false}
      tell newMsg
        ${makeRecipients}
      end tell
      send newMsg
    end tell
    return "sent"
  `;
  const result = await withMailAutomationLock('mail_send', () => runAppleScript(script));
  if (result && result.mail_automation?.blocked) return result;
  return {
    sent: true,
    output: result.output,
  };
}

async function sendMailReply(input = {}) {
  try {
    const gwsResult = await _tryGwsMailReply(input);
    if (gwsResult) return gwsResult;
  } catch (err) {
    const parsed = _parseGmailMessageRef(input.message_id || input.reply_to_message_id);
    return _gwsFailureResult(err, { sent: false, reply: true }, _resolveGwsMailAccountScope(parsed?.email || input.account));
  }
  // No local Google account → the owner-action remedy. `_tryGwsMailReply` already
  // returns its own object for an explicit source:"macos", so this branch is the zero-account case.
  if (_shouldTryGwsMail(input) && !_resolveGwsMailAccountScope(input.account).configured.length) {
    return noLocalGoogleAccountResult('mail_reply', { sent: false, reply: true });
  }
  return {
    sent: false,
    reply: true,
    error: 'mail_reply requires a configured Google Workspace/Gmail account and a Gmail message_id from mail_search or mail_read.',
    needs_clarification: true,
  };
}

async function getSystemInfo() {
  const [sw, uptime, df] = await Promise.all([
    execFileAsync('sw_vers', [], { timeout: 5000 }).then(r => r.stdout.trim()).catch(() => ''),
    execFileAsync('uptime', [], { timeout: 5000 }).then(r => r.stdout.trim()).catch(() => ''),
    execFileAsync('df', ['-h', '/'], { timeout: 5000 }).then(r => r.stdout.trim()).catch(() => ''),
  ]);
  return { sw_vers: sw, uptime, disk: df };
}

// ── Web fetch ── URL validation before any policy early return, resolve →
// validate → pin per hop, and the curl argv/env builder live in web-fetch-guard.js.
// No `-L`, no proxy transport; this wrapper keeps only the result shaping.
async function webFetch(url, { method = 'GET', extract_text = true, max_bytes = 50000, timeout_ms = 15000, resolveHost } = {}) {
  const outcome = await fetchGuarded(url, {
    method, timeout_ms, max_bytes,
    resolveHost: typeof resolveHost === 'function' ? resolveHost : undefined, // test seam (injected resolver)
    assertPolicy: (candidate) => assertUrlAllowedByNetworkPolicy(candidate, { tool: 'web_fetch' }),
  });
  const rawContent = outcome.content.slice(0, max_bytes);
  let content = rawContent;
  // Strip HTML tags if requested to get readable text
  if (extract_text && content.includes('<')) {
    content = content
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/\s{2,}/g, ' ')
      .trim()
      .slice(0, max_bytes);
  }
  const result = { url, content, length: content.length, truncated: outcome.content.length > max_bytes };
  if (outcome.finalUrl !== String(url)) result.final_url = outcome.finalUrl; // `url` stays the original
  if (extract_text && rawContent.includes('<') && content.length <= 40 && /<script[\s>]/i.test(rawContent)) {
    result.fetch_status = 'needs_browser_rendering';
    result.warning = 'HTTP fetch succeeded, but extracted text is too small and the page appears to require JavaScript/browser rendering.';
  }
  return result;
}

// ── Web search (DuckDuckGo HTML endpoint — no API key) ──

function parseDuckDuckGoResults(html, maxResults = 8) {
  const results = [];
  const linkRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets = [];
  let match;
  while ((match = snippetRe.exec(html))) snippets.push(stripHtmlText(match[1]));
  let index = 0;
  while ((match = linkRe.exec(html)) && results.length < maxResults) {
    let url = match[1];
    // DDG wraps targets in a redirect: //duckduckgo.com/l/?uddg=<encoded>
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) {
      try { url = decodeURIComponent(uddg[1]); } catch { /* expected: decodeURIComponent of DuckDuckGo's uddg redirect param — URIError on a malformed percent-escape; the undecoded //duckduckgo.com/l/ URL fails the https? test below and the result is skipped */ }
    }
    if (!/^https?:\/\//i.test(url)) { index += 1; continue; }
    results.push({
      title: stripHtmlText(match[2]),
      url,
      snippet: snippets[index] || '',
    });
    index += 1;
  }
  return results;
}

function stripHtmlText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

async function webSearch({ query, max_results = 8, timeout_ms = 15000 } = {}) {
  if (!query || !String(query).trim()) return { ok: false, error: 'query is required' };
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(String(query).trim())}`;
  try {
    assertUrlAllowedByNetworkPolicy(url, { tool: 'web_search' });
  } catch (err) {
    if (err.code === 'CTM_EXTERNAL_NETWORK_DISABLED' || err.code === 'CTM_INVALID_URL') {
      return { ok: false, query, error: err.message, code: err.code, host: err.host || '', mode: err.mode || '' };
    }
    throw err;
  }
  const { stdout } = await execFileAsync('curl', [
    '-sS', '-L', '--max-time', String(Math.round(timeout_ms / 1000)),
    '-A', 'Mozilla/5.0 (compatible; MEMDA/1.0)',
    url,
  ], { timeout: timeout_ms + 2000, maxBuffer: 4 * 1024 * 1024 });
  const results = parseDuckDuckGoResults(stdout, Math.max(1, Math.min(20, max_results)));
  return {
    ok: true,
    query,
    results,
    note: results.length === 0
      ? 'No results parsed. The query may have no hits, or the search endpoint may have changed.'
      : 'Use web_fetch on a result URL to read the page.',
  };
}

// ── Tool definitions for Claude API ──

let GITHUB_LOCAL_TOOLS; srv.$step(() => { (GITHUB_LOCAL_TOOLS = require('../lib/github-mcp-tools')); }, 'const'); let LOCAL_TOOL_DEFINITIONS; srv.$step(() => { (LOCAL_TOOL_DEFINITIONS = [ ...GITHUB_LOCAL_TOOLS.LOCAL_TOOLS, // github-connected-accounts: the three read-only GitHub chat twins (declared in lib/, behaviour in github/tools.js)
  {
    name: 'run_shell',
    description: 'Run a complete shell command string for build, test, lint, git, npm, package managers, or anything ONLY a shell can do. Put pipes, redirects, heredocs, and `cd ... && ...` directly in `command`. Do NOT use this to read/write/search/list files when read_file, write_file, edit_file, multi_edit, grep_files, glob, or list_directory fits. Destructive commands (rm, kill, sudo) are blocked.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Complete shell command string to run, e.g. `npm test`, `git status --short`, or `cd app && npm run build`. Include any pipes/redirects/heredocs here.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional legacy argument array for simple commands only. Do not put `-c` scripts, pipes, redirects, heredocs, `<`, `>`, or `|` here.' },
        timeout_ms: { type: 'number', description: 'Timeout in ms (default 120000, max 600000)' },
        background: { type: 'boolean', description: 'Run detached in the background (dev servers, watchers, long builds). Returns a resource_id immediately; poll with bg_output, stop with bg_kill. Never use `&` for backgrounding — use this flag.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'bg_output',
    description: 'Read the latest output of a background process started with run_shell {background:true}. Returns status (running/exited), exit code, and the log tail.',
    input_schema: {
      type: 'object',
      properties: {
        resource_id: { type: 'string', description: 'resource_id returned by run_shell {background:true}' },
        tail_lines: { type: 'number', description: 'How many trailing log lines to return (default 100, max 2000)' },
      },
      required: ['resource_id'],
    },
  },
  {
    name: 'bg_kill',
    description: 'Stop a background process started with run_shell {background:true}.',
    input_schema: {
      type: 'object',
      properties: {
        resource_id: { type: 'string', description: 'resource_id returned by run_shell {background:true}' },
      },
      required: ['resource_id'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a local text file. In coding sessions, files must be inside the current project/cwd; relative paths resolve from that project. Prefer this over `run_shell` with cat/head/tail/sed when the path is known. Supports max_bytes for partial reads.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to file' },
        max_bytes: { type: 'number', description: 'Max bytes to read (default 500KB)' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a local file. In coding sessions, files must be inside the current project/cwd; relative paths resolve from that project. Creates parent directories if needed. Prefer this over `run_shell` heredocs or redirects for source files.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path to file' },
        content: { type: 'string', description: 'Content to write' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'delete_file',
    description: 'Delete one file inside the current project after approval. Cannot delete directories, the project root, .git metadata, or paths outside the project.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Project-relative or absolute path to one file' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'search_files',
    description: 'Search for files using macOS Spotlight (mdfind). Fast indexed search across the filesystem.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (filename, content, metadata)' },
        directory: { type: 'string', description: 'Limit search to this directory' },
        extensions: { type: 'string', description: 'Comma-separated file extensions to filter (e.g., "pdf,docx,md")' },
        max_results: { type: 'number', description: 'Max results (default 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'screenshot',
    description: 'Take a screenshot of the screen. Saves to Desktop by default.',
    input_schema: {
      type: 'object',
      properties: {
        region: { type: 'string', enum: ['full', 'selection', 'window'], description: 'Capture region (default: full)' },
        file_path: { type: 'string', description: 'Save path (default: ~/Desktop/screenshot-<timestamp>.png)' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Render a URL (http:// or file://) in headless Chrome and capture a PNG. Use after building UI to self-critique what you actually built before claiming done. Capture both desktop (1440×900) and mobile (390×844) for any responsive UI. Pass full_page: true to capture EVERYTHING below the fold (galleries, footers, long content) — essential before declaring a multi-section page done. Returns { ok, path, viewport, width, height, full_page? }.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to capture — supports file:// for local files (e.g., file:///path/to/index.html) or http://localhost:port for a dev server.' },
        viewport: { type: 'string', enum: ['desktop', 'mobile', 'tablet'], description: 'Viewport preset: desktop (1440×900), mobile (390×844), tablet (1024×768). Default: desktop. The viewport drives responsive CSS even when full_page is true.' },
        output_path: { type: 'string', description: 'Save path. Default: ~/<tmp>/memda-shot-<viewport>[-fullpage]-<timestamp>.png' },
        full_page: { type: 'boolean', description: 'When true, capture the entire scrollable document — not just the viewport. Slower (~3-5s, drives Chrome via CDP) but the only way to see content below the fold. Default: false.' },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_smoke_test',
    description: 'Render a URL in headless Chrome through CDP, capture JavaScript runtime exceptions, console errors, failed requests, and safely click interactive elements such as [onclick], buttons, role=button, and hash links. Use this after frontend/UI changes before claiming completion; it catches broken HTML-to-JS handlers that screenshots can miss. Returns { ok, failures, runtimeExceptions, consoleErrors, failedRequests, clicked }.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to validate — supports file:// local HTML files or http://localhost URLs from start_static_server.' },
        viewport: { type: 'string', enum: ['desktop', 'mobile', 'tablet'], description: 'Viewport preset. Default: desktop.' },
        click_selectors: { type: 'array', items: { type: 'string' }, description: 'Optional selectors to click. Defaults to [onclick], button, [role=button], and hash links.' },
        max_clicks: { type: 'number', description: 'Maximum interactive elements to click. Default: 20.' },
        settle_ms: { type: 'number', description: 'Milliseconds to wait after load/clicks. Default: 750.' },
        timeout_ms: { type: 'number', description: 'Overall timeout. Default: 45000.' },
      },
      required: ['url'],
    },
  },
  {
    name: 'check_url',
    description: 'Fetch an http:// or https:// URL and report whether it returns a 2xx/3xx response. Use this before claiming a local dev/static server is actually reachable. For localhost/127.0.0.1, this verifies Memda host loopback only; do not claim phone or remote-browser access without CTM remote/tunnel evidence.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to fetch, for example http://127.0.0.1:9090/index.html.' },
        timeout_ms: { type: 'number', description: 'Timeout in ms (default 5000).' },
      },
      required: ['url'],
    },
  },
  {
    name: 'start_static_server',
    description: 'Start a managed local static file server for a directory, wait for it to answer HTTP 200/3xx from Memda host loopback, and return the verified local URL plus a resource_id. Prefer this over run_shell background commands such as `python3 -m http.server &`. Do not present the returned localhost/127.0.0.1 URL as phone or remote-browser reachable unless CTM remote/tunnel evidence confirms it.',
    input_schema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Directory to serve. Defaults to current project directory.' },
        port: { type: 'number', description: 'Port to bind. Use 0 or omit for an available port.' },
        route: { type: 'string', description: 'Route to health-check after start. Default: /index.html.' },
        timeout_ms: { type: 'number', description: 'Startup timeout in ms (default 5000).' },
      },
    },
  },
  {
    name: 'stop_static_server',
    description: 'Stop a static server started by start_static_server using its resource_id.',
    input_schema: {
      type: 'object',
      properties: {
        resource_id: { type: 'string', description: 'resource_id returned by start_static_server.' },
      },
      required: ['resource_id'],
    },
  },
  {
    name: 'pdf_info',
    description: 'Validate a PDF and return metadata (bytes, sha256, page count when pdfinfo is available). Use before reading or claiming a PDF artifact is valid.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'PDF file path.' },
        max_bytes: { type: 'number', description: 'Maximum allowed bytes, default 32MB.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'pdf_render_pages',
    description: 'Render a bounded PDF page range to JPEG previews using pdftoppm. Use previews to inspect generated PDFs visually before claiming success.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'PDF file path.' },
        pages: { type: 'string', description: 'Page range like "1", "1-3", or "2-". Default: "1". Max 20 pages.' },
        output_dir: { type: 'string', description: 'Preview output directory. Must be under HOME, temp, or the project.' },
        dpi: { type: 'number', description: 'Render DPI from 72 to 200. Default: 144.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'pdf_read_pages',
    description: 'Extract text from a bounded PDF page range using pdftotext and return metadata. Use for PDF analysis and summaries.',
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'PDF file path.' },
        pages: { type: 'string', description: 'Page range like "1", "1-3", or "2-". Default: "1-5". Max 20 pages.' },
        max_chars: { type: 'number', description: 'Maximum text chars to return, default 20000.' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'make_pdf',
    description: 'Generate a PDF from Markdown/HTML through the configured make-pdf renderer, validate the generated file, and optionally render a page preview. Use for PDF creation/export work.',
    input_schema: {
      type: 'object',
      properties: {
        input_path: { type: 'string', description: 'Markdown or HTML source file.' },
        output_path: { type: 'string', description: 'Optional PDF output path.' },
        title: { type: 'string', description: 'Optional title metadata.' },
        author: { type: 'string', description: 'Optional author metadata.' },
        date: { type: 'string', description: 'Optional cover/metadata date.' },
        page_size: { type: 'string', description: 'Optional page size such as letter or a4.' },
        margins: { type: 'string', description: 'Optional margin value such as 1in.' },
        cover: { type: 'boolean', description: 'Generate a cover page when supported.' },
        toc: { type: 'boolean', description: 'Generate a table of contents when supported.' },
        watermark: { type: 'string', description: 'Optional watermark text.' },
        allow_network: { type: 'boolean', description: 'Allow external network assets when supported. Default false.' },
        no_confidential: { type: 'boolean', description: 'Suppress the default confidential footer when supported.' },
        render_preview: { type: 'boolean', description: 'Render first-page preview after generation. Default true.' },
      },
      required: ['input_path'],
    },
  },
  {
    name: 'clipboard_read',
    description: 'Read the current system clipboard contents.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'clipboard_write',
    description: 'Write text to the system clipboard.',
    input_schema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Text to copy to clipboard' } },
      required: ['text'],
    },
  },
  {
    name: 'open_url',
    description: 'Open a URL in the default browser.',
    input_schema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'URL to open' } },
      required: ['url'],
    },
  },
  {
    name: 'open_app',
    description: 'Open a macOS application by name.',
    input_schema: {
      type: 'object',
      properties: { app_name: { type: 'string', description: 'Application name (e.g., "Safari", "Slack", "Terminal")' } },
      required: ['app_name'],
    },
  },
  {
    name: 'notification',
    description: 'Show a macOS notification with title and message.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        message: { type: 'string' },
        subtitle: { type: 'string' },
        sound: { type: 'string', description: 'Sound name (default: "default")' },
      },
      required: ['title', 'message'],
    },
  },
  {
    name: 'applescript',
    description: 'Run an AppleScript snippet for macOS automation (Finder, Mail, Calendar, Reminders, etc.).',
    input_schema: {
      type: 'object',
      properties: { script: { type: 'string', description: 'AppleScript code to execute' } },
      required: ['script'],
    },
  },
  {
    name: 'calendar_events',
    description: 'Get calendar events from brain (synced every 30m from macOS Calendar via EventKit). Returns title, time, attendees, location, notes, and calendar name. Use the `date` param for single-day queries (e.g. "tomorrow").',
    input_schema: {
      type: 'object',
      properties: {
        days_ahead: { type: 'number', description: 'Number of days ahead to look (default 7). Ignored if `date` is set.' },
        days_back: { type: 'number', description: 'Number of days back to look (default 0). Ignored if `date` is set.' },
        date: { type: 'string', description: 'Single date filter (YYYY-MM-DD). Use for "tomorrow", "next Monday", etc. Returns only events on that day.' },
        calendar_name: { type: 'string', description: 'Filter to a specific calendar name (e.g., "Work", "Personal"). Omit for all calendars.' },
      },
    },
  },
  {
    name: 'calendar_list',
    description: 'List writable calendars from Google Workspace/Google Calendar first, falling back to macOS Calendar when no Google account is configured. Use before calendar_create when the user names a calendar such as Work or Personal.',
    input_schema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Optional Google account/email/profile filter.' },
        source: { type: 'string', description: 'Optional: "auto" (default), "gws"/"gmail" to require Google Workspace, or "macos" to force macOS Calendar.' },
      },
    },
  },
  {
    name: 'calendar_create',
    description: 'Create a new calendar event. Resolves Google Workspace/Google Calendar calendars first, then macOS Calendar. Natural calendar aliases Work and Personal resolve to writable primary work/personal Google calendars when unambiguous. If the named calendar is missing or ambiguous, returns a structured clarification with available calendars instead of creating in a guessed calendar.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        start_date: { type: 'string', description: 'Start date/time (e.g., "March 30, 2026 2:00 PM")' },
        end_date: { type: 'string', description: 'End date/time' },
        location: { type: 'string' },
        notes: { type: 'string' },
        attendees: { description: 'Attendee email address(es) — string or array of strings' },
        calendar: { type: 'string', description: 'Exact calendar name or id. Use calendar_list first if uncertain.' },
        account: { type: 'string', description: 'Optional Google account/email/profile filter for Google Calendar.' },
        source: { type: 'string', description: 'Optional: "auto" (default), "gws"/"gmail" to require Google Workspace, or "macos" to force macOS Calendar.' },
      },
      required: ['title', 'start_date', 'end_date'],
    },
  },
  {
    name: 'reminder_create',
    description: 'Create a new reminder in macOS Reminders app.',
    input_schema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        due_date: { type: 'string', description: 'Due date (e.g., "March 30, 2026 5:00 PM")' },
        notes: { type: 'string' },
        list: { type: 'string', description: 'Reminders list name (default: "Reminders")' },
      },
      required: ['title'],
    },
  },
  {
    name: 'mail_messages',
    description: 'Get recent email messages. Uses Google Workspace/Gmail CLI for all usable configured Gmail or work Google accounts; read accounts/mail_account_scope/unavailable_accounts in results to know exactly what was searched. macOS Mail reading is not supported. Returns subject, sender, date, read status, and excerpt.',
    input_schema: {
      type: 'object',
      properties: {
        hours_back: { type: 'number', description: 'How many hours back to look (default 24)' },
        account: { type: 'string', description: 'Filter to a specific email/account/profile (e.g., Gmail address, work account, "personal"). Omit for all configured Google accounts.' },
        mailbox: { type: 'string', description: 'Mailbox to read from (default "inbox"). Other options: "sent", "drafts", "trash".' },
        limit: { type: 'number', description: 'Maximum messages to return (default 50)' },
        source: { type: 'string', description: 'Optional: "auto" (default) or "gws"/"gmail" to require Google Workspace. "macos" is no longer supported for mail reading.' },
      },
    },
  },
  {
    name: 'mail_read',
    description: 'Read the full content of a specific email by message ID. Gmail IDs returned by mail_messages/mail_search are read through the matching Google Workspace account; if the account is unavailable the result reports unavailable_accounts and needs clarification/reconnect instead of silently guessing. macOS Mail reading is not supported.',
    input_schema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'The message ID to read' },
        account: { type: 'string', description: 'Account name (speeds up lookup)' },
        mailbox: { type: 'string', description: 'Mailbox name (default "inbox")' },
        source: { type: 'string', description: 'Optional: "auto" (default) or "gws"/"gmail" to require Google Workspace. "macos" is no longer supported for mail reading.' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'mail_search',
    description: 'Search email by subject, sender, or query. Uses Google Workspace/Gmail CLI for all usable configured Gmail or work Google accounts; check accounts/mail_account_scope/unavailable_accounts to know exactly what was searched. macOS Mail reading is not supported. Set include_content=true to get body text. IMPORTANT: If search returns 0 results, DO NOT give up. Instead: (1) try shorter/simpler keywords, (2) increase days_back to 90+, (3) try mail_messages to browse recent emails, and (4) if needs_clarification or unavailable_accounts is present, tell the user which account(s) were searched and ask whether to reconnect/select the missing account. Follow retry_hints.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search term (matches subject). Use this for general searches.' },
        subject: { type: 'string', description: 'Search by subject containing this phrase (overrides query)' },
        sender: { type: 'string', description: 'Filter by sender name or email address' },
        mailbox: { type: 'string', description: 'Search a specific mailbox (default: searches inbox + sent)' },
        account: { type: 'string', description: 'Filter to a specific account name' },
        days_back: { type: 'number', description: 'How far back to search in days (default 30). Increase for older emails.' },
        include_content: { type: 'boolean', description: 'Include full email body in results (default false). Use when you need to read the email content.' },
        limit: { type: 'number', description: 'Maximum results (default 20)' },
        source: { type: 'string', description: 'Optional: "auto" (default) or "gws"/"gmail" to require Google Workspace. "macos" is no longer supported for mail reading.' },
      },
    },
  },
  {
    name: 'mail_attachments',
    description: 'List Gmail attachments for a message using the existing Google Workspace/Gmail account connection. Use this after mail_search/mail_read returns a messageId and the user asks about an attachment. This is not a Google Drive MCP call; it reads the Gmail message payload directly. Then use mail_attachment_download to save a specific attachment.',
    input_schema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'Gmail message ID, preferably the gmail:<account>:<id> messageId returned by mail_search/mail_read' },
        account: { type: 'string', description: 'Optional account/email/profile filter if message_id is not a gmail:<account>:<id> ref' },
        include_inline: { type: 'boolean', description: 'Include inline image/CID parts. Default false.' },
        source: { type: 'string', description: 'Optional: "auto" (default), "gws"/"gmail" to require Google Workspace.' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'mail_attachment_download',
    description: 'Download a Gmail attachment to a safe local path using the existing Google Workspace/Gmail account connection. Use attachment_id from mail_attachments when available; for embedded small parts use part_id. Defaults to a temp Memda attachments directory and never overwrites unless overwrite=true.',
    input_schema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'Gmail message ID, preferably gmail:<account>:<id>' },
        attachment_id: { type: 'string', description: 'Gmail attachmentId from mail_attachments' },
        part_id: { type: 'string', description: 'Gmail MIME partId from mail_attachments for embedded attachment data' },
        filename: { type: 'string', description: 'Optional expected filename; also used as the output filename when output_path is a directory or omitted' },
        output_path: { type: 'string', description: 'Optional file path or directory under HOME or the system temp directory' },
        account: { type: 'string', description: 'Optional account/email/profile filter if message_id is not a gmail:<account>:<id> ref' },
        overwrite: { type: 'boolean', description: 'Overwrite output_path if it already exists. Default false.' },
        source: { type: 'string', description: 'Optional: "auto" (default), "gws"/"gmail" to require Google Workspace.' },
      },
      required: ['message_id'],
    },
  },
  {
    name: 'mail_send',
    description: 'Send a brand-new email only after Memda external-action admission has validated sender, recipient, payload, user intent, and confirmation. Do NOT use this to reply/respond to an existing email or thread; use mail_reply with the source message_id so Gmail preserves thread headers and derives recipients from the original message. Uses Google Workspace/Gmail CLI for configured Gmail or work Google accounts first and requires account selection when multiple usable accounts exist; unavailable configured accounts are reported instead of silently ignored. macOS Mail is only an explicit fallback. Composes and sends immediately once admitted.',
    input_schema: {
      type: 'object',
      properties: {
        to: { description: 'Recipient email address(es) — string or array of strings' },
        subject: { type: 'string' },
        body: { type: 'string', description: 'Email body text' },
        cc: { description: 'CC address(es) — string or array of strings' },
        bcc: { description: 'BCC address(es) — string or array of strings' },
        account: { type: 'string', description: 'Send from this account/email address' },
        source: { type: 'string', description: 'Optional: "auto" (default), "gws"/"gmail" to require Google Workspace, or "macos" to force the macOS Mail send transport (non-Gmail accounts).' },
      },
      required: ['to', 'subject', 'body'],
    },
  },
  {
    name: 'mail_reply',
    description: 'Reply to an existing Gmail message only after Memda external-action admission has validated a source message_id, payload, user intent, and confirmation. Use this for "reply", "respond", or "send the response to the original email". Recipients, threadId, References, In-Reply-To, and subject are derived from the original Gmail message; do not invent recipient addresses.',
    input_schema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'Gmail message ID, preferably the gmail:<account>:<id> messageId returned by mail_search/mail_read.' },
        account: { type: 'string', description: 'Optional account/email/profile filter if message_id is not a gmail:<account>:<id> ref.' },
        subject: { type: 'string', description: 'Optional reply subject override. Defaults to Re: original subject.' },
        body: { type: 'string', description: 'Reply body text.' },
        cc: { description: 'Additional CC address(es); original thread recipients are derived automatically.' },
        bcc: { description: 'BCC address(es).' },
        dry_run: { type: 'boolean', description: 'Build and validate the Gmail reply payload without sending.' },
        source: { type: 'string', description: 'Optional: "auto" (default), "gws"/"gmail" to require Google Workspace.' },
      },
      required: ['message_id', 'body'],
    },
  },
  {
    name: 'drive_search',
    description: 'Search live Google Drive files through the existing Google Workspace account connection. Use this for Drive documents/files; do not claim Drive MCP is missing before trying this tool. Returns Drive file refs that can be passed to drive_read.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword to search in Drive file names and indexed text. Omit to list recent non-trashed files.' },
        account: { type: 'string', description: 'Optional Google account/email/profile filter' },
        limit: { type: 'number', description: 'Maximum files to return (default 20, max 50)' },
        mime_type: { type: 'string', description: 'Optional exact Drive MIME type filter, e.g. application/pdf or application/vnd.google-apps.document' },
        include_trashed: { type: 'boolean', description: 'Include trashed files. Default false.' },
        order_by: { type: 'string', description: 'Drive orderBy expression. Default modifiedTime desc.' },
      },
    },
  },
  {
    name: 'drive_read',
    description: 'Read or export a live Google Drive file through the existing Google Workspace account connection. Google Docs/Sheets/Slides are exported to text/csv by default. Binary files require output_path so the content is saved instead of dumped into chat.',
    input_schema: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: 'Drive file ID or drive:<account>:<id> ref returned by drive_search' },
        account: { type: 'string', description: 'Optional Google account/email/profile filter if file_id is not a drive:<account>:<id> ref' },
        export_mime_type: { type: 'string', description: 'Optional export MIME type for Google Workspace docs, e.g. text/plain, text/csv, application/pdf' },
        output_path: { type: 'string', description: 'Optional file path or directory under HOME or the system temp directory' },
        max_bytes: { type: 'number', description: 'Maximum text bytes to return inline (default 1MB, max 5MB)' },
        metadata_only: { type: 'boolean', description: 'Return metadata without downloading/exporting content' },
        overwrite: { type: 'boolean', description: 'Overwrite output_path if it already exists. Default false.' },
      },
      required: ['file_id'],
    },
  },
  {
    name: 'system_info',
    description: 'Get system information (macOS version, uptime, disk space).',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'web_fetch',
    description: 'Fetch a web page or API endpoint. Use for real-time data: weather, news, stock prices, documentation, or any URL. Returns extracted text content (HTML tags stripped). Connects directly; web_fetch does not use a proxy, and private/loopback addresses are refused unless granted in CTM_NETWORK_PRIVATE_GRANTS.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to fetch (e.g., "https://wttr.in/Helsinki?format=3" for weather)' },
        extract_text: { type: 'boolean', description: 'Strip HTML tags and return plain text (default: true)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'web_search',
    description: 'Search the public web (DuckDuckGo) and return result titles, URLs, and snippets. Use to discover documentation or error-message references when you do not know the URL; then read the page with web_fetch.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        max_results: { type: 'number', description: 'Max results to return (default 8, max 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'ingest_folder',
    description: 'Read all text files in a folder and store them in Memda brain as memories. Supports .md, .txt, .json, .py, .js, .csv, and many more text formats. Files are deduplicated by path. Use when the user asks to "read a folder", "ingest files", "import documents", "load my notes", or "scan a directory into brain".',
    input_schema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Path to folder (e.g., "~/Documents/notes")' },
        pattern: { type: 'string', description: 'Glob pattern to filter files (default: "*" = all text files)' },
        recursive: { type: 'boolean', description: 'Recurse into subdirectories (default: true)' },
      },
      required: ['folder'],
    },
  },
  {
    name: 'glob',
    description: 'Find files by name pattern (e.g., "**/*.js", "src/**/*.ts"). PREFER THIS over `run_shell` with find/fd/ls when looking for files by name or path glob. Returns absolute paths.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern (e.g., "**/*.js", "*.md", "src/**/*.{ts,tsx}")' },
        directory: { type: 'string', description: 'Base directory to search in (default: HOME)' },
        max_results: { type: 'number', description: 'Max results (default 50)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'grep_files',
    description: 'Search file contents by regex. PREFER THIS over `run_shell` with grep/rg/ack when searching code for a string or pattern. Returns matching lines with file paths + context.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex pattern to search for' },
        directory: { type: 'string', description: 'Directory to search in (default: HOME)' },
        file_pattern: { type: 'string', description: 'Glob to filter files (e.g., "*.js", "*.py")' },
        max_results: { type: 'number', description: 'Max matching lines (default 50)' },
        case_insensitive: { type: 'boolean', description: 'Case-insensitive search (default: false)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'claude_code',
    description: 'Run a task in Claude Code (agentic coding assistant with full file access, bash, editor). Use for complex coding tasks: refactoring, building features, fixing bugs, running tests, creating PRs. Claude Code executes autonomously and returns the result.',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The coding task to execute (be specific and detailed)' },
        cwd: { type: 'string', description: 'Working directory for the task' },
        max_turns: { type: 'number', description: 'Max conversation turns (default 10)' },
      },
      required: ['prompt'],
    },
  },
]); }, 'const');
// @a4-epilogue-begin
srv.$provide({
  get listCalendars() { return listCalendars; },
  get _resolveCalendarTarget() { return _resolveCalendarTarget; },
  get getCalendarEvents() { return getCalendarEvents; },
  get createCalendarEvent() { return createCalendarEvent; }, get createReminder() { return createReminder; },
  get getMailMessages() { return getMailMessages; }, get readMailMessage() { return readMailMessage; },
  get searchMail() { return searchMail; }, get sendMail() { return sendMail; },
  get sendMailReply() { return sendMailReply; }, get getSystemInfo() { return getSystemInfo; },
  get webFetch() { return webFetch; }, get parseDuckDuckGoResults() { return parseDuckDuckGoResults; },
  get webSearch() { return webSearch; }, get GITHUB_LOCAL_TOOLS() { return GITHUB_LOCAL_TOOLS; },
  get LOCAL_TOOL_DEFINITIONS() { return LOCAL_TOOL_DEFINITIONS; },
}, 'ffffffffffffffcc');
}; // @a4-epilogue-end
