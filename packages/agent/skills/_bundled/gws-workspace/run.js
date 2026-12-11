#!/usr/bin/env node
'use strict';
/**
 * gws-workspace sync skill — reads calendar events, gmail messages, and drive
 * files via the Google Workspace REST APIs (google-rest.js), then stores them as
 * memories in MEMDA's brain.
 *
 * Usage:  node run.js [--services calendar,gmail,drive] [--account email]
 *
 * Replaces: google-calendar (EventKit/Swift) and the removed email-sync
 * skill (Mail.app/JXA reading is no longer supported anywhere in Memda).
 * Requires: a Google account token (run setup.js first). No `gws` binary.
 */
const path = require('path');
const fs = require('fs');
const envFlags = require('../../../lib/env-flags');
const { googleRestRequest, GMAIL_BASE, CALENDAR_BASE, DRIVE_BASE } = require('./google-rest');
const driveDocs = require('../../../memory/drive-docs');
const driveDocVoice = require('../../../memory/drive-doc-voice');
const { getAgentTextIndex } = require('../../../lib/ai-shingle-index');
const ownerClient = require('../../../lib/parent-brain-owner-client');

const SKILL_DIR = __dirname;

// ── Owner write seam ──────────────────────────────────────
// A script-skill child keeps its read-only brain; when the runner opened the
// owner IPC channel (`MEMDA_PROCESS_ROLE='memda-tool-process'`), every WRITE goes
// through the daemon owner. An unbridged run — a hand `node run.js`, or the owner
// process itself — writes directly, exactly as before. Reads stay on the read-only
// handle. `updateMemory` is the existing brain-module function reached via the
// owner's `brainCall` whitelist; the owner's copy also records the kv shadow, so no
// separate mirror call is made on the bridged path.
function ownerWriteAvailable() {
  try { return ownerClient.isAvailable(); } catch { return false; }
}

async function insertMemoryRow(brain, mem) {
  if (ownerWriteAvailable()) {
    const rows = await ownerClient.insertMemoryBatch([mem]);
    return Array.isArray(rows) ? rows[0] : rows;
  }
  return brain.insertMemory(mem);
}

async function updateMemoryRow(brain, id, patch) {
  if (ownerWriteAvailable()) return ownerClient.brainCall('updateMemory', [id, patch]);
  return brain.updateMemory(id, patch);
}

async function deleteMemoryRow(brain, id) {
  if (ownerWriteAvailable()) return ownerClient.brainCall('deleteMemory', [id]);
  return brain.deleteMemory(id);
}

// drive-docs / drive-doc-voice (run.js:373) reach the brain by METHOD, not raw SQL, and
// call some writers without awaiting. When the owner bridge is up, hand them a copy of
// the brain whose write methods route through the owner too, so the whole sync — not just
// the top-level inserts — runs read-only in the child. The two unawaited writers report a
// failure to stderr instead of becoming an unhandled rejection; the awaited `deleteMemory`
// lets its error propagate.
function brainForOwner(brain) {
  if (!ownerWriteAvailable()) return brain;
  const report = (op) => (err) => {
    console.error(`[gws-workspace] owner ${op} failed: ${err && err.message}`);
    return null;
  };
  return {
    ...brain,
    insertMemory: (mem) => ownerClient.insertMemoryBatch([mem])
      .then(rows => (Array.isArray(rows) ? rows[0] : rows), report('insertMemory')),
    updateMemory: (id, patch) => ownerClient.brainCall('updateMemory', [id, patch]).catch(report('updateMemory')),
    updateMemoryMetadata: (id, md) => ownerClient.brainCall('updateMemoryMetadata', [id, md]).catch(report('updateMemoryMetadata')),
    deleteMemory: (id) => ownerClient.brainCall('deleteMemory', [id]),
    mirrorMemoryToShadow: () => true,
  };
}

// Parse CLI args
const args = process.argv.slice(2);
let services = 'calendar,gmail,drive';
let account = null;
let calDaysBack = 1;
let calDaysAhead = 14;
let gmailMaxResults = 20;
let gmailQuery = 'newer_than:3d';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--services' && args[i + 1]) services = args[i + 1];
  if (args[i] === '--account' && args[i + 1]) account = args[i + 1];
  if (args[i] === '--calendar-days-back' && args[i + 1]) calDaysBack = parseInt(args[i + 1], 10);
  if (args[i] === '--calendar-days-ahead' && args[i + 1]) calDaysAhead = parseInt(args[i + 1], 10);
  if (args[i] === '--gmail-max-results' && args[i + 1]) gmailMaxResults = parseInt(args[i + 1], 10);
  if (args[i] === '--gmail-query' && args[i + 1]) gmailQuery = args[i + 1];
}

