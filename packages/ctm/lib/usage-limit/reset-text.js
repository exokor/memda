'use strict';

// Parse the reset time a provider prints in its limit message.
//
// Understood forms (each provider prints one of these; exact wording is the provider's):
//   "resets 3:45pm"
//   "resets Mon 12:00am"
//   "resets Nov 30, 11am (America/Los_Angeles)"
//   "try again at 1:36 PM"
//   "try again in 4 days 2 hours 46 minutes"
//
// Rules:
//   * A clock time with no date is its next occurrence after `now`.
//   * A weekday is its next occurrence after `now`.
//   * A month and day with no year is the next occurrence on or after today.
//   * An explicit IANA zone in parentheses wins over the caller's `timeZone`.
//   * A relative form counts forward from `now`.
//   * Anything unparsed gives `{ resetsAtMs: null, matched: null }`, which means no reset signal.
//
// Zone arithmetic uses only `Intl.DateTimeFormat` (no dependency). No filesystem, no clock beyond
// the injected `now`.

const DEFAULT_ZONE = 'UTC';

const WEEKDAY_INDEX = Object.freeze({
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
});

const MONTH_INDEX = Object.freeze({
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
});

const WEEKDAY_ALIASES = Object.freeze({
  sun: 'sun', sunday: 'sun',
  mon: 'mon', monday: 'mon',
  tue: 'tue', tues: 'tue', tuesday: 'tue',
  wed: 'wed', weds: 'wed', wednesday: 'wed',
  thu: 'thu', thur: 'thu', thurs: 'thu', thursday: 'thu',
  fri: 'fri', friday: 'fri',
  sat: 'sat', saturday: 'sat',
});

function intlFormat(zone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hour12: false,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

// Wall-clock parts of `ms` as seen in `zone`. Throws RangeError for an invalid zone.
function zoneParts(zone, ms) {
  const parts = intlFormat(zone).formatToParts(new Date(ms));
  const out = {};
  for (const part of parts) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    // Some ICU builds spell midnight "24" under hour12:false; normalise to 0.
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: String(out.weekday || '').toLowerCase(),
  };
}

// Offset of `zone` at the instant `ms`, in milliseconds (local minus UTC).
function zoneOffsetMs(zone, ms) {
  const p = zoneParts(zone, ms);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - ms;
}

// UTC instant for a wall-clock reading in `zone`. Two passes settle the offset across a DST edge.
function zonedTimeToUtcMs(zone, year, month, day, hour, minute) {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
  let utc = naive - zoneOffsetMs(zone, naive);
  utc = naive - zoneOffsetMs(zone, utc);
  return utc;
}

function zoneIsUsable(zone, ms) {
  try {
    zoneParts(zone, ms);
    return true;
  } catch {
    // A malformed IANA name makes Intl throw RangeError: the caller's zone is unusable, so any
    // wall-clock form is unparseable here (relative forms are handled before this check).
    return false;
  }
}

// Clock value from the text: "3:45pm" | "11am" | "1:36 PM" | "12:00" (24 h). Returns null if none.
function timeOf(text) {
  const meridiem = text.match(/(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)/i);
  if (meridiem) {
    let hour = Number(meridiem[1]) % 12;
    const minute = meridiem[2] ? Number(meridiem[2]) : 0;
    if (/p/i.test(meridiem[3])) hour += 12;
    if (Number.isFinite(hour) && Number.isFinite(minute) && minute < 60) {
      return { hour, minute, raw: meridiem[0].trim() };
    }
  }
  const clock = text.match(/\b(\d{1,2}):(\d{2})\b/);
  if (clock) {
    const hour = Number(clock[1]) % 24;
    const minute = Number(clock[2]);
    if (minute < 60) return { hour, minute, raw: clock[0] };
  }
  return null;
}

function relativeMsOf(fragment) {
  const unitMs = {
    second: 1000, sec: 1000, secs: 1000, seconds: 1000,
    minute: 60_000, min: 60_000, mins: 60_000, minutes: 60_000,
    hour: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hours: 3_600_000,
    day: 86_400_000, days: 86_400_000,
    week: 604_800_000, weeks: 604_800_000,
  };
  const tokens = fragment.matchAll(/(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)/gi);
  let total = 0;
  let seen = false;
  for (const token of tokens) {
    const key = token[2].toLowerCase().replace(/s$/, '');
    const unit = unitMs[token[2].toLowerCase()] != null ? unitMs[token[2].toLowerCase()] : unitMs[key];
    if (unit == null) continue;
    total += Number(token[1]) * unit;
    seen = true;
  }
  return seen ? total : null;
}

