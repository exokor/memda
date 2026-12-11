'use strict';

// A skill has no schedule — cadence lives on
// `jobs` rows (`action_kind='skill'`), never on a skill row. These are the keys
// a SKILL.md `trigger:` block (or a legacy skill row) can carry for cadence:
// the numeric/text forms `normalizeTriggerScheduleConfig` accepts, plus the
// derived metadata it writes back. Every writer of `skills.trigger_config`
// strips them, and migration 96 strips them from the rows already stored.
const SKILL_SCHEDULE_CONFIG_KEYS = Object.freeze([
  'interval_ms',
  'interval_seconds',
  'intervalMs',
  'intervalSeconds',
  'schedule',
  'cron',
  'every',
  'at',
  'kind',
  'expression',
  'timeZone',
  'normalized_schedule',
  'schedule_schema_version',
]);
const SKILL_SCHEDULE_CONFIG_KEY_SET = new Set(SKILL_SCHEDULE_CONFIG_KEYS);

/**
 * Pure: `config` without any schedule key. Non-schedule keys survive verbatim
 * (`model_candidates`, skill-specific arguments, ...). Nothing left → `null`,
 * because the column is nullable and an empty object would read as "declared
 * nothing". A non-object input returns `null`.
 */
function stripSkillScheduleKeys(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const kept = {};
  for (const key of Object.keys(config)) {
    if (SKILL_SCHEDULE_CONFIG_KEY_SET.has(key)) continue;
    kept[key] = config[key];
  }
  return Object.keys(kept).length === 0 ? null : kept;
}

const MIN_INTERVAL_MS = 30_000;
const UNIT_MS = { s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3, m: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4, h: 36e5, hr: 36e5, hrs: 36e5, hour: 36e5, hours: 36e5, d: 864e5, day: 864e5, days: 864e5 };
const WEEKDAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
const formatters = new Map();