// Task-level config overrides
try {
  const envConfig = process.env.MEMDA_SKILL_CONFIG
    ? JSON.parse(process.env.MEMDA_SKILL_CONFIG) : {};
  if (envConfig.services) services = envConfig.services;
  if (envConfig.calendar_days_back != null) calDaysBack = envConfig.calendar_days_back;
  if (envConfig.calendar_days_ahead != null) calDaysAhead = envConfig.calendar_days_ahead;
  if (envConfig.gmail_max_results != null) gmailMaxResults = envConfig.gmail_max_results;
  if (envConfig.gmail_query) gmailQuery = envConfig.gmail_query;
} catch { /* ignore */ }

const serviceList = services.split(',').map(s => s.trim());

// ── Google REST transport ─────────────────────────────────────
//
// The sync job calls Google Workspace REST directly (google-rest.js) with the
// account token, so a machine with no `gws` binary still syncs. The runner is an
// async `restRunner(opts) -> parsed JSON | { error }` shaped like the old `gws()`
// wrapper: a failed request is reported as `{ error: { message } }`, never thrown,
// so callers keep their existing `!result || result.error` checks.

let setupModule = null;
function getSetup() {
  if (!setupModule) setupModule = require('./setup');
  return setupModule;
}

function makeRestRunner(token) {
  return async (opts = {}) => {
    try {
      return await googleRestRequest({ token, ...opts });
    } catch (err) {
      return { error: { message: err.message } };
    }
  };
}

// Drive-docs (`memory/drive-docs.js`) is pure orchestration over an injected runner with
// the legacy gws CLI signature (`runner(cmdArgs, opts) -> parsed JSON | { error }`).
// It keeps that seam but backs it with googleRestRequest, so no `gws` binary is executed:
// files.list -> GET /files, files.export -> GET /files/{id}/export?mimeType=… (responseType
// buffer, written to the `-o` path the caller asked for), revisions.list -> GET
// /files/{id}/revisions. A failure is reported as `{ error }`, never thrown, matching the
// module's `!result || result.error` checks.
function makeDriveDocsRunner(token) {
  const rest = makeRestRunner(token);
  return async (cmdArgs = [], opts = {}) => {
    const [service, resource, method] = cmdArgs;
    const paramsAt = cmdArgs.indexOf('--params');
    const params = paramsAt >= 0 ? JSON.parse(cmdArgs[paramsAt + 1]) : {};
    const { timeout } = opts;
    if (service === 'drive' && resource === 'files' && method === 'list') {
      return rest({ url: `${DRIVE_BASE}/files`, query: params, timeout });
    }
    if (service === 'drive' && resource === 'files' && method === 'export') {
      const outPath = cmdArgs[cmdArgs.indexOf('-o') + 1];
      const res = await rest({
        url: `${DRIVE_BASE}/files/${encodeURIComponent(params.fileId)}/export`,
        query: { mimeType: params.mimeType },
        timeout,
        responseType: 'buffer',
      });
      if (!res || res.error || !Buffer.isBuffer(res.buffer)) {
        return res && res.error ? res : { error: { message: 'drive files.export produced no readable file' } };
      }
      fs.writeFileSync(outPath, res.buffer);
      return { file: outPath, size: res.buffer.length };
    }
    if (service === 'drive' && resource === 'revisions' && method === 'list') {
      const { fileId, ...query } = params;
      return rest({ url: `${DRIVE_BASE}/files/${encodeURIComponent(fileId)}/revisions`, query, timeout });
    }
    return { error: { message: `unsupported drive command: ${cmdArgs.join(' ')}` } };
  };
}

// ── Calendar Sync ─────────────────────────────────────────────────────

