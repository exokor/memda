'use strict';
// The calendar/reminder AppleScript tools name a macOS "Automation" denial
// instead of returning the raw osascript message. This belongs in the integration tier
// because it monkeypatches child_process.execFile to simulate the denial.
//
// The tools build execFileAsync once, at module load, from `promisify(execFile)`. Patch
// child_process.execFile's promisify.custom hook (honoured by util.promisify), then load a
// fresh copy of tools/local-tools so the entry captures the stub.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const cp = require('node:child_process');

function loadLocalToolsWithOsascriptFailure(stderr, { calendars } = {}) {
  const saved = cp.execFile;
  const stub = function () { throw new Error('real execFile must not run in this test'); };
  stub[promisify.custom] = async (cmd, args = []) => {
    // listCalendars runs osascript in JXA mode (`-l JavaScript`); let it succeed so a
    // caller that needs an existing calendar (createCalendarEvent) reaches the create call.
    if (args.includes('-l') && calendars) return { stdout: JSON.stringify(calendars), stderr: '' };
    const e = new Error(`Command failed: osascript -e <script>\n${stderr}`);
    e.code = 1;
    e.stderr = stderr;
    throw e;
  };
  cp.execFile = stub;
  const entry = require.resolve('../tools/local-tools');
  delete require.cache[entry];
  try {
    return require('../tools/local-tools');
  } finally {
    cp.execFile = saved;
  }
}

describe('calendar/reminder osascript tools return a named denial', () => {
  const denied = 'execution error: Not authorized to send Apple events to Calendar. (-1743)';
  const SENTINEL = 'SECRET-BODY calendar title';

  it('createReminder names automation_denied with the reminders permission id', async () => {
    const tools = loadLocalToolsWithOsascriptFailure(`${denied} ${SENTINEL}`);
    const out = await tools.createReminder({ title: 'pay rent' });
    assert.equal(out.created, false);
    assert.equal(out.error, 'automation_denied');
    assert.equal(out.fix, 'Mac permissions → Calendars & Reminders');
    assert.equal(out.permission, 'automation_reminders');
    assert.equal(JSON.stringify(out).includes('SECRET-BODY'), false);
  });

  it('listCalendars names automation_denied with the calendar permission id', async () => {
    const tools = loadLocalToolsWithOsascriptFailure(`${denied} ${SENTINEL}`);
    const out = await tools.listCalendars({ source: 'macos' });
    assert.equal(out.count, 0);
    assert.equal(out.error, 'automation_denied');
    assert.equal(out.fix, 'Mac permissions → Calendars & Reminders');
    assert.equal(out.permission, 'automation_calendar');
    assert.equal(JSON.stringify(out).includes('SECRET-BODY'), false);
  });

  it('createCalendarEvent names automation_denied once a calendar exists', async () => {
    const tools = loadLocalToolsWithOsascriptFailure(denied, { calendars: [{ name: 'Calendar', writable: true }] });
    const out = await tools.createCalendarEvent({ title: 'x', start_date: '2026-01-01 10:00', end_date: '2026-01-01 11:00' });
    assert.equal(out.created, false);
    assert.equal(out.error, 'automation_denied');
    assert.equal(out.fix, 'Mac permissions → Calendars & Reminders');
    assert.equal(out.permission, 'automation_calendar');
  });

  it('-1744 becomes automation_consent_needed with the same fix', async () => {
    const tools = loadLocalToolsWithOsascriptFailure('execution error: A privilege violation occurred. (-1744)');
    const out = await tools.createReminder({ title: 'x' });
    assert.equal(out.error, 'automation_consent_needed');
    assert.equal(out.fix, 'Mac permissions → Calendars & Reminders');
    assert.equal(out.permission, 'automation_reminders');
  });

  it('-600 (app not running) behaves as today — raw error, not a permission denial', async () => {
    const tools = loadLocalToolsWithOsascriptFailure('execution error: Application isn’t running. (-600)');
    const out = await tools.listCalendars({ source: 'macos' });
    // Today's shape: { count: 0, calendars: [], error: <raw message>, source: 'macos' }.
    assert.equal(out.count, 0);
    assert.deepEqual(out.calendars, []);
    assert.equal(out.source, 'macos');
    assert.equal(typeof out.error, 'string');
    assert.match(out.error, /-600/);
    assert.equal(out.permission, undefined);
    assert.equal(out.fix, undefined);
  });
});