function zonedParts(ms, timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'long' });
    formatters.set(timeZone, formatter);
    if (formatters.size > 32) formatters.delete(formatters.keys().next().value);
  }
  return Object.fromEntries(formatter.formatToParts(new Date(ms)).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
}
function invalid(reason) { return { kind: 'invalid', reason }; }
function interval(value) { return { kind: 'interval', intervalMs: Math.max(MIN_INTERVAL_MS, value) }; }
function numericValue(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}
function parseClock(hour, minute, meridiem) {
  hour = Number(hour); minute = minute == null ? 0 : Number(minute);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (meridiem) { if (hour < 1 || hour > 12) return null; hour = (hour % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0); }
  else if (hour > 23) return null;
  return [hour, minute];
}
function parseSchedule(text, timeZone) {
  const s = String(text || '').trim().toLowerCase();
  const every = /^every\s+(\d+(?:\.\d+)?)\s*(\w+)$/.exec(s);
  if (every && UNIT_MS[every[2]]) {
    const count = Number(every[1]);
    return Number.isFinite(count) && count > 0 ? interval(count * UNIT_MS[every[2]]) : invalid('invalid_interval');
  }
  if (s === 'hourly') return interval(36e5);
  if (s === 'daily') return interval(864e5);
  if (s === 'weekly') return interval(7 * 864e5);
  let m = /^daily at (\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(s);
  if (m) { const clock = parseClock(m[1], m[2], m[3]); return clock ? { kind: 'calendar', expression: `daily at ${String(clock[0]).padStart(2, '0')}:${String(clock[1]).padStart(2, '0')}`, timeZone } : invalid('invalid_schedule'); }
  m = /^weekly(?: on)? (sunday|monday|tuesday|wednesday|thursday|friday|saturday)(?: at (\d{1,2})(?::(\d{2}))?(am|pm)?)?$/.exec(s);
  if (m) { const clock = parseClock(m[2] || 0, m[3], m[4]); return clock ? { kind: 'calendar', expression: `weekly on ${m[1]} at ${String(clock[0]).padStart(2, '0')}:${String(clock[1]).padStart(2, '0')}`, timeZone } : invalid('invalid_schedule'); }
  return invalid('invalid_schedule');
}
function normalizeSkillSchedule(config, { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
  timeZone = config?.timeZone || timeZone;
  if (!config || Object.keys(config).length === 0) return interval(300000);
  const ms = numericValue(config.interval_ms), seconds = numericValue(config.interval_seconds);
  const hasMs = config.interval_ms !== undefined, hasSeconds = config.interval_seconds !== undefined, hasText = config.schedule !== undefined;
  if ((hasMs && (!Number.isFinite(ms) || ms <= 0)) || (hasSeconds && (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(seconds * 1000)))) return invalid('invalid_interval');
  if (hasMs && hasSeconds && interval(ms).intervalMs !== interval(seconds * 1000).intervalMs) return invalid('conflicting_schedule');
  const numeric = hasMs ? interval(ms) : hasSeconds ? interval(seconds * 1000) : null;
  if (config.kind === 'interval') {
    const canonical = numericValue(config.intervalMs);
    if (!Number.isFinite(canonical) || canonical <= 0) return invalid('invalid_interval');
    if (numeric && numeric.intervalMs !== interval(canonical).intervalMs) return invalid('conflicting_schedule');
    if (hasText) {
      const parsed = parseSchedule(config.schedule, timeZone);
      if (parsed.kind !== 'interval' || parsed.intervalMs !== interval(canonical).intervalMs) return invalid('conflicting_schedule');
    }
    return interval(canonical);
  }
  if (config.kind === 'calendar') {
    if (typeof config.expression !== 'string') return invalid('invalid_schedule');
    if (numeric || hasText) return invalid('conflicting_schedule');
    const parsed = parseSchedule(config.expression, timeZone);
    if (parsed.kind !== 'calendar') return invalid('invalid_schedule');
    try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { return invalid('invalid_timezone'); }
    parsed.timeZone = timeZone;
    return parsed;
  }
  if (config.kind !== undefined) return invalid('invalid_schedule');
  const parsed = hasText ? parseSchedule(config.schedule, timeZone) : null;
  if (parsed?.kind === 'calendar') { try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { return invalid('invalid_timezone'); } parsed.timeZone = timeZone; }
  if (parsed?.kind === 'invalid') return parsed;
  if (numeric && parsed && (parsed.kind !== 'interval' || parsed.intervalMs !== numeric.intervalMs)) return invalid('conflicting_schedule');
  return numeric || parsed || invalid('invalid_schedule');
}
// Compatibility API for legacy callers: calendar expressions retain their
// historical cadence-only meaning here; dispatch uses normalizeSkillSchedule.
function parseScheduleToIntervalMs(config) {
  const raw = config || {};
  const milliseconds = numericValue(raw.interval_ms);
  if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds;
  const seconds = numericValue(raw.interval_seconds);
  if (Number.isFinite(seconds) && seconds > 0 && Number.isFinite(seconds * 1000)) return Math.max(MIN_INTERVAL_MS, seconds * 1000);
  const text = typeof raw.schedule === 'string' ? raw.schedule.trim().toLowerCase() : '';
  const every = /^every\s+(\d+(?:\.\d+)?)\s*(\w+)$/.exec(text);
  if (every && UNIT_MS[every[2]]) {
    const count = Number(every[1]);
    if (Number.isFinite(count) && count > 0) return Math.max(MIN_INTERVAL_MS, Math.round(count * UNIT_MS[every[2]]));
  }
  if (/^daily\b/.test(text)) return 864e5;
  if (/^hourly\b/.test(text)) return 36e5;
  if (/^weekly\b/.test(text)) return 7 * 864e5;
  return null;
}
function normalizeTriggerScheduleConfig(type, rawConfig) {
  const config = {};
  for (const key of Object.keys(rawConfig || {}).sort()) if (key !== 'type' && rawConfig[key] !== undefined) config[key] = rawConfig[key];
  if (type !== 'interval' || !Object.keys(config).length) return { config, warning: null };
  const normalized = normalizeSkillSchedule(config);
  if (normalized.kind === 'interval') return {
    config: { ...config, schedule_schema_version: 1, normalized_schedule: normalized }, warning: null,
  };
  return { config, warning: normalized.kind === 'invalid' ? `invalid interval schedule: ${normalized.reason}` : null };
}
function getSkillScheduleTimeZone(brain, opts = {}) {
  return opts.timeZone || (typeof brain?.getOwner === 'function' && brain.getOwner('timezone'))
    || Intl.DateTimeFormat().resolvedOptions().timeZone;
}
function localDateKey(parts) { return `${parts.year}-${parts.month}-${parts.day}`; }
function addLocalDays(parts, days) {
  const date = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), weekday: date.getUTCDay() };
}
function calendarFields(schedule) {
  const match = /^(daily|weekly)(?: on (\w+))? at (\d{2}):(\d{2})$/.exec(schedule?.expression || '');
  if (!match || !schedule?.timeZone) return null;
  return { kind: match[1], weekday: match[2], hour: Number(match[3]), minute: Number(match[4]) };
}
function candidateInstants(date, fields, timeZone) {
  const nominal = Date.UTC(date.year, date.month - 1, date.day, fields.hour, fields.minute);
  const candidates = new Set();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const probe = nominal + hours * 36e5;
    const observed = zonedParts(probe, timeZone);
    const offset = Date.UTC(+observed.year, +observed.month - 1, +observed.day, +observed.hour, +observed.minute, +observed.second) - probe;
    const candidate = nominal - offset;
    const actual = zonedParts(candidate, timeZone);
    if (+actual.year === date.year && +actual.month === date.month && +actual.day === date.day && +actual.hour === fields.hour && +actual.minute === fields.minute) candidates.add(candidate);
  }
  return [...candidates].sort((a, b) => a - b);
}
function calendarDue(schedule, { now, lastRun } = {}) {
  if (!Number.isFinite(now) || !Number.isFinite(lastRun == null ? 0 : Number(lastRun))) return { due: false, nextDueAt: null, remainingMs: null };
  let current;
  try { current = zonedParts(now, schedule.timeZone); } catch { return { due: false, nextDueAt: null, remainingMs: null }; }
  const fields = calendarFields(schedule);
  if (!fields) return { due: false, nextDueAt: null, remainingMs: null };
  const ranDate = lastRun == null ? null : localDateKey(zonedParts(Number(lastRun), schedule.timeZone));
  const todayKey = localDateKey(current);
  for (let offset = 0; offset < 8; offset++) {
    const date = addLocalDays(current, offset);
    if (fields.kind === 'weekly' && date.weekday !== WEEKDAYS[fields.weekday]) continue;
    const occurrences = candidateInstants(date, fields, schedule.timeZone);
    if (!occurrences.length) continue;
    const occurrence = occurrences[0];
    const isToday = `${date.year}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}` === todayKey;
    if (isToday && occurrence <= now && ranDate !== todayKey) return { due: true, occurrenceAt: occurrence };
    if (isToday && ranDate === todayKey) continue;
    if (!isToday || occurrence > now) return { due: false, nextDueAt: occurrence, remainingMs: Math.max(0, occurrence - now) };
  }
  return { due: false, nextDueAt: null, remainingMs: null };
}
module.exports = { MIN_INTERVAL_MS, SKILL_SCHEDULE_CONFIG_KEYS, stripSkillScheduleKeys, normalizeSkillSchedule, parseScheduleToIntervalMs, normalizeTriggerScheduleConfig, getSkillScheduleTimeZone, calendarDue };