async function syncCalendar(brain, token) {
  console.error(`[gws-workspace] Syncing calendar (${calDaysBack}d back, ${calDaysAhead}d ahead)...`);

  const rest = makeRestRunner(token);
  const now = new Date();
  const timeMin = new Date(now.getTime() - calDaysBack * 86400000).toISOString();
  const timeMax = new Date(now.getTime() + calDaysAhead * 86400000).toISOString();

  // Get calendar list first
  const calList = await rest({ url: `${CALENDAR_BASE}/users/me/calendarList` });
  if (!calList || calList.error) {
    console.error(`[gws-workspace] Calendar list failed: ${calList?.error?.message || 'unknown'}`);
    return { inserted: 0, updated: 0, skipped: 0, cleaned: 0, total: 0, error: calList?.error?.message };
  }

  const calendars = calList.items || [];
  let inserted = 0, updated = 0, skipped = 0, cleaned = 0, total = 0;
  const seenSourceIds = new Set();

  for (const cal of calendars) {
    const events = await rest({
      url: `${CALENDAR_BASE}/calendars/${encodeURIComponent(cal.id)}/events`,
      query: { timeMin, timeMax, singleEvents: true, orderBy: 'startTime', maxResults: 250 },
      timeout: 60000,
    });
    if (!events || events.error) continue;

    for (const evt of (events.items || [])) {
      total++;
      const start = evt.start?.dateTime || evt.start?.date || '';
      const isAllDay = !evt.start?.dateTime;

      const parts = [evt.summary || '(no title)'];
      if (evt.location) parts.push(`Location: ${evt.location}`);
      if (evt.attendees?.length > 0) {
        const names = evt.attendees.map(a => a.displayName || a.email).filter(Boolean);
        if (names.length > 0) parts.push(`Attendees: ${names.join(', ')}`);
      }
      if (evt.organizer) parts.push(`Organizer: ${evt.organizer.displayName || evt.organizer.email}`);
      if (evt.description) parts.push(`Notes: ${evt.description.slice(0, 500)}`);
      const content = parts.join('\n');

      const sourceId = `cal:${evt.id}:${start}`;
      seenSourceIds.add(sourceId);

      const existing = brain.getDb().prepare(
        'SELECT id, content FROM memories WHERE source = ? AND source_id = ?'
      ).get('calendar', sourceId);

      if (existing) {
        if (existing.content !== content) {
          await updateMemoryRow(brain, existing.id, {
            content, metadata: JSON.stringify(evt), timestamp: start, subject: evt.summary,
          });
          updated++;
        } else {
          skipped++;
        }
        continue;
      }

      const mem = {
        source: 'calendar',
        source_id: sourceId,
        source_channel: cal.summary || cal.id,
        memory_type: isAllDay ? 'calendar_allday' : 'calendar_event',
        subject: evt.summary || '(no title)',
        content,
        metadata: JSON.stringify(evt),
        importance: isAllDay ? 0.3 : 0.5,
        timestamp: start,
      };

      const result = await insertMemoryRow(brain, mem);
      if (result) inserted++;
      else skipped++;
    }
  }

  // Clean stale events in sync window
  if (total > 0) {
    const dbEvents = brain.getDb().prepare(
      "SELECT id, source_id FROM memories WHERE source = 'calendar' AND timestamp >= ? AND timestamp <= ?"
    ).all(timeMin, timeMax);
    for (const row of dbEvents) {
      if (!seenSourceIds.has(row.source_id)) {
        await deleteMemoryRow(brain, row.id); // cascades to memory_index + embeddings via the owner (no orphan leak)
        cleaned++;
      }
    }
  }

  console.error(`[gws-workspace] Calendar: ${inserted} new, ${updated} updated, ${skipped} unchanged, ${cleaned} cleaned`);
  return { inserted, updated, skipped, cleaned, total };
}

// ── Gmail Sync ────────────────────────────────────────────────────────