/**
 * Parse the reset time from a limit message.
 * @param {string} text provider-printed text
 * @param {{now: number, timeZone?: string}} options `now` is epoch ms; `timeZone` is the box zone
 * @returns {{resetsAtMs: number|null, matched: string|null}}
 */
function parseResetText(text, options) {
  const opts = options || {};
  const nowMs = Number(opts.now);
  if (typeof text !== 'string' || text.length === 0 || !Number.isFinite(nowMs)) {
    return { resetsAtMs: null, matched: null };
  }

  // A relative form needs no zone; parse it first so "in 4 days" never falls through to a clock.
  const relative = text.match(/\bin\s+((?:\d+\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?)\b[\s,]*)+)/i);
  if (relative) {
    const delta = relativeMsOf(relative[1]);
    if (delta != null) return { resetsAtMs: nowMs + delta, matched: relative[0].trim() };
  }

  // An explicit zone in parentheses wins over the caller's zone.
  const explicitZone = text.match(/\(([A-Za-z]+(?:\/[A-Za-z0-9_+\-]+)+)\)/);
  const zone = explicitZone
    ? explicitZone[1]
    : (typeof opts.timeZone === 'string' && opts.timeZone ? opts.timeZone : DEFAULT_ZONE);
  if (!zoneIsUsable(zone, nowMs)) return { resetsAtMs: null, matched: null };

  const zoneNow = zoneParts(zone, nowMs);
  const time = timeOf(text);

  // Weekday: its next occurrence after `now`. Longest forms first, so "wednesday"/"saturday" -- the
  // two names the short-form + `(?:day)?` trick cannot build -- match as a weekday rather than
  // falling through to the clock-time branch.
  const weekday = text.match(
    /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues|tue|weds|wed|thurs|thur|thu|fri|sat)\b/i,
  );
  if (weekday) {
    const canonical = WEEKDAY_ALIASES[weekday[1].toLowerCase()];
    if (canonical != null) {
      const target = WEEKDAY_INDEX[canonical];
      const current = WEEKDAY_INDEX[zoneNow.weekday];
      const hour = time ? time.hour : 0;
      const minute = time ? time.minute : 0;
      let diff = (target - current + 7) % 7;
      let candidate = zonedTimeToUtcMs(zone, zoneNow.year, zoneNow.month, zoneNow.day + diff, hour, minute);
      if (candidate <= nowMs) {
        diff += 7;
        candidate = zonedTimeToUtcMs(zone, zoneNow.year, zoneNow.month, zoneNow.day + diff, hour, minute);
      }
      return { resetsAtMs: candidate, matched: weekday[0] };
    }
  }

  // Month + day, no year: the next occurrence on or after today.
  const monthDay = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i);
  if (monthDay) {
    const month = MONTH_INDEX[monthDay[1].slice(0, 3).toLowerCase()];
    const day = Number(monthDay[2]);
    if (month != null && day >= 1 && day <= 31) {
      const hour = time ? time.hour : 0;
      const minute = time ? time.minute : 0;
      const todayStart = zonedTimeToUtcMs(zone, zoneNow.year, zoneNow.month, zoneNow.day, 0, 0);
      let candidate = zonedTimeToUtcMs(zone, zoneNow.year, month + 1, day, hour, minute);
      if (candidate < todayStart) {
        candidate = zonedTimeToUtcMs(zone, zoneNow.year + 1, month + 1, day, hour, minute);
      }
      return { resetsAtMs: candidate, matched: monthDay[0] };
    }
  }

  // Clock time with no date: its next occurrence after `now`.
  if (time) {
    let candidate = zonedTimeToUtcMs(zone, zoneNow.year, zoneNow.month, zoneNow.day, time.hour, time.minute);
    if (candidate <= nowMs) {
      candidate = zonedTimeToUtcMs(zone, zoneNow.year, zoneNow.month, zoneNow.day + 1, time.hour, time.minute);
    }
    return { resetsAtMs: candidate, matched: time.raw };
  }

  return { resetsAtMs: null, matched: null };
}

module.exports = { parseResetText };