async function syncGmail(brain, token, accountEmail) {
  console.error(`[gws-workspace] Syncing gmail (query: ${gmailQuery}, max: ${gmailMaxResults})...`);

  const rest = makeRestRunner(token);
  const msgList = await rest({
    url: `${GMAIL_BASE}/users/me/messages`,
    query: { q: gmailQuery, maxResults: gmailMaxResults },
  });

  if (!msgList || msgList.error) {
    console.error(`[gws-workspace] Gmail list failed: ${msgList?.error?.message || 'unknown'}`);
    return { inserted: 0, updated: 0, skipped: 0, total: 0, error: msgList?.error?.message };
  }

  const messages = msgList.messages || [];
  let inserted = 0, updated = 0, skipped = 0;

  for (const msgRef of messages) {
    const msg = await rest({
      url: `${GMAIL_BASE}/users/me/messages/${encodeURIComponent(msgRef.id)}`,
      query: { format: 'metadata', metadataHeaders: ['From', 'To', 'Cc', 'Subject', 'Date'] },
    });
    if (!msg || msg.error) continue;

    const headers = {};
    for (const h of (msg.payload?.headers || [])) {
      headers[h.name.toLowerCase()] = h.value;
    }

    const sourceId = `mail:${accountEmail || account || 'gmail'}:${msg.id}`;
    const isSent = (msg.labelIds || []).includes('SENT');
    const subject = headers.subject || '(no subject)';
    const from = headers.from || '';
    const to = headers.to || '';
    const cc = headers.cc || '';
    const date = headers.date || '';
    const snippet = msg.snippet || '';

    const parts = [subject];
    parts.push(`From: ${from}`);
    if (to) parts.push(`To: ${to}`);
    if (cc) parts.push(`Cc: ${cc}`);
    if (snippet) parts.push(`\n${snippet}`);
    const content = parts.join('\n');

    const existing = brain.getDb().prepare(
      'SELECT id, content FROM memories WHERE source = ? AND source_id = ?'
    ).get('email', sourceId);

    if (existing) {
      if (existing.content !== content) {
          await updateMemoryRow(brain, existing.id, {
            content,
            metadata: JSON.stringify({ id: msg.id, from, to, cc, subject, date, snippet, labels: msg.labelIds }),
            timestamp: date,
          });
          updated++;
      } else {
        skipped++;
      }
      continue;
    }

    const mem = {
      source: 'email',
      source_id: sourceId,
      source_channel: accountEmail || account || 'gmail',
      memory_type: isSent ? 'email_sent' : 'email_received',
      subject,
      content,
      metadata: JSON.stringify({ id: msg.id, from, to, cc, subject, date, snippet, labels: msg.labelIds }),
      importance: isSent ? 0.6 : 0.4,
      timestamp: date ? new Date(date).toISOString() : new Date().toISOString(),
    };

    const result = await insertMemoryRow(brain, mem);
    if (result) inserted++;
    else skipped++;
  }

  console.error(`[gws-workspace] Gmail: ${inserted} new, ${updated} updated, ${skipped} unchanged`);
  return { inserted, updated, skipped, total: messages.length };
}

// ── Drive Sync ────────────────────────────────────────────────────────

async function syncDrive(brain, token, accountEmail) {
  console.error('[gws-workspace] Syncing drive (recent files)...');

  const rest = makeRestRunner(token);
  const files = await rest({
    url: `${DRIVE_BASE}/files`,
    query: { pageSize: 20, orderBy: 'modifiedTime desc', fields: 'files(id,name,mimeType,modifiedTime,owners,webViewLink,size)' },
  });

  if (!files || files.error) {
    console.error(`[gws-workspace] Drive list failed: ${files?.error?.message || 'unknown'}`);
    return { inserted: 0, skipped: 0, total: 0, error: files?.error?.message };
  }

  let inserted = 0, skipped = 0;
  const fileList = files.files || [];

  for (const file of fileList) {
    const sourceId = `drive:${file.id}`;

    const existing = brain.getDb().prepare(
      'SELECT id FROM memories WHERE source = ? AND source_id = ?'
    ).get('drive', sourceId);

    if (existing) { skipped++; continue; }

    const parts = [file.name];
    if (file.mimeType) parts.push(`Type: ${file.mimeType}`);
    if (file.modifiedTime) parts.push(`Modified: ${file.modifiedTime}`);
    if (file.owners?.length > 0) parts.push(`Owner: ${file.owners.map(o => o.displayName || o.emailAddress).join(', ')}`);

    const mem = {
      source: 'drive',
      source_id: sourceId,
      source_channel: accountEmail || account || 'drive',
      memory_type: 'drive_file',
      subject: file.name,
      content: parts.join('\n'),
      metadata: JSON.stringify(file),
      importance: 0.3,
      timestamp: file.modifiedTime || new Date().toISOString(),
    };

    const result = await insertMemoryRow(brain, mem);
    if (result) inserted++;
    else skipped++;
  }

  console.error(`[gws-workspace] Drive: ${inserted} new, ${skipped} unchanged`);
  return { inserted, skipped, total: fileList.length };
}

// ── Main ──────────────────────────────────────────────────────────────

async function syncAccount(brain, setup, acctEmail, profileId) {
  const creds = await setup.getCredentials(acctEmail, { profileId });
  if (!creds || !creds.access_token) {
    console.error(`[gws-workspace] No valid credentials for ${acctEmail || 'default'}. Run: node setup.js`);
    return null;
  }
  const token = creds.access_token;
  const email = acctEmail || account;

  const results = {};
  if (serviceList.includes('calendar')) results.calendar = await syncCalendar(brain, token);
  if (serviceList.includes('gmail')) results.gmail = await syncGmail(brain, token, email);
  if (serviceList.includes('drive')) {
    results.drive = await syncDrive(brain, token, email);
    if (envFlags.boolFlag('MEMDA_DRIVE_DOC_TEXT', true)) {
      results.driveDocs = await driveDocs.syncOwnedDocs({
        brain: brainForOwner(brain),
        gws: makeDriveDocsRunner(token),
        accountEmail: email,
      });
      const d = results.driveDocs;
      console.error(`[gws-workspace] Drive docs: ${d.docs} owned, ${d.exported} exported, `
        + `${d.unchanged} unchanged, ${d.removed} removed, ${d.skipped.too_large} too_large, `
        + `${d.skipped.over_budget} over_budget, ${d.skipped.export_error} export_error (${d.bytes} bytes)`);
      // The paragraph verdict is only stale when text was written or removed; an unchanged doc
      // keeps the verdict it already carries, so this costs nothing on a no-op sync.
      if (d.exported > 0 || d.removed > 0) {
        results.driveDocVoice = await driveDocVoice.classifyDocVoice({
          brainDb: brainForOwner(brain),
          agentIndex: getAgentTextIndex(),
        });
        const v = results.driveDocVoice;
        console.error(`[gws-workspace] Doc voice: ${v.docs} docs (${v.solo_docs} solo), `
          + `${v.paragraphs} paragraphs, ${v.voice} voice, excluded quote=${v.excluded.quote} `
          + `template=${v.excluded.template} agent=${v.excluded.agent} `
          + `agent_unchecked=${v.excluded.agent_unchecked} not_solo=${v.excluded.not_solo}, `
          + `agent_index=${v.agent_index}, docs_with_agent_overlap=${v.docs_with_agent_overlap}`);
      }
    }
  }
  return results;
}

function resolveAccountProfileId(setup, email) {
  if (!email || !setup || typeof setup.listAccounts !== 'function') return null;
  try {
    const acct = setup.listAccounts().find(a => a && a.email === email);
    return acct && acct.profileId ? acct.profileId : null;
  } catch {
    return null;
  }
}

async function main() {
  const setup = getSetup();

  // No `gws` binary precheck — the sync reaches Google over REST, so a box
  // with no CLI installed is no longer a reason to abort.

  // Load brain
  const brainPath = path.resolve(SKILL_DIR, '..', '..', '..', 'brain.js');
  if (!fs.existsSync(brainPath)) {
    throw new Error(`[gws-workspace] brain.js not found at ${brainPath}`);
  }
  const brain = require(brainPath);
  brain.ensureDb();

  let allResults = {};

  if (account) {
    // Single account mode (explicit --account flag)
    allResults = await syncAccount(brain, setup, account, resolveAccountProfileId(setup, account));
  } else {
    // Multi-account mode: sync all configured accounts
    const accounts = setup.listAccounts();
    if (accounts.length === 0) {
      brain.closeDb();
      // Soft no-op when invoked as a module (e.g. by skill-planner) — daemon
      // must NOT exit just because the user hasn't configured Google accounts.
      // CLI invocation surfaces this as a process exit via the wrapper below.
      return { skipped: 'no accounts configured', message: '[gws-workspace] No accounts configured. Run: node setup.js' };
    }
    for (const acct of accounts) {
      console.error(`[gws-workspace] Syncing account: ${acct.email}`);
      const result = await syncAccount(brain, setup, acct.email, acct.profileId);
      if (result) allResults[acct.email] = result;
    }
  }

  brain.closeDb();
  return allResults;
}

module.exports = { run: main, _internal: { makeRestRunner, makeDriveDocsRunner, syncAccount, resolveAccountProfileId } };

if (require.main === module) {
  main()
    .then((result) => {
      // Surface the soft "no accounts" branch as stdout + non-error exit so
      // the CLI behaviour stays informative without daemon-killing.
      if (result && result.skipped) {
        console.error(result.message);
        return;
      }
      console.log(JSON.stringify(result));
    })
    .catch(err => {
      console.error(`[gws-workspace] Error: ${err.message}`);
      process.exit(1);
    });
}
